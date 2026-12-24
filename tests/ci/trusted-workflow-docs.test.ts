import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('documents trusted enforce workflow controls and acceptance probe', () => {
  const guidance = readFileSync('docs/github-action.md', 'utf8').split('### Required-check deployment checklist')[1];
  expect(guidance).toContain('organization or enterprise ruleset');
  expect(guidance).toContain('required code-owner approval');
  expect(guidance).toContain('Do not build, install from, or execute PR-head code');
  expect(guidance).toContain('a failing assertion and a change from enforce to shadow');
  expect(guidance).toContain('the positive control');
  expect(guidance).toContain('isolated disposable runner/cache');
});
