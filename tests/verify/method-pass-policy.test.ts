import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptsMethodPass, methodPassRefusal } from '../../src/verify/execution.js';

const roots: string[] = [];
function root(config: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-method-pass-'));
  roots.push(dir);
  mkdirSync(join(dir, 'openspec'));
  writeFileSync(join(dir, 'openspec/config.yaml'), config);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const green = { outcome: 'green' as const,
  assertions: [{ id: 'CALC-001', test: 't', name: 'n', status: 'passed', failures: [], evidence: 'method-pass' as const }] };

describe('method-pass opt-in', () => {
  it('accepts exactly one plain true', () => {
    const dir = root('schema: spec-driven\ntdd:\n  framework: go-test\n  accept_method_pass: true\n');
    expect(acceptsMethodPass(dir)).toBe(true);
    expect(methodPassRefusal(dir, green)).toBeUndefined();
  });

  it.each([
    ['absent', 'tdd:\n  framework: go-test\n'],
    ['false', 'tdd:\n  accept_method_pass: false\n'],
    ['repeated, last true', 'tdd:\n  accept_method_pass: false\n  accept_method_pass: true\n'],
    ['repeated, first true', 'tdd:\n  accept_method_pass: true\n  accept_method_pass: false\n'],
    ['repeated across tdd sections', 'tdd:\n  accept_method_pass: true\nother:\n  x: 1\ntdd:\n  accept_method_pass: true\n'],
    ['quoted', 'tdd:\n  accept_method_pass: "true"\n'],
    ['with a comment', 'tdd:\n  accept_method_pass: true # temporary\n'],
    ['outside tdd', 'accept_method_pass: true\ntdd:\n  framework: go-test\n'],
  ])('keeps the strict gate on when the setting is %s', (_label, config) => {
    const dir = root(config);
    expect(acceptsMethodPass(dir)).toBe(false);
    expect(methodPassRefusal(dir, green)).toMatch(/CALC-001: .*method-pass/);
  });

  it('never refuses RED or a pass the runner saw a check in', () => {
    const dir = root('tdd:\n  framework: vitest\n');
    expect(methodPassRefusal(dir, { ...green, outcome: 'red' })).toBeUndefined();
    expect(methodPassRefusal(dir, { outcome: 'green', assertions: [{ ...green.assertions[0], evidence: undefined }] })).toBeUndefined();
  });
});
