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

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 1500000 });
/** Runs the script with ORCA_ variables removed, so a fixture whose tool is named by one of them has no tool. */
const runWithoutOrcaEnv = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
  cwd: repo, encoding: 'utf8', timeout: 240000,
  env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ORCA_'))),
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!existsSync(join(repo, 'dist/cli/index.js')))('verify corpus script', () => {
  it('passes on the committed fixtures and the committed matrix is current', () => {
    const result = run('--check');
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 1500000);

  it('fails when a fixture is deliberately broken, and writes no matrix on a partial run', () => {
    const root = corpusCopy();
    writeFileSync(join(root, 'corpus/vitest/fix/source.js'), 'export const value = 3;\n');
    const matrix = join(root, 'matrix.md');
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', matrix, '--only', 'vitest');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL vitest: GREEN/);
    expect(existsSync(matrix)).toBe(false);
  }, 300000);

  it('fails when the python refusal message is not the one the fixture names', () => {
    const root = corpusCopy();
    const file = join(root, 'corpus/python-unittest/fixture.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('unsupported for', 'never said for'));
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', join(root, 'matrix.md'), '--only', 'python-unittest');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL python-unittest: BASE REPLAY: refusal message missing/);
  }, 300000);

  it('fails when a refusal fixture names another message', () => {
    const root = corpusCopy();
    const file = join(root, 'corpus/junit-maven-refused-stale-report/fixture.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('no Surefire report', 'a different report'));
    const result = run('--fixtures', join(root, 'corpus'), '--matrix', join(root, 'matrix.md'), '--only', 'junit-maven-refused-stale-report');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL junit-maven-refused-stale-report: REFUSAL: message missing/);
  }, 300000);

  it('fails a fixture whose tool is named by an unset variable, instead of skipping it', () => {
    const result = runWithoutOrcaEnv('--only', 'godot-gut');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/FAIL godot-gut: required tool `\$ORCA_GODOT --headless --version` is not available/);
  }, 240000);

  it('refuses an --only name that is not a fixture', () => {
    const result = run('--only', 'no-such-fixture');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No such fixture: no-such-fixture/);
  });

  it('lists the eleven positive combinations, each with base replay where the framework has it', () => {
    const matrix = readFileSync(join(repo, 'docs/support-matrix.md'), 'utf8');
    const rows: Record<string, [string, string]> = {
      'bun': ['bun', 'RED → GREEN'],
      'cargo-test': ['cargo-test', 'RED → GREEN'],
      'cmake-gtest': ['cmake-gtest', 'RED → GREEN'],
      'dotnet-test': ['dotnet-test', 'RED → GREEN'],
      'go-test': ['go-test', 'RED → GREEN'],
      'godot-gut': ['godot-gut', 'RED → GREEN'],
      'junit-maven-java': ['junit-maven', 'RED → GREEN'],
      'junit-maven-kotlin-modules': ['junit-maven', 'RED → GREEN'],
      'junit-maven-kotlin-under-java': ['junit-maven', 'RED → GREEN'],
      'python-unittest': ['python-unittest', 'refused'],
      'vitest': ['vitest', 'RED → GREEN'],
    };
    for (const [fixture, [framework, replay]] of Object.entries(rows)) {
      expect(matrix).toContain(`| ${fixture} | ${framework} | value-two | yes | yes | ${replay} |`);
    }
    const positive = matrix.split('## Refused cases')[0].split('\n').filter(l => /^\| [a-z]/.test(l) && !l.startsWith('| Fixture'));
    expect(positive).toHaveLength(11);
  });
});
