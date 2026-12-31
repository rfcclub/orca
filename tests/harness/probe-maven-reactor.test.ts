import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeRunner } from '../../src/harness/probe-runner.js';

const roots: string[] = [];
const previous = process.env.ORCA_MVN;
afterEach(() => { process.env.ORCA_MVN = previous; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function reactor() {
  const root = mkdtempSync(join(tmpdir(), 'orca-probe-reactor-'));
  roots.push(root);
  mkdirSync(join(root, 'openspec'), { recursive: true });
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: junit-maven\n');
  mkdirSync(join(root, 'app/src/test/java/demo'), { recursive: true });
  writeFileSync(join(root, 'pom.xml'), '<project><modules><module>app</module><module>lib</module></modules></project>');
  writeFileSync(join(root, 'app/pom.xml'), '<project/>');
  mkdirSync(join(root, 'lib/src/test/java/demo'), { recursive: true });
  writeFileSync(join(root, 'lib/pom.xml'), '<project/>');
  process.env.ORCA_MVN = '/usr/bin/true';
  return root;
}

it('[issue-142] probes a module test with the module selection verification uses', () => {
  const root = reactor();
  const java = join(root, 'app/src/test/java/demo/CalcTest.java');
  writeFileSync(java, 'package demo;\nclass CalcTest {}');
  const runner = probeRunner(root, java) as { run_command: [string, string[]]; failure_pattern: RegExp; assertion_evidence: string };
  expect('skip' in runner).toBe(false);
  const args = runner.run_command[1];
  expect(args).toEqual(expect.arrayContaining(['-pl', 'app', '-am', 'test', '-Dtest=demo.CalcTest', '-Dsurefire.failIfNoSpecifiedTests=false']));
  expect(runner.assertion_evidence).toBe('output-text');
  expect(runner.failure_pattern.test('[ERROR] org.opentest4j.AssertionFailedError: expected: <3> but was: <4>')).toBe(true);
  expect(runner.failure_pattern.test('[ERROR] COMPILATION ERROR : cannot find symbol')).toBe(false);
});

it('[issue-142] a weak module test is killed only by an assertion failure, run through the real command shape', () => {
  const root = reactor();
  const java = join(root, 'app/src/test/java/demo/CalcTest.java');
  writeFileSync(java, 'package demo;\nclass CalcTest {}');
  const fake = join(root, 'fake-mvn.sh');
  writeFileSync(fake, '#!/bin/sh\necho "[ERROR] org.opentest4j.AssertionFailedError: expected 3"\nexit 1\n', { mode: 0o755 });
  process.env.ORCA_MVN = fake;
  const runner = probeRunner(root, java) as { run_command: [string, string[]]; failure_pattern: RegExp };
  const run = spawnSync(runner.run_command[0], runner.run_command[1], { encoding: 'utf8' });
  expect(run.status).toBe(1);
  expect(runner.failure_pattern.test(run.stdout)).toBe(true);
});

it('[issue-142] says why it cannot probe when another module declares the same test class', () => {
  const root = reactor();
  const app = join(root, 'app/src/test/java/demo/CalcTest.java');
  writeFileSync(app, 'package demo;\nclass CalcTest {}');
  writeFileSync(join(root, 'lib/src/test/java/demo/CalcTest.java'), 'package demo;\nclass CalcTest {}');
  const runner = probeRunner(root, app);
  expect(runner).toEqual({ skip: expect.stringMatching(/reactor.*probe.*same test class demo\.CalcTest/i) });
});
