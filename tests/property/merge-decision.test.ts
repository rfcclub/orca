import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertProperty, fc } from '../../src/property/runtime.js';
import { arbPullRequest, classifyPullRequest, neverUnsafeMerge } from '../../examples/merge-decision/generator.mjs';
import { headOnlyMergeDecision, mergeDecision } from '../../examples/merge-decision/decision.mjs';

const ID = 'merge-decision-never-unsafe-merge';

it('merge-decision property runs seeded and offline and covers every declared category', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-merge-decision-'));
  try {
    const result = await assertProperty({
      id: ID, seed: 20261212, numRuns: 1000, corpus: join(root, 'corpus.json'),
      arbitrary: arbPullRequest(fc), predicate: pr => neverUnsafeMerge(pr, mergeDecision),
      classify: classifyPullRequest,
    });
    expect(result.successful_runs).toBe(1000);
    expect(result.seed).toBe(20261212);
    for (const category of ['human-only-path', 'stale-base-approval', 'current-approval']) {
      expect(result.categories[category]).toBeGreaterThanOrEqual(50);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('approval bound to the head SHA only fails the property with its seed while the example scenario still passes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-merge-decision-mutant-'));
  const corpus = join(root, 'corpus.json');
  try {
    const scenario = { headSha: 'a1', baseSha: 'b2', changedFiles: ['src/index.ts'], unresolvedThreads: 0,
      approvals: [{ headSha: 'a1', baseSha: 'b2' }] };
    expect(headOnlyMergeDecision(scenario)).toBe('MERGE');
    const failure = await assertProperty({
      id: ID, seed: 20261212, numRuns: 1000, corpus,
      arbitrary: arbPullRequest(fc), predicate: pr => neverUnsafeMerge(pr, headOnlyMergeDecision),
    }).then(() => null, (error: Error) => error);
    expect(failure?.message).toMatch(/seed 20261212.*counterexample/);
    expect(JSON.parse(readFileSync(corpus, 'utf8')).cases).toHaveLength(1);
    expect(headOnlyMergeDecision({ ...scenario, baseSha: 'c3' })).toBe('MERGE');
    expect(mergeDecision({ ...scenario, baseSha: 'c3' })).toBe('HOLD');
    const fixed = await assertProperty({
      id: ID, seed: 7, numRuns: 10, corpus, arbitrary: arbPullRequest(fc),
      predicate: input => neverUnsafeMerge(input, mergeDecision),
    });
    expect(fixed.corpus.executed).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
