import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { routeStop, type Routes } from './routes.js';
import { hasApprovalRecord } from '../harness/gate-plan.js';
import { readPlanJson } from '../harness/plan-json.js';
import { graphContract, isDagPlan, nextTask, planBytesBeforeSkips, readyTasks, validatePlanGraph } from '../harness/plan-graph.js';
import type { PlanJson, PlanTask } from '../harness/types.js';
import { hashBytes } from '../verify/execution.js';
import { safePath, acquireProjectLock, terminateAllGroups, trackedGroups, confirmStop, hasNestedUnconfirmed, type ProjectLock } from './process.js';

const budgetsSchema = z.object({ maxTasks: z.number().int().positive(), maxAttempts: z.number().int().positive(),
  wallMs: z.number().int().positive(), tokenBudget: z.number().int().positive(), maxTokensPerAttempt: z.number().int().positive() });
export type LoopBudgets = z.infer<typeof budgetsSchema>;
export interface LoopOptions {
  root: string; changeDir: string; name: string; budgets: LoopBudgets; configHash?: string; resumeCommand?: string;
  /** What each failing outcome hands back to the operator (#17 slice 3); defaults keep today's stops. */
  routes?: Routes;
  /** The join suite as a shell-quoted command, for a hammerhead route's repro. */
  suiteRepro?: string;
  /** Run up to this many ready tasks' model attempts at once (graph plans only, #17 slice 2). Default 1. */
  parallel?: number;
}
export type GateOutcome = string | { verdict: string; detail?: string };
export interface LoopDeps {
  admission?: () => void;
  start: (id: string) => Promise<void>;
  attempt: (id: string, remainingMs: number, maxTokens: number) => Promise<{ status: string; reason?: string }>;
  complete: (id: string) => Promise<void>;
  /** The gate's verdict; a detail (such as which reviewer objected) goes into the stop reason. */
  gate: (id: string) => Promise<GateOutcome>;
  /** Run the project's full suite before a join task's gate; true when it passes (#17 slice 2). */
  suite?: (id: string) => Promise<{ passed: boolean; summary: string }>;
  /** Close Apply and run the change-level gate when the last open task was skipped after every other task's gate (#17). */
  finalize?: () => Promise<GateOutcome>;
  verify: () => Promise<boolean>;
}
export interface LoopState {
  version: 1; intent_sha256: string; plan_contract_sha256: string; initial_plan_sha256: string;
  plan_verdict_sha256: string; config_sha256: string; branch: string;
  attempts: Record<string, number>; tokens_reserved: number;
  stages: Record<string, 'apply' | 'complete' | 'gate' | 'done'>;
  /** True once a change-level gate ran with every task complete or skipped. */
  finalized?: boolean;
  status: 'running' | 'complete' | 'stopped'; reason?: string; next_command?: string;
}
export interface LoopResult { status: 'complete' | 'stopped'; reason?: string; next_command?: string; state?: LoopState }
const stateSchema = z.object({
  version: z.literal(1), intent_sha256: z.string(), plan_contract_sha256: z.string(), initial_plan_sha256: z.string(),
  plan_verdict_sha256: z.string(), config_sha256: z.string(), branch: z.string(),
  attempts: z.record(z.string(), z.number().int().nonnegative()), tokens_reserved: z.number().int().nonnegative(),
  stages: z.record(z.string(), z.enum(['apply', 'complete', 'gate', 'done'])),
  finalized: z.boolean().optional(),
  status: z.enum(['running', 'complete', 'stopped']), reason: z.string().optional(), next_command: z.string().optional(),
});

const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

export function planContract(dir: string): string {
  const p = readPlanJson(dir);
  const graph = graphContract(p);
  return hashBytes(JSON.stringify({ change_id: p.change_id, traces_to: p.traces_to, escalation: p.escalation,
    tasks: p.tasks.map(t => ({ id: t.id, behavior: t.behavior, acceptance: t.acceptance, test: t.test,
      assertion: t.assertion, files: t.files, consumes: t.consumes })),
    // Legacy plans hash exactly as before; graph plans also bind execution, edges and optional flags (#17).
    ...(graph === undefined ? {} : { graph }) }));
}
/**
 * Problems with the skip records of a plan's skipped tasks (#17): each needs a reason and must be bound to
 * the current approved plan contract and plan verdict. Shared by the loop and plan-json finish.
 */
export function skipRecordProblems(dir: string): string[] {
  const plan = readPlanJson(dir);
  const skipped = plan.tasks.filter(t => t.status === 'skipped');
  if (!skipped.length) return [];
  let contract: string, verdictHash: string;
  try { contract = planContract(dir); verdictHash = planVerdict(dir).hash; }
  catch (error) { return [`skipped task(s) need a passing plan verdict: ${(error as Error).message}`]; }
  const problems: string[] = [];
  for (const t of skipped) {
    if (!t.skip?.reason?.trim()) problems.push(`${t.id} is marked skipped without a skip record; use orca task skip`);
    else if (t.skip.plan_contract_sha256 !== contract || t.skip.plan_verdict_sha256 !== verdictHash) {
      problems.push(`${t.id} has a skip record for a different approved plan; use orca task skip again`);
    }
  }
  return problems;
}
export function planVerdictFile(dir: string): { hash: string; bound: string } { return planVerdict(dir); }
function planVerdict(dir: string): { hash: string; bound: string } {
  const folder = join(dir, '.harness/gate-verdicts');
  const files = readdirSync(folder).filter(f => f.endsWith('-plan.json')).sort();
  if (!files.length) throw new Error('Passing plan verdict required');
  const text = readFileSync(join(folder, files.at(-1)!), 'utf8');
  const verdict = JSON.parse(text);
  if (!['PASS', 'PASS_WITH_WARNINGS'].includes(verdict.verdict) || verdict.artifact !== 'plan.json') {
    throw new Error('Passing plan.json verdict required');
  }
  return { hash: hashBytes(text), bound: verdict.bound_artifact_sha256 };
}
function branch(root: string): string {
  const name = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  let remoteDefault = '';
  try { remoteDefault = execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^origin\//, ''); } catch { /* no remote */ }
  if (!name || ['main', 'master', 'trunk', remoteDefault].includes(name)) throw new Error('Loop requires a work branch');
  return name;
}
function atomic(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
}

/** Drive one approved plan; adapters supply actual execution, never model-written completion flags. */
export async function runLoop(opts: LoopOptions, deps: LoopDeps): Promise<LoopResult> {
  const startTime = Date.now();
  let state: LoopState | undefined;
  let release: ProjectLock | undefined;
  let writable = false;
  const dir = resolve(opts.changeDir), root = resolve(opts.root);
  const harness = join(dir, '.harness'), stateFile = join(harness, 'loop-state.json');
  const command = opts.resumeCommand ?? `orca loop ${opts.name}`;
  // Once a signal arrives only the signal handler may write state or events or release the lock; every
  // ordinary continuation that reaches one of those calls is refused for the whole stop, including the
  // wait for worker receipts. `writing` is true only inside the handler's own synchronous write block.
  let stopping = false, writing = false;
  const fence = () => { if (stopping && !writing) throw new Error('Interrupted'); };
  const event = (kind: string, detail: unknown) => { fence(); appendFileSync(safePath(root, join(harness, 'loop-events.jsonl')),
    JSON.stringify({ timestamp: new Date().toISOString(), kind, detail }) + '\n'); };
  const save = () => { fence(); if (state) atomic(safePath(root, stateFile), state); };
  const stop = (reason: string, next = command): LoopResult => {
    fence();
    if (state) { state.status = 'stopped'; state.reason = reason; state.next_command = next; save(); }
    atomic(safePath(root, join(harness, 'loop-handoff.json')), { status: 'stopped', reason, next_command: next });
    event('stopped', { reason, next_command: next });
    return { status: 'stopped', reason, next_command: next, state };
  };
  const signals = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const;
  const onSignal = async (name: keyof typeof signals) => {
    if (stopping) return;
    stopping = true;
    // Mark the lock first, before anything can fail: a lock marked pending is never reclaimed after this
    // process exits, so a later failure to record the outcome leaves the next run blocked.
    let pendingMarked = false;
    try { release?.setCustody({ pending: true }); pendingMarked = true; } catch { /* retried once the wait is over */ }
    // Stop the worker (whose own handler stops its model groups) so no token is spent while state is written.
    // A call already counted in state stays counted; a later run resumes from the saved state.
    let unresolved: number[] = [];
    try { unresolved = await terminateAllGroups({ termMs: 5000, killMs: 2000 }); } catch { unresolved = trackedGroups(); }
    const { confirmed, nested, groups } = await confirmStop(unresolved, 2000);
    let recorded = false;
    // Everything below is synchronous, so no ordinary continuation can run between the grant and the revoke.
    writing = true;
    try {
      if (!confirmed) {
        // Unknown termination: the lock must carry custody. If it cannot be written, record nothing else
        // and keep the lock (never release it), so the failure is visible as an unrecorded stop.
        try { release?.setCustody({ nested, groups }); } catch (e) {
          if (!pendingMarked) { try { release?.setCustody({ pending: true }); } catch { /* nothing more can be written */ } }
          throw e;
        }
        stop(`Interrupted by ${name}; process termination unconfirmed, the next run waits until those processes exit`);
      } else stop(`Interrupted by ${name}`);
      recorded = true;
    } catch { /* state stays as last saved */ }
    // Only a recorded, confirmed stop frees the lock; any other outcome leaves the custody record in it.
    if (recorded && confirmed) { try { release?.(); release = undefined; } catch { /* lock already gone */ } }
    process.exit(recorded ? 128 + signals[name] : 1);
  };
  const handlers = (Object.keys(signals) as (keyof typeof signals)[]).map(name => {
    const handler = () => { void onSignal(name); };
    process.on(name, handler);
    return [name, handler] as const;
  });
  try {
    if (!dir.startsWith(root + sep) || !/^[a-z0-9][a-z0-9-]*$/.test(opts.name)) throw new Error('Invalid project/change path');
    safePath(root, harness);
    safePath(root, join(dir, 'intent.md')); safePath(root, join(dir, 'plan.json'));
    safePath(root, stateFile);
    release = acquireProjectLock(root);
    mkdirSync(harness, { recursive: true });
    writable = true;
    const budget = budgetsSchema.parse(opts.budgets);
    const currentBranch = branch(root);
    const intent = readFileSync(join(dir, 'intent.md'), 'utf8');
    if (!hasApprovalRecord(intent)) throw new Error('Approved intent approval required');
    const verdict = planVerdict(dir);
    const configHash = hashBytes(JSON.stringify([budget, opts.configHash ?? '']));
    const contractHash = planContract(dir);
    if (existsSync(stateFile)) state = stateSchema.parse(JSON.parse(readFileSync(stateFile, 'utf8')));
    else {
      const initialHash = hashBytes(readFileSync(join(dir, 'plan.json')));
      // Skips made with orca task skip before the first run change only status and skip fields.
      if (verdict.bound !== initialHash && verdict.bound !== hashBytes(planBytesBeforeSkips(readPlanJson(dir)))) {
        throw new Error('Stale plan verdict');
      }
      state = { version: 1, intent_sha256: hashBytes(intent), plan_contract_sha256: contractHash,
        initial_plan_sha256: initialHash, plan_verdict_sha256: verdict.hash, config_sha256: configHash,
        branch: currentBranch, attempts: {}, tokens_reserved: 0, stages: {}, status: 'running' };
      save();
    }
    if (!state) throw new Error('Invalid loop state');
    if (state.tokens_reserved !== Object.values(state.attempts).reduce((sum, n) => sum + n, 0) * budget.maxTokensPerAttempt) {
      throw new Error('Saved token reservations disagree with spent attempts');
    }
    const check = () => {
      fence();
      deps.admission?.();
      if (!state || state.version !== 1 || state.config_sha256 !== configHash || state.branch !== branch(root)) throw new Error('Loop configuration or branch changed');
      const currentIntent = readFileSync(join(dir, 'intent.md'), 'utf8');
      if (!hasApprovalRecord(currentIntent) || hashBytes(currentIntent) !== state.intent_sha256) throw new Error('Intent approval changed during loop');
      if (planContract(dir) !== state.plan_contract_sha256 || planVerdict(dir).hash !== state.plan_verdict_sha256) throw new Error('Approved plan changed during loop');
      if (Date.now() - startTime >= budget.wallMs) throw new Error('Wall-clock budget exhausted');
    };
    let count = 0;
    const parallel = opts.parallel ?? 1;
    if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error('--parallel must be a positive integer');
    const passed = (verdict: string) => ['PASS', 'PASS_WITH_WARNINGS'].includes(verdict);
    const routeContext = { name: opts.name, dir, resumeCommand: command };
    const verdictOf = (result: GateOutcome) => (typeof result === 'string' ? result : result.verdict);
    /** A failing gate stops by its route; an unrecognized verdict is routed as BLOCK. */
    const gateStop = (result: GateOutcome, taskId?: string) => {
      const verdict = verdictOf(result), detail = typeof result === 'string' ? undefined : result.detail;
      const outcome = (['REVISE', 'REQUEST_REVIEWERS', 'BLOCK'] as const).find(v => v === verdict) ?? 'BLOCK';
      const routed = routeStop(opts.routes, outcome, `Code gate ${verdict}${detail ? `: ${detail}` : ''}`, { ...routeContext, task: taskId });
      return stop(routed.reason, routed.next);
    };
    const outcome = (t: PlanTask) => {
      if (state!.stages[t.id] === 'done') return 'done' as const;
      if (t.status === 'skipped') {
        if (state!.stages[t.id]) throw new Error(`${t.id} is marked skipped after the loop started it; a started task cannot be skipped`);
        return 'skipped' as const;
      }
      // Resume a task the loop already started before picking a new one; a task completed outside
      // the loop still waits for its predecessors before its gate runs.
      return state!.stages[t.id] || t.status === 'in_progress' ? 'started' as const : undefined;
    };
    /** RED for a task that has not started. */
    const startTask = async (task: PlanTask) => {
      if (task.status === 'complete' && !state!.stages[task.id]) state!.stages[task.id] = 'gate';
      if (!state!.stages[task.id]) {
        await deps.start(task.id); check();
        state!.stages[task.id] = 'apply'; save(); event('red', { task: task.id });
      }
    };
    /** Model attempts until GREEN; returns a stop when a budget runs out or an attempt is invalid. */
    const applyTask = async (task: PlanTask, plan: PlanJson): Promise<LoopResult | undefined> => {
      const limit = Math.min(budget.maxAttempts, plan.escalation.max_improvement_iterations);
      while (state!.stages[task.id] === 'apply') {
        check();
        if ((state!.attempts[task.id] ?? 0) >= limit) {
          const routed = routeStop(opts.routes, 'attempts_exhausted', 'Attempt budget exhausted',
            { ...routeContext, task: task.id, symptom: `${task.id}: test still failing` });
          return { status: 'stopped', reason: routed.reason, next_command: routed.next };
        }
        if (state!.tokens_reserved + budget.maxTokensPerAttempt > budget.tokenBudget) return { status: 'stopped', reason: 'Token reservation budget exhausted' };
        state!.attempts[task.id] = (state!.attempts[task.id] ?? 0) + 1;
        state!.tokens_reserved += budget.maxTokensPerAttempt; save(); event('attempt', { task: task.id, attempt: state!.attempts[task.id] });
        const result = await deps.attempt(task.id, budget.wallMs - (Date.now() - startTime), budget.maxTokensPerAttempt);
        check();
        if (result.status === 'complete') { state!.stages[task.id] = 'complete'; save(); }
        else if (result.status !== 'escalate') return { status: 'stopped', reason: result.reason ?? 'Pilotfish attempt invalid' };
      }
      return undefined;
    };
    /** GREEN and gate, always one task at a time in the main worktree. */
    const finishTask = async (task: PlanTask): Promise<LoopResult | undefined> => {
      if (state!.stages[task.id] === 'complete') {
        if (readPlanJson(dir).tasks.find(t => t.id === task.id)?.status !== 'complete') await deps.complete(task.id);
        check(); state!.stages[task.id] = 'gate'; save(); event('green', { task: task.id });
      }
      if (state!.stages[task.id] === 'gate') {
        if (task.kind === 'join') {
          // Every predecessor is gated and in the main worktree now; the whole suite must pass before this gate.
          if (!deps.suite) throw new Error(`${task.id} is a join task, but no suite command is configured (loop.config.json "suite")`);
          const suite = await deps.suite(task.id);
          check(); event('suite', { task: task.id, passed: suite.passed });
          if (!suite.passed) {
            const routed = routeStop(opts.routes, 'suite_failed', `Full suite failed at join ${task.id}: ${suite.summary}`,
              { ...routeContext, task: task.id, repro: opts.suiteRepro });
            return stop(routed.reason, routed.next);
          }
        }
        const result = await deps.gate(task.id);
        check(); event('gate', { task: task.id, verdict: verdictOf(result) });
        if (!passed(verdictOf(result))) return gateStop(result, task.id);
        // The driver gates the whole change when the plan was terminal at this gate; the project lock keeps
        // a skip from landing in between, so the same check here tells whether that gate was the final one.
        if (readPlanJson(dir).tasks.every(t => t.status === 'complete' || t.status === 'skipped')) state!.finalized = true;
        state!.stages[task.id] = 'done'; save();
      }
      count++;
      return undefined;
    };
    state.status = 'running'; save();
    for (;;) {
      check();
      const plan = readPlanJson(dir);
      if (!plan.tasks.length || new Set(plan.tasks.map(t => t.id)).size !== plan.tasks.length) throw new Error('Plan needs unique nonempty tasks');
      const graphErrors = validatePlanGraph(plan);
      if (graphErrors.length) throw new Error(`Invalid plan graph: ${graphErrors.join('; ')}`);
      const skipProblems = skipRecordProblems(dir);
      if (skipProblems.length) throw new Error(skipProblems.join('; '));
      if (parallel > 1 && !isDagPlan(plan)) throw new Error('--parallel needs a graph plan ("execution": "dag"); a legacy plan runs in order');
      const next = nextTask(plan, outcome);
      if (next.kind === 'blocked') return stop(`No task can run: ${next.reasons.join('; ')}`);
      const task = next.kind === 'task' ? next.task : undefined;
      if (!task) {
        if (plan.tasks.some(t => t.status !== 'complete' && t.status !== 'skipped')) throw new Error('Completed loop state disagrees with plan');
        if (!state.finalized) {
          // Reached when the last open task was an optional one skipped after every other task's gate:
          // no gate saw the whole plan terminal, so Apply is still open and no change-level gate exists.
          if (!deps.finalize) throw new Error('Final change-level gate required, but this driver cannot run it');
          const result = await deps.finalize();
          check(); event('gate', { task: null, verdict: verdictOf(result) });
          if (!passed(verdictOf(result))) return gateStop(result);
          state.finalized = true; save();
        }
        if (!await deps.verify()) return stop('Final executable verification failed', `orca verify ${opts.name}`);
        check(); state.status = 'complete'; delete state.reason; delete state.next_command; save(); event('complete', {});
        return { status: 'complete', state };
      }
      if (count >= budget.maxTasks) return stop('Task budget exhausted');
      // A task already past its model attempts finishes first, alone; otherwise every ready task that has
      // not reached GREEN yet may share one batch. File scopes of ready tasks never overlap (slice 1).
      const finishing = plan.tasks.find(t => state!.stages[t.id] === 'complete' || state!.stages[t.id] === 'gate');
      const batch = parallel > 1 && !finishing
        ? readyTasks(plan, outcome).filter(t => t.status !== 'complete').slice(0, Math.min(parallel, budget.maxTasks - count))
        : [];
      if (batch.length > 1) {
        for (const t of batch) await startTask(t);
        event('batch', { tasks: batch.map(t => t.id) });
        const settled = await Promise.allSettled(batch.map(t => applyTask(t, plan)));
        const failure = settled.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
        if (failure) throw failure.reason;
        const halted = settled.map(r => (r as PromiseFulfilledResult<LoopResult | undefined>).value).find(Boolean);
        if (halted) return stop(halted.reason!, halted.next_command);
        for (const t of batch) { const halt = await finishTask(t); if (halt) return halt; }
        continue;
      }
      // A task past GREEN was started after its predecessors, so it is ready; finish it before retrying a peer.
      const current = finishing ?? task;
      await startTask(current);
      const halted = await applyTask(current, plan);
      if (halted) return stop(halted.reason!, halted.next_command);
      const halt = await finishTask(current);
      if (halt) return halt;
    }
  } catch (error) {
    if (stopping && !writing) await new Promise<never>(() => { /* the signal handler ends the process */ });
    if (!writable) return { status: 'stopped', reason: (error as Error).message, next_command: command };
    return stop((error as Error).message);
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
    if (release && !stopping) {
      // A worker that could not confirm its model stopped leaves custody in the lock instead of freeing it.
      if (hasNestedUnconfirmed()) {
        try { release.setCustody({ nested: true, groups: trackedGroups().filter(g => Number.isSafeInteger(g) && g > 0) }); } catch { /* lock stays */ }
      } else release();
    }
  }
}
