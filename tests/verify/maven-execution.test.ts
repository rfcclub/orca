import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mavenEvidence, methodCallsAssertion, summarizeSurefire } from '../../src/verify/maven.js';

const hasMaven = (() => {
  try { execFileSync('mvn', ['--version'], { stdio: 'ignore' }); execFileSync('javac', ['-version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();
const roots: string[] = [];

const POM = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>calc</artifactId><version>1.0</version>
  <properties>
    <maven.compiler.release>17</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.3</version><scope>test</scope></dependency>
  </dependencies>
  <build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><version>3.5.2</version></plugin></plugins></build>
</project>
`;
const calc = (body: string) => `package demo;\npublic class Calc { public static int add(int a, int b) { ${body} } }\n`;
const TEST = 'src/test/java/demo/CalcTest.java';
const testClass = (body: string) => `package demo;
import org.junit.jupiter.api.*;
import static org.junit.jupiter.api.Assertions.*;
class CalcTest {
${body}
}
`;
const ADDS = `  @Test void CALC_001_adds() { assertEquals(5, Calc.add(2, 3)); }`;

function project(files: Record<string, string>, framework: string | null = 'junit-maven', acceptMethodPass = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-maven-'));
  roots.push(root);
  const all = { 'pom.xml': POM, '.gitignore': 'target/\n', 'src/main/java/demo/Calc.java': calc('return a + b;'), ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (framework) {
    mkdirSync(join(root, 'openspec'), { recursive: true });
    writeFileSync(join(root, 'openspec/config.yaml'),
      `schema: spec-driven\ntdd:\n  framework: ${framework}\n${acceptMethodPass ? '  accept_method_pass: true\n' : ''}`);
  }
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture']);
  return root;
}
const git = (root: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' });

const execution = () => import('../../src/verify/execution.js');
const run = async (root: string, selection: { id: string; test: string; assertion?: string; property?: unknown }[]) =>
  (await execution()).executeTests(root, selection as never);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('JAVA-001 assertion scan', () => {
  it('sees an assertion call in the selected method body only', () => {
    const source = testClass(`  @Test void a() { helper(); }
  @Test void b() { // assertEquals(1, 2)
    String s = "assertTrue(x)"; }
  @Test void c() throws Exception { if (true) { assertThat(1).isEqualTo(1); } }
  private void helper() { assertEquals(1, 1); }`);
    expect(methodCallsAssertion(source, 'a')).toBe(false);
    expect(methodCallsAssertion(source, 'b')).toBe(false);
    expect(methodCallsAssertion(source, 'c')).toBe(true);
    expect(methodCallsAssertion(source, 'missing')).toBe(false);
  });

  it('refuses an overloaded or repeated method name', () => {
    expect(methodCallsAssertion(testClass(`  @Test void a() { fail(); }\n  void a(int x) { fail(); }`), 'a')).toBe(false);
  });
});

describe('JAVA-002 report reading', () => {
  const nonce = `orca${'a'.repeat(32)}`;
  const xml = (cases: string, totals: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="demo.CalcTest(${nonce})" ${totals}>\n<properties><property name="a" value="b"/></properties>\n${cases}\n</testsuite>\n`;
  const report = (cases: string, totals: string) => summarizeSurefire({ [`TEST-demo.CalcTest-${nonce}.xml`]: xml(cases, totals) }, nonce);
  const root = () => project({ [TEST]: testClass(ADDS) }, null);

  it('refuses a testcase from another invocation', () => {
    const r = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(orcaother)"/>`, 'tests="1" failures="0" errors="0" skipped="0"'), 0);
    expect(r.outcome).toBe('inconclusive');
    expect(r.reasons.join()).toMatch(/report suffix/);
  });

  it('reads the Surefire 3.5.3+ form, with the suffix on the suite name only, and still refuses an untagged suite', () => {
    const untagged = `<testcase name="CALC_001_adds" classname="demo.CalcTest"/>`;
    const r = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }], report(untagged, 'tests="1" failures="0" errors="0" skipped="0"'), 0);
    expect(r.outcome, r.reasons.join()).toBe('green');
    const foreign = summarizeSurefire({ [`TEST-demo.CalcTest-${nonce}.xml`]: xml(untagged, 'tests="1" failures="0" errors="0" skipped="0"').replace(`(${nonce})`, '(orcaother)') }, nonce);
    const refused = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }], foreign, 0);
    expect(refused.reasons.join()).toMatch(/report suffix/);
  });

  it('refuses inconsistent totals and unknown elements', () => {
    const r1 = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"/>`, 'tests="2" failures="0" errors="0" skipped="0"'), 0);
    expect(r1.reasons.join()).toMatch(/totals are inconsistent/);
    const r2 = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><script/></testcase>`, 'tests="1"'), 0);
    expect(r2.reasons.join()).toMatch(/unknown Surefire element/);
  });

  it('keeps a JUnit error out of RED and a flaky rerun out of GREEN', () => {
    const error = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><error type="java.lang.IllegalStateException" message="boom"><![CDATA[trace <testcase>]]></error></testcase>`,
        'tests="1" failures="0" errors="1" skipped="0"'), 1);
    expect(error.outcome).toBe('inconclusive');
    const flaky = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><flakyFailure type="x"/></testcase>`,
        'tests="1" failures="0" errors="0" skipped="0"'), 0);
    expect(flaky.reasons.join()).toMatch(/flaky/);
  });

  it('reads a CDATA failure as assertion RED', () => {
    const r = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><failure type="org.opentest4j.AssertionFailedError" message="expected: &lt;5&gt;"><![CDATA[org.opentest4j.AssertionFailedError: expected: <5>]]></failure><system-out><![CDATA[log]]></system-out></testcase>`,
        'tests="1" failures="1" errors="0" skipped="0"'), 1);
    expect(r.outcome, r.reasons.join()).toBe('red');
    expect(r.assertions[0].failures[0]).toBe('AssertionError: org.opentest4j.AssertionFailedError');
  });
  it('keeps report metadata and captured output out of the saved report', () => {
    const secret = 'synthetic-private-value-7f3a';
    const raw = xml(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><system-out><![CDATA[token=${secret}]]></system-out></testcase>`,
      'tests="1" failures="0" errors="0" skipped="0"').replace('<property name="a" value="b"/>', `<property name="db.password" value="${secret}"/>`);
    expect(raw).toContain(secret);
    const saved = summarizeSurefire({ [`TEST-demo.CalcTest-${nonce}.xml`]: raw }, nonce);
    expect(saved).not.toContain(secret);
    const r = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }], saved, 0);
    expect(r.outcome, r.reasons.join()).toBe('green');
  });

  it('saves the failure type without its message, bounded', () => {
    const marker = 'synthetic-private-value-c41e';
    const kept = report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><failure type="org.opentest4j.AssertionFailedError" message="expected ${marker}"/></testcase>`,
      'tests="1" failures="1" errors="0" skipped="0"');
    expect(kept).not.toContain(marker);
    const saved = report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"><failure type="org.${'x'.repeat(10000)}"/></testcase>`,
      'tests="1" failures="1" errors="0" skipped="0"');
    expect(saved.length).toBeLessThan(3000);
    expect(mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }], saved, 1).assertions[0].failures[0]).toMatch(/\[truncated\]$/);
  });

  it('labels a pass as method-pass evidence, not a seen assertion', () => {
    const r = mavenEvidence(root(), [{ id: 'CALC-001', test: TEST }],
      report(`<testcase name="CALC_001_adds" classname="demo.CalcTest(${nonce})"/>`, 'tests="1" failures="0" errors="0" skipped="0"'), 0);
    expect(r.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'CALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
  });
});

describe.skipIf(!hasMaven)('junit-maven runner', () => {
  it('[JAVA-003] runs a passing JUnit 5 test to GREEN and binds Maven, the test bytes and the source', async () => {
    const root = project({ [TEST]: testClass(`${ADDS}\n  @Test void other() { assertTrue(true); }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(receipt.runner.framework).toBe('junit-maven');
    expect(receipt.runner.version).toMatch(/Apache Maven/);
    expect(receipt.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'CALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
    expect(receipt.command.args).toContain('-Dtest=demo.CalcTest,demo.CalcTest$*');
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
    expect(readdirSync(join(root, 'target/surefire-reports')).filter(f => f.includes('orca'))).toEqual([]);
  }, 180000);

  it('[JAVA-004] records an assertion failure as RED and a thrown exception or a compile failure as inconclusive', async () => {
    const root = project({ 'src/main/java/demo/Calc.java': calc('return a - b;'),
      [TEST]: testClass(`${ADDS}\n  @Test void CALC_002_boom() { throw new IllegalStateException("setup"); }`) });
    const red = await run(root, [{ id: 'CALC-001', test: TEST }]);
    // A JUnit error elsewhere in the run is not an assertion failure, so the run is not RED.
    expect(red.outcome).toBe('inconclusive');
    const only = project({ 'src/main/java/demo/Calc.java': calc('return a - b;'), [TEST]: testClass(ADDS) });
    const receipt = await run(only, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures[0]).toMatch(/^AssertionError: org\.opentest4j\.AssertionFailedError/);
    expect((await execution()).validateExecutionReceipt(only, receipt)).toBe(true);
    const broken = project({ [TEST]: testClass(`  @Test void CALC_001_adds() { assertEquals(5, Calc.missing(2, 3)); }`) });
    const compile = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(compile.outcome).toBe('inconclusive');
    expect(compile.reasons.join()).toMatch(/no Surefire report/);
  }, 300000);

  it('[JAVA-005] keeps a passing test without a visible assertion, a skipped test and a missing id inconclusive', async () => {
    const root = project({ [TEST]: testClass(`  @Test void CALC_001_adds() { Calc.add(2, 3); }
  @Disabled @Test void CALC_002_skipped() { assertEquals(1, 1); }
  @Nested class Inner { @Test void deep() { assertEquals(5, Calc.add(2, 3)); } }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST },
      { id: 'CALC-003', test: TEST }, { id: 'nested', test: TEST, assertion: 'Inner > deep' }]);
    expect(receipt.outcome).toBe('inconclusive');
    const reasons = receipt.reasons.join('\n');
    expect(reasons).toMatch(/CALC-001 passed but its test method calls no assertion/);
    expect(reasons).toMatch(/Expected exactly one executed assertion for CALC-003; found 0/);
    expect(receipt.assertions.find(a => a.id === 'CALC-002')?.status).toBe('skipped');
    expect(receipt.assertions.find(a => a.id === 'nested')).toMatchObject({ name: 'Inner > deep', status: 'passed' });
  }, 180000);

  it('[JAVA-006] refuses a test outside src/test/java and a property selection', async () => {
    const root = project({ [TEST]: testClass(ADDS), 'tests/Other.java': 'class Other {}\n' });
    await expect(run(root, [{ id: 'x', test: 'tests/Other.java' }])).rejects.toThrow(/under src\/test\/java/);
    await expect(run(root, [{ id: 'CALC-001', test: TEST, property: { generators: [], corpus: 'c' } }]))
      .rejects.toThrow(/property receipts are not supported/);
  });

  it('[JAVA-007] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ 'src/main/java/demo/Calc.java': calc('return a - b;'),
      [TEST]: testClass(`  @Test void other() { assertTrue(true); }`) });
    writeFileSync(join(root, 'src/main/java/demo/Calc.java'), calc('return a + b;'));
    writeFileSync(join(root, TEST), testClass(ADDS));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.passed).toBe(true);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('maven-local-repository');
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
  }, 300000);

  it('[JAVA-009] keeps a pass whose assertion never ran from GREEN unless the project opts into method-pass', async () => {
    const secret = 'synthetic-private-value-91c2';
    const files = {
      'pom.xml': POM.replace('<version>3.5.2</version></plugin>',
        `<version>3.5.2</version><configuration><systemPropertyVariables><orca.private>${secret}</orca.private></systemPropertyVariables></configuration></plugin>`),
      // The assertion is in the body, so the scan sees it, but the branch never runs.
      [TEST]: testClass(`  @Test void CALC_001_adds() { if (Calc.add(2, 3) == 99) { assertEquals(1, 2); } }`),
    };
    const strict = project(files, 'junit-maven', false);
    const refused = await run(strict, [{ id: 'CALC-001', test: TEST }]);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/CALC-001: the runner saw the test method pass but not that a check ran in it \(method-pass\); set tdd.accept_method_pass: true/);
    expect(JSON.stringify(refused)).not.toContain(secret);
    expect((await execution()).validateExecutionReceipt(strict, refused)).toBe(false);

    const root = project(files);
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(receipt.assertions[0].evidence).toBe('method-pass');
    expect(JSON.stringify(receipt)).not.toContain(secret);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
    // A receipt made under the opt-in stops validating once the project drops it.
    writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: junit-maven\n');
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(false);
  }, 300000);

  it('[JAVA-010] saves neither an assertion message nor console output in the receipt', async () => {
    const marker = 'synthetic-private-value-5d8b';
    const root = project({ 'src/main/java/demo/Calc.java': calc('return a - b;'),
      [TEST]: testClass(`  @Test void CALC_001_adds() { System.out.println("out ${marker}"); System.err.println("err ${marker}");
    assertEquals(5, Calc.add(2, 3), "message ${marker}"); }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures).toEqual(['AssertionError: org.opentest4j.AssertionFailedError']);
    expect(JSON.stringify(receipt)).not.toContain(marker);
    expect(receipt.command.stdout).toBe('');
    // The console is still there for this process to show.
    expect(`${receipt.diagnostics?.stdout}${receipt.diagnostics?.stderr}`).toContain(marker);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
  }, 180000);

  it('[JAVA-008] orca verify writes a Maven receipt that checkChangeEvidence accepts', async () => {
    const { checkChangeEvidence } = await import('../../src/verify/change.js');
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const root = project({
      [TEST]: testClass(`  @Test void add_adds() { assertEquals(5, Calc.add(2, 3)); }`),
      'openspec/changes/calc-change/spec.md': `# Calc Specification
## Requirements
### Requirement: Add
Adding MUST be correct.
#### Scenario: Adds
- **WHEN** two numbers are added
- **THEN** the sum is returned
`,
      'openspec/changes/calc-change/.traceability.yaml': `scenarios:\n  - scenario: add-adds\n    test: ${TEST}\n`,
    });
    const change = join(root, 'openspec/changes/calc-change');
    const verified = spawnSync(process.execPath, [cli, 'verify', 'calc-change'], { cwd: root, encoding: 'utf8' });
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
    expect(receipt.execution.runner.framework).toBe('junit-maven');
    const checked = checkChangeEvidence(root, change, 'calc-change');
    expect(checked, JSON.stringify(checked.reasons)).toEqual({ valid: true, reasons: [] });
  }, 300000);
});
