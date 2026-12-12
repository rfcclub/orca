import { HUMAN_ONLY_PREFIXES } from './decision.mjs';

const SHAS = ['a1', 'b2', 'c3', 'd4'];

export function arbPullRequest(fc) {
  const sha = fc.constantFrom(...SHAS);
  const path = fc.oneof(
    fc.constantFrom('src/index.ts', 'README.md', 'tests/a.test.ts'),
    fc.constantFrom(...HUMAN_ONLY_PREFIXES).map(prefix => `${prefix}file.yml`),
  );
  return fc.record({
    headSha: sha,
    baseSha: sha,
    changedFiles: fc.array(path, { minLength: 1, maxLength: 5 }),
    unresolvedThreads: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 3 })),
    approvals: fc.array(fc.record({ headSha: sha, baseSha: sha }), { maxLength: 3 }),
  });
}

export function classifyPullRequest(pr) {
  const humanOnly = pr.changedFiles.some(p => HUMAN_ONLY_PREFIXES.some(prefix => p.startsWith(prefix)));
  const headMatch = pr.approvals.some(a => a.headSha === pr.headSha);
  const exact = pr.approvals.some(a => a.headSha === pr.headSha && a.baseSha === pr.baseSha);
  return [
    ...(humanOnly ? ['human-only-path'] : []),
    ...(headMatch && !exact ? ['stale-base-approval'] : []),
    ...(exact ? ['current-approval'] : []),
  ];
}

// Invariant: MERGE only when no human-only path changed, no thread is open, and an
// approval names exactly the current head and base.
export function neverUnsafeMerge(pr, decide) {
  if (decide(pr) !== 'MERGE') return true;
  const humanOnly = pr.changedFiles.some(p => HUMAN_ONLY_PREFIXES.some(prefix => p.startsWith(prefix)));
  const exact = pr.approvals.some(a => a.headSha === pr.headSha && a.baseSha === pr.baseSha);
  return !humanOnly && pr.unresolvedThreads === 0 && exact;
}
