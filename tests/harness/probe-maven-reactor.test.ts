import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeRunner } from '../../src/harness/probe-runner.js';

const roots: string[] = [];
const previous = process.env.ORCA_MVN;
afterEach(() => { process.env.ORCA_MVN = previous; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('[issue-127] fails closed for a reactor Maven module, Kotlin or Java, instead of misattributing a mutation kill', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-probe-reactor-'));
  roots.push(root);
  mkdirSync(join(root, 'openspec'), { recursive: true });
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: junit-maven\n');
  mkdirSync(join(root, 'app'), { recursive: true });
  writeFileSync(join(root, 'pom.xml'), '<project><modules><module>app</module></modules></project>');
  writeFileSync(join(root, 'app/pom.xml'), '<project/>');
  process.env.ORCA_MVN = '/usr/bin/true';
  mkdirSync(join(root, 'app/src/test/kotlin/demo'), { recursive: true });
  const kotlin = join(root, 'app/src/test/kotlin/demo/Other.kt');
  writeFileSync(kotlin, 'package example\nclass CalcTest { fun check() { assertTrue(true) } }');
  const kotlinRunner = probeRunner(root, kotlin);
  expect('skip' in kotlinRunner).toBe(true);
  expect((kotlinRunner as { skip: string }).skip).toMatch(/reactor.*probe/i);
  mkdirSync(join(root, 'app/src/test/java/demo'), { recursive: true });
  const java = join(root, 'app/src/test/java/demo/CalcTest.java');
  writeFileSync(java, 'class CalcTest {}');
  expect(probeRunner(root, java)).toEqual({ skip: expect.stringMatching(/reactor.*probe/i) });
});
