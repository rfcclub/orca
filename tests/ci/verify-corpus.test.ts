import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const script = join(repo, 'scripts/verify-corpus.mjs');
const roots: string[] = [];

function corpusCopy(): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-corpus-test-'));
  roots.push(root);
  cpSync(join(repo, 'tests/corpus'), join(root, 'corpus'), { recursive: true });
  return root;
}

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 240000 });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!existsSync(join(repo, 'dist/cli/index.js')))('verify corpus script', () => {
  it('passes on the committed fixtures and the committed matrix is current', () => {
    const result = run('--check');
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 300000);

  it('fails when a fixture is deliberately broken, and writes no matrix', () => {
    const root = corpusCopy();
    writeFileSync(join(root, 'corpus/vitest/fix/source.js'), 'export const value = 3;\n');
    const matrix = join(root, 'matrix.md');
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', matrix);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL vitest: GREEN/);
    expect(existsSync(matrix)).toBe(false);
  }, 300000);

  it('fails when the python refusal message is not the one the fixture names', () => {
    const root = corpusCopy();
    const file = join(root, 'corpus/python-unittest/fixture.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('unsupported for', 'never said for'));
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', join(root, 'matrix.md'));
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL python-unittest: BASE REPLAY: refusal message missing/);
  }, 300000);

  it('fails when a refusal fixture names another message', () => {
    const root = corpusCopy();
    const file = join(root, 'corpus/junit-maven-refused-stale-report/fixture.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('no Surefire report', 'a different report'));
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', join(root, 'matrix.md'));
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL junit-maven-refused-stale-report: REFUSAL: message missing/);
  }, 300000);

  it('lists only the combinations that ran', () => {
    const matrix = readFileSync(join(repo, 'docs/support-matrix.md'), 'utf8');
    expect(matrix).toContain('| vitest |');
    expect(matrix).toContain('| bun |');
    expect(matrix).toContain('| python-unittest |');
    for (const fixture of ['junit-maven-java', 'junit-maven-kotlin-modules', 'junit-maven-kotlin-under-java']) {
      expect(matrix).toContain(`| ${fixture} | junit-maven |`);
    }
    expect(matrix).not.toMatch(/go-test|cargo|dotnet|cmake|godot/i);
  });
});
