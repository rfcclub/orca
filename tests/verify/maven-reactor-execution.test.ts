import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { executeMavenTests, mavenEvidence } from '../../src/verify/maven.js';

const roots: string[] = [];
const oldMvn = process.env.ORCA_MVN;
const test = (module: string) => `${module}/src/test/java/demo/CalcTest.java`;
function fixture(wrong = false): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-reactor-execution-'));
  roots.push(root);
  const file = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  file('pom.xml', '<project><modules><module>app</module><module>other</module></modules></project>');
  for (const module of ['app', 'other']) {
    file(`${module}/pom.xml`, '<project/>');
    file(test(module), 'class CalcTest { void CALC_001() { assertTrue(true); } }');
  }
  file('.gitignore', 'target/\n');
  file('launcher', `#!/bin/sh
if [ "$1" = "--version" ]; then echo fixture; exit 0; fi
for arg in "$@"; do case "$arg" in -Dsurefire.reportNameSuffix=*) nonce="\${arg#*=}";; esac; done
mkdir -p ${wrong ? 'other' : 'app'}/target/surefire-reports
printf '<testsuite tests="1" failures="0" errors="0" skipped="0"><testcase name="CALC_001" classname="demo.CalcTest(%s)"/></testsuite>' "$nonce" > ${wrong ? 'other' : 'app'}/target/surefire-reports/TEST-demo.CalcTest-$nonce.xml
`);
  chmodSync(join(root, 'launcher'), 0o755);
  process.env.ORCA_MVN = join(root, 'launcher');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
  return root;
}
afterEach(() => { process.env.ORCA_MVN = oldMvn; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('issue 127 reactor execution isolation', () => {
  it('binds the owning module to execution and evidence, refusing another module receipt', () => {
    const root = fixture();
    const selection = [{ id: 'CALC-001', test: test('app') }];
    const receipt = executeMavenTests(root, selection);
    expect(receipt.outcome, receipt.reasons.join()).toBe('green');
    expect(receipt.command.args).toContain('-pl');
    expect(receipt.command.args).toContain('app');
    expect(receipt.command.args).toContain('-am');
    expect(receipt.command.args).toContain('-Dsurefire.failIfNoSpecifiedTests=false');
    expect(JSON.parse(receipt.report).module).toBe('app');
    expect(mavenEvidence(root, [{ id: 'CALC-001', test: test('other') }], receipt.report, 0).outcome).toBe('inconclusive');
    expect(() => executeMavenTests(root, [...selection, { id: 'OTHER', test: test('other') }])).toThrow(/module/i);
  }, 60000);
  it('does not accept a fresh same-class report written only by a different module', () => {
    const receipt = executeMavenTests(fixture(true), [{ id: 'CALC-001', test: test('app') }]);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.reasons.join()).toMatch(/no Surefire report/);
  });
  it('executes a Kotlin class using its declared name', () => {
    const root = fixture();
    const path = 'app/src/test/kotlin/demo/Different.kt';
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), 'package demo\nclass CalcTest { fun CALC_001() { assertTrue(true) } }');
    execFileSync('git', ['add', path], { cwd: root });
    const receipt = executeMavenTests(root, [{ id: 'CALC-001', test: path }]);
    expect(receipt.outcome, receipt.reasons.join()).toBe('green');
    expect(receipt.command.args.join(' ')).toContain('demo.CalcTest');
  });
  it('rejects reports redirected outside the owning module', () => {
    const root = fixture();
    mkdirSync(join(root, 'app/target'), { recursive: true });
    mkdirSync(join(root, 'other/target/surefire-reports'), { recursive: true });
    symlinkSync(join(root, 'other/target/surefire-reports'), join(root, 'app/target/surefire-reports'));
    const receipt = executeMavenTests(root, [{ id: 'CALC-001', test: test('app') }]);
    expect(receipt.outcome).toBe('inconclusive');
  });
});
