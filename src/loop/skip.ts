import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { hasApprovalRecord } from '../harness/gate-plan.js';
import { readPlanJson, writePlanJson } from '../harness/plan-json.js';
import { isDagPlan, planBytesBeforeSkips, validatePlanGraph } from '../harness/plan-graph.js';
import { hashBytes } from '../verify/execution.js';
import { acquireProjectLock, safePath } from './process.js';
import { planContract, planVerdictFile } from './controller.js';

export interface SkipInput { root: string; changeDir: string; taskId: string; reason: string; now?: () => Date }
export interface SkipResult { task: string; reason: string; at: string; plan_contract_sha256: string }

/**
 * Skip one pending optional task of an approved graph plan (#17). Refuses a required task, a task the
 * loop or an operator already started, and any change to the approval binding. Writes the skip into
 * plan.json and the loop event log; a skipped task contributes no test receipt or evidence.
 */
export function skipTask(input: SkipInput): SkipResult {
  const root = resolve(input.root), dir = resolve(input.changeDir);
  if (!dir.startsWith(root + sep)) throw new Error('Invalid project/change path');
  const reason = input.reason.trim();
  if (!reason) throw new Error('A skip needs a reason (--reason "...")');
  const harness = safePath(root, join(dir, '.harness'));
  const release = acquireProjectLock(root);
  try {
    const intent = readFileSync(safePath(root, join(dir, 'intent.md')), 'utf8');
    if (!hasApprovalRecord(intent)) throw new Error('Approved intent required before skipping a task');
    const plan = readPlanJson(dir);
    if (!isDagPlan(plan)) throw new Error('Only a graph plan ("execution": "dag") has optional tasks to skip');
    const errors = validatePlanGraph(plan);
    if (errors.length) throw new Error(`Invalid plan graph: ${errors.join('; ')}`);
    const task = plan.tasks.find(t => t.id === input.taskId);
    if (!task) throw new Error(`No task ${input.taskId} in plan.json`);
    if (task.optional !== true) throw new Error(`${task.id} is required; only an optional task can be skipped`);
    if (task.status !== 'pending' || task.red) throw new Error(`${task.id} has already started (${task.status}); only a pending task can be skipped`);

    const verdict = planVerdictFile(dir);
    const contract = planContract(dir);
    const stateFile = join(harness, 'loop-state.json');
    if (existsSync(stateFile)) {
      const state = z.object({ plan_contract_sha256: z.string(), plan_verdict_sha256: z.string(),
        stages: z.record(z.string(), z.string()) }).passthrough().parse(JSON.parse(readFileSync(stateFile, 'utf8')));
      if (state.plan_contract_sha256 !== contract || state.plan_verdict_sha256 !== verdict.hash) {
        throw new Error('The approved plan changed since the loop started; skip refused');
      }
      if (state.stages[task.id]) throw new Error(`${task.id} has already started in the loop; only a pending task can be skipped`);
    } else if (verdict.bound !== hashBytes(readFileSync(join(dir, 'plan.json'))) &&
               verdict.bound !== hashBytes(planBytesBeforeSkips(plan))) {
      throw new Error('plan.json no longer matches its passing plan verdict; skip refused');
    }

    const at = (input.now ?? (() => new Date()))().toISOString();
    task.status = 'skipped';
    task.skip = { reason, at, plan_contract_sha256: contract, plan_verdict_sha256: verdict.hash };
    writePlanJson(dir, plan);
    mkdirSync(harness, { recursive: true });
    appendFileSync(safePath(root, join(harness, 'loop-events.jsonl')),
      JSON.stringify({ timestamp: at, kind: 'skipped', detail: { task: task.id, reason, plan_contract_sha256: contract } }) + '\n');
    return { task: task.id, reason, at, plan_contract_sha256: contract };
  } finally {
    release();
  }
}
