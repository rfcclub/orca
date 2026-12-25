import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mavenEvidence, summarizeSurefire } from '../../src/verify/maven.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('[issue-127] does not count a non-assertion Surefire failure as RED', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-maven-failure-'));
  roots.push(root);
  mkdirSync(join(root, 'src/test/java/demo'), { recursive: true });
  writeFileSync(join(root, 'pom.xml'), '<project/>');
  writeFileSync(join(root, 'src/test/java/demo/CalcTest.java'), 'class CalcTest { void CALC_001() { assertTrue(true); } }');
  const nonce = 'orca' + 'a'.repeat(32);
  const xml = `<testsuite tests="1" failures="1" errors="0" skipped="0"><testcase classname="demo.CalcTest(${nonce})" name="CALC_001"><failure type="java.lang.IllegalStateException"/></testcase></testsuite>`;
  const report = summarizeSurefire({ 'report.xml': xml }, nonce, '.');
  expect(mavenEvidence(root, [{ id: 'CALC-001', test: 'src/test/java/demo/CalcTest.java' }], report, 1).outcome).toBe('inconclusive');
});
