// Classifies a spawnSync result: an orderly exit is a numeric status with no signal, timeout or spawn error.
export function classifyRun(run) {
  if (run.error) return { kind: 'interrupted', detail: `spawn error or timeout: ${run.error.message ?? run.error}` };
  if (run.signal) return { kind: 'interrupted', detail: `killed by signal ${run.signal}` };
  if (typeof run.status !== 'number') return { kind: 'interrupted', detail: 'no exit status' };
  return { kind: run.status === 0 ? 'passed' : 'refused', detail: `exit ${run.status}` };
}
