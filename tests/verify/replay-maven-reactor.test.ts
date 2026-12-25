import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { replayTests } from '../../src/verify/replay.js';

const roots: string[] = [];
const oldMvn = process.env.ORCA_MVN;
const test = 'app/src/test/java/demo/CalcTest.java';
const helper = 'app/src/test/java/demo/Helper.java';
function fixture(baseHasModule = true) {
  const root = mkdtempSync(join(tmpdir(), 'orca-replay-reactor-'));
  roots.push(root);
  const file = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  file('pom.xml', `<project>${baseHasModule ? '<modules><module>app</module><module>other</module></modules>' : ''}</project>`);
  if (baseHasModule) { file('app/pom.xml', '<project/>'); file('other/pom.xml', '<project/>'); }
  file('.gitignore', 'target/\n');
  file('openspec/config.yaml', 'tdd:\n  framework: junit-maven\n  accept_method_pass: true\n');
  file('launcher', `#!/bin/sh
if [ "$1" = "--version" ]; then echo fixture; exit 0; fi
for arg in "$@"; do case "$arg" in -Dsurefire.reportNameSuffix=*) nonce="\${arg#*=}";; esac; done
[ -f app/src/test/java/demo/Helper.java ] || exit 2
mkdir -p app/target/surefire-reports
if [ -f current ]; then failure=''; failures=0; code=0; else failure='<failure type="java.lang.AssertionError"/>'; failures=1; code=1; fi
printf '<testsuite tests="1" failures="%s" errors="0" skipped="0"><testcase name="CALC_001" classname="demo.CalcTest(%s)">%s</testcase></testsuite>' "$failures" "$nonce" "$failure" > app/target/surefire-reports/TEST-demo.CalcTest-$nonce.xml
exit "$code"
`);
  chmodSync(join(root, 'launcher'), 0o755);
  process.env.ORCA_MVN = join(root, 'launcher');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base'], { cwd: root });
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (!baseHasModule) { file('pom.xml', '<project><modules><module>app</module></modules></project>'); file('app/pom.xml', '<project/>'); }
  file(test, 'class CalcTest { void CALC_001() { assertTrue(true); } }');
  file(helper, 'class Helper {}');
  file('current', 'yes');
  return { root, base, file };
}
afterEach(() => { process.env.ORCA_MVN = oldMvn; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const selection = [{ id: 'CALC-001', test }];

it('overlays only explicit helpers in the selected reactor module test tree', () => {
  const { root, base, file } = fixture();
  const receipt = replayTests(root, base, selection, [helper]);
  expect(receipt.passed, JSON.stringify({ reasons: receipt.reasons, head: receipt.head.reasons, base: receipt.base.reasons })).toBe(true);
  expect(receipt.head.outcome).toBe('green');
  expect(receipt.base.outcome).toBe('red');
  expect(receipt.setup.harness[helper]).toMatch(/^[a-f0-9]{64}$/);
  for (const path of ['app/src/main/java/Production.java', 'app/pom.xml', 'other/src/test/java/Helper.java', 'unlisted/src/test/java/Helper.java']) {
    if (!path.endsWith('pom.xml')) file(path, 'class Helper {}');
    expect(() => replayTests(root, base, selection, [path])).toThrow(/test-only/i);
  }
  symlinkSync(join(root, helper), join(root, 'app/src/test/java/demo/Link.java'));
  expect(() => replayTests(root, base, selection, ['app/src/test/java/demo/Link.java'])).toThrow(/symlink/i);
}, 30000);

it('reports an absent base module as inconclusive without copying head execution evidence', () => {
  const { root, base } = fixture(false);
  const receipt = replayTests(root, base, selection, [helper]);
  expect(receipt.passed).toBe(false);
  expect(receipt.head.outcome).toBe('green');
  expect(receipt.base.outcome).toBe('inconclusive');
  expect(receipt.reasons.join()).toMatch(/module/i);
  expect(receipt.base.assertions).toEqual([]);
  expect(receipt.base.report).toBe('');
  expect(receipt.base.command.exit_code).toBeNull();
  expect(receipt.base.source.head).toBe(base);
}, 30000);

it('does not establish replay when the current test is missing', () => {
  const { root, base } = fixture();
  rmSync(join(root, test));
  expect(() => replayTests(root, base, selection, [helper])).toThrow();
}, 30000);
