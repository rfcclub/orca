import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGateCode } from '../harness/gate-code.js';
import { readPhaseJson, recordPhaseComplete, writePhaseJson } from '../harness/phase-json.js';
import { safePath } from './process.js';
import { reviewedCodeDiff, reviewedCodeHead } from '../harness/code-diff.js';
import { hashBytes } from '../verify/execution.js';

export function requireFreshLoopGate(root: string, changeDir: string): void {
  const folder = safePath(root, join(changeDir, '.harness/gate-verdicts'));
  const names = readdirSync(folder).filter(n => /^\d+\.json$/.test(n)).sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)));
  if (!names.length) throw new Error('Final code gate evidence required');
  const gate = JSON.parse(readFileSync(safePath(root, join(folder, names.at(-1)!)), 'utf8'));
  if (gate.task_id || !['PASS', 'PASS_WITH_WARNINGS'].includes(gate.verdict)) {
    throw new Error('Final passing code gate required');
  }
  if (gate.bound_diff_sha256 !== hashBytes(reviewedCodeDiff(changeDir))) {
    throw new Error('Stale code gate: reviewed source changed; review the edit and rerun the final gate');
  }
}

const REVIEWER_MISMATCH = 'the code gate bound a different diff or HEAD than the reviewers passed';

/**
 * Supersede the latest code-gate evidence with a loop-owned BLOCK (#71): the newest verdict file becomes BLOCK
 * (written to a temporary name, then renamed into place) and, without a task, phase.json loses its passing
 * gate-code verdict and completion. Every downstream check reads the newest verdict, so none can consume the
 * PASS the code gate wrote for code the reviewers did not see.
 */
export function invalidateLoopGate(changeDir: string, reason: string, taskId?: string): void {
  let bound = '';
  try { bound = hashBytes(reviewedCodeDiff(changeDir)); } catch { /* an uncollectable diff binds nothing */ }
  const folder = join(changeDir, '.harness/gate-verdicts');
  mkdirSync(folder, { recursive: true });
  const latest = Math.max(0, ...readdirSync(folder).map(n => /^(\d+)\.json$/.exec(n)).filter(m => m).map(m => Number(m![1])));
  const name = `${Math.max(Date.now(), latest + 1)}.json`, temporary = join(folder, `.${name}.tmp`);
  writeFileSync(temporary, JSON.stringify({ verdict: 'BLOCK', trust_score: 0, bound_diff_sha256: bound,
    blocking_issues: [reason], next_action: 'Rerun orca loop so the reviewers and the code gate see the same code.',
    source: 'orca-loop', ...(taskId ? { task_id: taskId } : {}) }, null, 2));
  renameSync(temporary, join(folder, name));
  if (taskId || !existsSync(join(changeDir, 'phase.json'))) return;
  const phase = readPhaseJson(changeDir);
  phase.gate_code_verdict = { verdict: 'BLOCK', bound_diff_sha256: bound, evidence_bound: {} };
  if (phase.phases['gate-code'].status === 'complete') phase.phases['gate-code'] = { ...phase.phases['gate-code'], status: 'stale' };
  writePhaseJson(changeDir, phase);
}

export async function loopGate(input: { root: string; changeDir: string; selfCheckPath: string; taskId?: string;
  /** The diff digest and HEAD the reviewers passed; a passing gate bound to anything else is superseded with BLOCK. */
  expect?: { diffSha256: string; head: string } }) {
  const result = await runGateCode({ changeDir: input.changeDir, projectRoot: input.root,
    selfCheckPath: safePath(input.root, input.selfCheckPath), taskId: input.taskId });
  const passed = ['PASS', 'PASS_WITH_WARNINGS'].includes(result.verdict);
  if (passed && input.expect && (result.bound_diff_sha256 !== input.expect.diffSha256
    || reviewedCodeHead(input.changeDir) !== input.expect.head)) {
    invalidateLoopGate(input.changeDir, REVIEWER_MISMATCH, input.taskId);
    return { ...result, verdict: 'BLOCK', blocking_issues: [...(result.blocking_issues ?? []), REVIEWER_MISMATCH] };
  }
  if (!input.taskId && passed) {
    try {
      recordPhaseComplete(input.changeDir, 'gate-code', [], [], { type: 'tool', marker: 'loop:code-gate-passed' });
    } catch (e) {
      if (!(e as Error).message.includes('phase.json not found')) throw e;
    }
  }
  return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loopGate(JSON.parse(readFileSync(process.argv[2], 'utf8')))
    .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
    .catch(error => { console.error(`Loop gate failed: ${(error as Error).message}`); process.exitCode = 1; });
}
