import { it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { assertProperty, fc } from '@gotako/orca/property';
import { arbPullRequest, classifyPullRequest, neverUnsafeMerge } from './generator.mjs';
import { mergeDecision } from './decision.mjs';

it('[merge-decision-never-unsafe-merge]', async () => {
  const result = await assertProperty({
    id: 'merge-decision-never-unsafe-merge',
    seed: 20261212,
    numRuns: 1000,
    corpus: fileURLToPath(new URL('./orca/corpus/merge-decision-never-unsafe-merge.json', import.meta.url)),
    arbitrary: arbPullRequest(fc),
    predicate: pr => neverUnsafeMerge(pr, mergeDecision),
    classify: classifyPullRequest,
  });
  expect(result.failed).toBe(false);
  expect(result.successful_runs).toBe(1000);
});

it('[merge-decision-current-approval-merges]', () => {
  expect(mergeDecision({
    headSha: 'a1', baseSha: 'b2', changedFiles: ['src/index.ts'], unresolvedThreads: 0,
    approvals: [{ headSha: 'a1', baseSha: 'b2' }],
  })).toBe('MERGE');
});
