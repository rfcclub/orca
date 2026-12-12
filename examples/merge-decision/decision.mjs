// Illustrative merge decision: a pure function of the pull request state.
// A real repository states its own human-only paths and approval policy.
export const HUMAN_ONLY_PREFIXES = ['.github/workflows/', 'policy/'];

function touchesHumanOnlyPath(changedFiles) {
  return changedFiles.some(path => HUMAN_ONLY_PREFIXES.some(prefix => path.startsWith(prefix)));
}

export function mergeDecision(pr) {
  if (touchesHumanOnlyPath(pr.changedFiles)) return 'HOLD';
  if (pr.unresolvedThreads > 0) return 'HOLD';
  const current = pr.approvals.some(a => a.headSha === pr.headSha && a.baseSha === pr.baseSha);
  return current ? 'MERGE' : 'HOLD';
}

// Deliberately flawed variant: binds the approval to the head SHA only, the flaw
// a reviewer found in a real spec that fixed-example scenarios did not catch.
export function headOnlyMergeDecision(pr) {
  if (touchesHumanOnlyPath(pr.changedFiles)) return 'HOLD';
  if (pr.unresolvedThreads > 0) return 'HOLD';
  return pr.approvals.some(a => a.headSha === pr.headSha) ? 'MERGE' : 'HOLD';
}
