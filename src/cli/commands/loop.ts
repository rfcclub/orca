import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getProjectRoot, getChangeDir, listChanges } from '../utils.js';
import { planContract, runLoop, type LoopBudgets } from '../../loop/controller.js';
import { runBounded, safePath, processIdentity } from '../../loop/process.js';
import { validateLoopConfig, requireTaskRed } from '../../loop/worker.js';
import { createTaskWorktree, copyTaskFiles } from '../../loop/worktree.js';
import { readPlanJson } from '../../harness/plan-json.js';
import { hashBytes } from '../../verify/execution.js';
import { recordPhaseComplete } from '../../harness/phase-json.js';
import { invalidateLoopGate, requireFreshLoopGate } from '../../loop/gate-worker.js';
import { mostSevere, readReviewerVerdict } from '../../loop/routes.js';
import { reviewedCodeDiff, reviewedCodeHead } from '../../harness/code-diff.js';

export interface SelfCheckGreenReceipt {
  outcome: string;
  report: string;
  report_sha256: string;
  command: { executable: string; args: string[]; exit_code: number | null };
}

export function formatSelfCheckEvidenceOutput(green: SelfCheckGreenReceipt): string {
  const parsed = JSON.parse(green.report) as {
    success?: boolean;
    numTotalTests?: number;
    numPassedTests?: number;
    numFailedTests?: number;
    numPendingTests?: number;
    numTodoTests?: number;
    testResults: Array<{ assertionResults: Array<{ status: string; fullName: string }> }>;
  };
  const assertions = parsed.testResults.flatMap(t => t.assertionResults);
  const passed = assertions.filter(a => a.status === 'passed').length;
  const failed = assertions.filter(a => a.status === 'failed').length;
  const pending = assertions.filter(a => ['skipped', 'pending', 'disabled'].includes(a.status)).length;
  const todo = assertions.filter(a => a.status === 'todo').length;
  const skipped = pending + todo;
  const total = assertions.length;
  const totalsConsistent =
    (parsed.numTotalTests === undefined || parsed.numTotalTests === total) &&
    (parsed.numPassedTests === undefined || parsed.numPassedTests === passed) &&
    (parsed.numFailedTests === undefined || parsed.numFailedTests === failed) &&
    (parsed.numPendingTests === undefined ||
      (parsed.numTodoTests === undefined
        ? parsed.numPendingTests === pending || parsed.numPendingTests === skipped
        : parsed.numPendingTests === pending)) &&
    (parsed.numTodoTests === undefined || parsed.numTodoTests === todo);
  const isPassingGreen =
    green.outcome === 'green' &&
    green.command.exit_code === 0 &&
    parsed.success === true &&
    totalsConsistent &&
    passed > 0 &&
    failed === 0;
  const summary = isPassingGreen
    ? `${passed} passed, 0 failed (${total} total${skipped > 0 ? `, ${skipped} skipped` : ''}). `
    : '';
  const titles = assertions.map(a => `${a.status}: ${a.fullName}`);
  return `Actual ${green.outcome}. ${summary}Reporter sha256 ${green.report_sha256}. ${titles.join('; ')}`;
}

function flag(args: string[], key: string): string | undefined {
  const i = args.indexOf(key);
  if (i === -1) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${key} requires a value`);
  return args[i + 1];
}
function integer(args: string[], key: string, fallback: number): number {
  const value = flag(args, key);
  return z.number().int().positive().parse(value ? Number(value) : fallback);
}
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export async function cmdLoop(name: string, args: string[]): Promise<void> {
  const root = getProjectRoot(), dir = getChangeDir(name);
  let configPath = resolve(root, 'loop.config.json');
  let configBytes: Buffer, config: ReturnType<typeof validateLoopConfig>, budgets: LoopBudgets, parallel: number;
  try {
    configPath = resolve(root, flag(args, '--config') ?? 'loop.config.json');
    configBytes = readFileSync(configPath);
    config = validateLoopConfig(JSON.parse(configBytes.toString('utf8')));
    budgets = { maxTasks: integer(args, '--max-tasks', 4), maxAttempts: integer(args, '--max-attempts', 3),
      wallMs: integer(args, '--wall-ms', 120000), tokenBudget: integer(args, '--token-budget', 12000),
      maxTokensPerAttempt: integer(args, '--max-tokens', 2000) };
    parallel = integer(args, '--parallel', 1);
    const joins = readPlanJson(dir).tasks.filter(t => t.kind === 'join').map(t => t.id);
    if (joins.length && !config.suite) throw new Error(`join task ${joins.join(', ')} needs "suite" (the full test command, e.g. {"command": "./mvnw", "args": ["test"]})`);
  } catch (error) {
    console.log(JSON.stringify({ status: 'stopped', reason: `Fix loop configuration: ${(error as Error).message}`,
      next_command: ['orca', 'loop', quote(name), '--config', quote(configPath)].join(' ') }, null, 2));
    process.exitCode = 2;
    return;
  }
  const began = Date.now();
  const remaining = () => budgets.wallMs - (Date.now() - began);
  const env = Object.fromEntries(config.driver.env.filter(n => process.env[n] !== undefined).map(n => [n, process.env[n]!]));
  const selfCli = fileURLToPath(new URL('../index.js', import.meta.url));
  const worker = fileURLToPath(new URL('../../loop/worker.js', import.meta.url));
  const gateWorker = fileURLToPath(new URL('../../loop/gate-worker.js', import.meta.url));
  const receipts = join(dir, '.harness/loop-commands');
  const invoke = async (command: string, commandArgs: string[], label: string) => {
    mkdirSync(safePath(root, receipts), { recursive: true });
    const receipt = await runBounded({ command, args: commandArgs, cwd: root, timeoutMs: remaining(), env });
    writeFileSync(safePath(root, join(receipts, `${Date.now()}-${label}-${randomUUID()}.json`)),
      JSON.stringify({ command, args: commandArgs, ...receipt }, null, 2));
    if (receipt.exit_code !== 0) throw new Error(receipt.timed_out ? 'Wall-clock budget exhausted' :
      receipt.output_exceeded ? 'Command output exceeded cap' : `${label} failed: ${receipt.stderr || receipt.stdout}`);
    return receipt;
  };
  const orca = (a: string[], label: string) => invoke(process.execPath, [selfCli, ...a], label);
  const runWorker = async (path: string, input: unknown, label: string) => {
    const inputPath = safePath(root, join(dir, `.harness/loop-${label}-input.json`));
    writeFileSync(inputPath, JSON.stringify(input, null, 2), { mode: 0o600 });
    const r = await invoke(process.execPath, [path, inputPath], label);
    return JSON.parse(r.stdout);
  };
  const writeSelfCheck = (tasks: ReturnType<typeof readPlanJson>['tasks']): string => {
    const selfCheckPath = safePath(root, join(dir, '.harness/loop-self-check.md'));
    const evidence = tasks.map(task => {
      const green = task.green!;
      return {
        type: 'command',
        command: [green.command.executable, ...green.command.args].join(' '),
        exit_code: green.command.exit_code,
        output: formatSelfCheckEvidenceOutput(green),
      };
    });
    const claims = tasks.map(task => `- ${task.id}: ${task.acceptance}`).join('\n');
    writeFileSync(selfCheckPath, `# Self-Check\n\n## Claims\n${claims}\n\n## Evidence\n\`\`\`json\n${JSON.stringify(evidence, null, 2)}\n\`\`\`\n\n## Known Limitations\n- LLM semantic review is not enabled by the controller.\n\n## Unresolved Assumptions\n- The operator configured a driver-enforced token cap.\n`);
    return selfCheckPath;
  };
  const resumeCommand = ['orca', 'loop', quote(name), '--config', quote(configPath),
    '--max-tasks', String(budgets.maxTasks), '--max-attempts', String(budgets.maxAttempts),
    '--wall-ms', String(budgets.wallMs), '--token-budget', String(budgets.tokenBudget),
    '--max-tokens', String(budgets.maxTokensPerAttempt), ...(parallel > 1 ? ['--parallel', String(parallel)] : [])].join(' ');
  /**
   * Reviewer fan-out (#17 slice 3): every configured reviewer sees the diff the code gate reviews, at once.
   * Their verdicts are combined first; only when none objects does the code gate run (and, at the last task,
   * Apply close), so a reviewer's objection never leaves a passing code-gate record behind. The reviewers'
   * PASS counts only for the exact diff and HEAD the code gate then binds; any drift stops the loop.
   */
  type GateRun = { verdict: string; bound_diff_sha256?: string };
  type Expect = { diffSha256: string; head: string } | undefined;
  const reviewThen = async (taskId: string | undefined, gate: (expect: Expect) => Promise<GateRun>) => {
    if (!config.reviewers.length) return (await gate(undefined)).verdict;
    const label = taskId ?? 'change';
    const diffFile = safePath(root, join(dir, `.harness/loop-review-${label}.diff`));
    const reviewed = reviewedCodeDiff(dir), reviewedHead = reviewedCodeHead(dir);
    writeFileSync(diffFile, reviewed, { mode: 0o600 });
    mkdirSync(safePath(root, receipts), { recursive: true });
    const reviews = await Promise.all(config.reviewers.map(async reviewer => {
      const args = reviewer.args.map(a => a.replaceAll('{diffFile}', diffFile).replaceAll('{task}', label));
      const reviewerEnv = Object.fromEntries(reviewer.env.filter(n => process.env[n] !== undefined).map(n => [n, process.env[n]!]));
      const receipt = await runBounded({ command: reviewer.command, args, cwd: root, timeoutMs: remaining(), env: reviewerEnv,
        maxOutputBytes: 4 * 1024 * 1024 });
      writeFileSync(safePath(root, join(receipts, `${Date.now()}-review-${reviewer.name}-${label}-${randomUUID()}.json`)),
        JSON.stringify({ reviewer: reviewer.name, command: reviewer.command, args, reviewed_diff_sha256: hashBytes(reviewed),
          reviewed_head: reviewedHead, ...receipt }, null, 2));
      if (receipt.timed_out) throw new Error('Wall-clock budget exhausted');
      return { name: reviewer.name, ...readReviewerVerdict(receipt) };
    }));
    const worst = mostSevere(reviews.map(r => r.verdict));
    if (!['PASS', 'PASS_WITH_WARNINGS'].includes(worst)) {
      const objections = reviews.filter(r => r.verdict === worst).map(r => `${r.name}${r.summary ? ` (${r.summary})` : ''}`);
      return { verdict: worst, detail: `reviewer ${objections.join(', ')}` };
    }
    const drift = { verdict: 'BLOCK', detail: 'the reviewed code changed while reviewers ran; rerun the loop to review it again' };
    if (reviewedCodeDiff(dir) !== reviewed || reviewedCodeHead(dir) !== reviewedHead) return drift;
    // The gate worker refuses to publish a PASS bound to other code; a HEAD move after it returned is caught here.
    const run = await gate({ diffSha256: hashBytes(reviewed), head: reviewedHead });
    if (run.bound_diff_sha256 !== hashBytes(reviewed) || reviewedCodeHead(dir) !== reviewedHead) {
      invalidateLoopGate(dir, 'the code changed after the reviewers passed it', taskId);
      return drift;
    }
    // The code gate's own verdict stands (an unknown one still stops the loop); a reviewer's warning carries over a plain PASS.
    return run.verdict === 'PASS' && worst === 'PASS_WITH_WARNINGS' ? worst : run.verdict;
  };
  const result = await runLoop({ root, changeDir: dir, name, budgets, configHash: hashBytes(configBytes), resumeCommand, parallel,
    routes: config.routes, suiteRepro: config.suite ? [config.suite.command, ...config.suite.args].map(quote).join(' ') : undefined }, {
    admission: () => {
      if (hashBytes(readFileSync(configPath)) !== hashBytes(configBytes)) throw new Error('Driver configuration changed during loop');
    },
    start: async id => {
      const task = readPlanJson(dir).tasks.find(t => t.id === id)!;
      if (task.status === 'in_progress') requireTaskRed(root, task);
      else await orca(['plan-json', 'start', name, id], 'red');
    },
    attempt: async (id, remainingMs, maxTokens) => {
      const parentOwner = { pid: process.pid, started: processIdentity(process.pid) };
      if (parallel === 1) return runWorker(worker, { root, changeDir: dir, taskId: id, config, remainingMs, maxTokens, parentOwner }, 'attempt');
      // Parallel attempts each write only in their own worktree; RED, GREEN and gates stay in this one.
      const plan = readPlanJson(dir), task = plan.tasks.find(t => t.id === id)!;
      const worktree = createTaskWorktree(root, name, id, { planContract: planContract(dir),
        admit: plan.tasks.flatMap(t => [...t.files, t.test]) });
      const result = await runWorker(worker, { root: worktree.path, redRoot: root, changeDir: dir, taskId: id, config,
        remainingMs, maxTokens, parentOwner }, `attempt-${id}`);
      // A retry reuses the worktree; it goes away once GREEN files are back in the main worktree.
      if (result.status === 'complete') { copyTaskFiles(worktree.path, root, task.files); worktree.remove(); }
      return result;
    },
    complete: async id => {
      const task = readPlanJson(dir).tasks.find(t => t.id === id)!;
      await invoke('git', ['add', '--', ...task.files, task.test], 'stage');
      await orca(['plan-json', 'complete', name, id], 'green');
    },
    gate: async id => {
      const plan = readPlanJson(dir), task = plan.tasks.find(t => t.id === id)!;
      const allComplete = plan.tasks.every(t => t.status === 'complete' || t.status === 'skipped');
      // Include newly created production/test files in the exact diff seen by Seal.
      await invoke('git', ['add', '--', ...task.files, task.test], 'stage');
      return reviewThen(allComplete ? undefined : id, async expect => {
        // Apply closes only once every reviewer passed; phase.json is outside the reviewed diff.
        if (allComplete) await orca(['plan-json', 'finish', name], 'finish-apply');
        const selfCheckPath = writeSelfCheck([task]);
        return runWorker(gateWorker, { root, changeDir: dir, selfCheckPath, ...(allComplete ? {} : { taskId: id }),
          ...(expect ? { expect } : {}) }, 'gate');
      });
    },
    suite: async id => {
      const suite = config.suite!;
      const suiteEnv = Object.fromEntries(suite.env.filter(n => process.env[n] !== undefined).map(n => [n, process.env[n]!]));
      mkdirSync(safePath(root, receipts), { recursive: true });
      const receipt = await runBounded({ command: suite.command, args: suite.args, cwd: root, timeoutMs: remaining(),
        env: suiteEnv, maxOutputBytes: 16 * 1024 * 1024 });
      writeFileSync(safePath(root, join(receipts, `${Date.now()}-suite-${id}-${randomUUID()}.json`)),
        JSON.stringify({ command: suite.command, args: suite.args, ...receipt }, null, 2));
      if (receipt.timed_out) throw new Error('Wall-clock budget exhausted');
      if (receipt.output_exceeded) return { passed: false, summary: 'suite output exceeded the 16 MiB cap' };
      const tail = (receipt.stderr.trim() || receipt.stdout.trim()).split('\n').slice(-5).join(' | ').slice(0, 500);
      return { passed: receipt.exit_code === 0, summary: `exit ${receipt.exit_code}${tail ? `: ${tail}` : ''}` };
    },
    finalize: async () => {
      // The last open task was skipped after every other task's gate: close Apply and gate the whole change.
      const plan = readPlanJson(dir);
      return reviewThen(undefined, async expect => {
        await orca(['plan-json', 'finish', name], 'finish-apply');
        const selfCheckPath = writeSelfCheck(plan.tasks.filter(t => t.status === 'complete'));
        return runWorker(gateWorker, { root, changeDir: dir, selfCheckPath, ...(expect ? { expect } : {}) }, 'gate');
      });
    },
    verify: async () => {
      requireFreshLoopGate(root, dir);
      await orca(['verify', name], 'verify');
      const verifyPath = safePath(root, join(dir, '.orca-verify.json'));
      try { recordPhaseComplete(dir, 'verify', [], [{ path: '.orca-verify.json', sha256: hashBytes(readFileSync(verifyPath)) }],
        { type: 'tool', marker: 'loop:executable-verify-passed' }); }
      catch (e) { if (!(e as Error).message.includes('phase.json not found')) throw e; }
      requireFreshLoopGate(root, dir);
      return true;
    },
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'complete') process.exitCode = 2;
}

export async function cmdLoopWatch(args: string[]): Promise<void> {
  const root = getProjectRoot();
  const polls = args.includes('--once') ? 1 : integer(args, '--max-polls', 12);
  const interval = integer(args, '--interval-ms', 5000);
  const maxChanges = integer(args, '--max-changes', 1);
  let count = 0;
  for (let poll = 0; poll < polls && count < maxChanges; poll++) {
    for (const name of listChanges()) {
      const ready = safePath(root, join(getChangeDir(name), '.harness/loop-ready.json'));
      if (!existsSync(ready)) continue;
      const value = z.object({ version: z.literal(1), ready: z.literal(true) }).strict().parse(JSON.parse(readFileSync(ready, 'utf8')));
      void value;
      renameSync(ready, safePath(root, ready.replace(/\.json$/, '.consumed.json')));
      await cmdLoop(name, args);
      count++;
      if (count >= maxChanges) break;
    }
    if (poll + 1 < polls && count < maxChanges) await new Promise(done => setTimeout(done, interval));
  }
  console.log(JSON.stringify({ polled: true, admitted: count }));
}
