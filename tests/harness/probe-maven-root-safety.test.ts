import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeRunner } from '../../src/harness/probe-runner.js';

const roots: string[] = [];
const previous = process.env.ORCA_MVN;
afterEach(() => { process.env.ORCA_MVN = previous; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(reactor: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'orca-root-probe-'));
  roots.push(root);
  mkdirSync(join(root, 'openspec'), { recursive: true });
  mkdirSync(join(root, 'src/test/java/demo'), { recursive: true });
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: junit-maven\n');
  writeFileSync(join(root, 'pom.xml'), reactor ? '<project><modules><module>app</module></modules></project>' : '<project/>');
  if (reactor) { mkdirSync(join(root, 'app')); writeFileSync(join(root, 'app/pom.xml'), '<project/>'); }
  const test = join(root, 'src/test/java/demo/CalcTest.java');
  writeFileSync(test, 'class CalcTest {}');
  process.env.ORCA_MVN = '/usr/bin/true';
  return { root, test };
}

it('[issue-142] probes a root test in a reactor with the plain root selection', () => {
  const { root, test } = fixture(true);
  const runner = probeRunner(root, test) as { run_command: [string, string[]] };
  expect('skip' in runner).toBe(false);
  expect(runner.run_command[1]).not.toContain('-pl');
});

it('[issue-127] retains the standalone Java probe', () => {
  const { root, test } = fixture(false);
  const runner = probeRunner(root, test);
  if ('skip' in runner) throw new Error(runner.skip);
  expect(runner.run_command[1]).toContain('-Dtest=demo.CalcTest');
});
