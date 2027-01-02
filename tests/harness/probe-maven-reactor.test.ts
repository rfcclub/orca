import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { probeRunner, type ProbeRunner } from '../../src/harness/probe-runner.js';
import { probePlanTasks, type CheckTestPinsBehaviorFn, type ValidateWithProbeFn } from '../../src/harness/gate-code.js';
import { writePlanJson } from '../../src/harness/plan-json.js';

const roots: string[] = [];
const previous = { mvn: process.env.ORCA_MVN, java: process.env.JAVA_HOME };
afterEach(() => {
  process.env.ORCA_MVN = previous.mvn; process.env.JAVA_HOME = previous.java;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CALC = 'app/src/test/java/demo/CalcTest.java';
function file(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
function reactor(launcher: string) {
  const root = mkdtempSync(join(tmpdir(), 'orca-probe-reactor-'));
  roots.push(root);
  file(root, 'openspec/config.yaml', 'schema: spec-driven\ntdd:\n  framework: junit-maven\n');
  file(root, 'pom.xml', '<project><modules><module>app</module><module>lib</module></modules></project>');
  file(root, 'app/pom.xml', '<project/>');
  file(root, 'lib/pom.xml', '<project/>');
  file(root, CALC, 'package demo;\nclass CalcTest {}');
  file(root, 'launcher', launcher);
  chmodSync(join(root, 'launcher'), 0o755);
  process.env.ORCA_MVN = join(root, 'launcher');
  return root;
}
function runnerOf(root: string): Extract<ProbeRunner, { run_command: unknown }> {
  const runner = probeRunner(root, join(root, CALC));
  if ('skip' in runner) throw new Error(runner.skip);
  return runner;
}
/** Runs the probe command the way Seal does: a kill is exit 1 plus the failure pattern in the output. */
function killed(runner: ReturnType<typeof runnerOf>): boolean {
  const run = spawnSync(runner.run_command[0], runner.run_command[1], { encoding: 'utf8' });
  return run.status === 1 && !!runner.failure_pattern!.test(run.stdout + run.stderr);
}
/** The suite totals Surefire writes for one case with this body. */
const totalsFor = (body: string) =>
  `tests="1" failures="${body.includes('<failure') ? 1 : 0}" errors="${body.includes('<error') ? 1 : 0}" skipped="0"`;
// A launcher that prints an assertion failure to the console and writes one Surefire report in <dir>.
// Like Surefire with -Dsurefire.reportNameSuffix, it puts the suffix in the file name and the classname.
const launcher = (dir: string, cls: string, failure: string, status = 1, suite = totalsFor(failure)) => `#!/bin/sh
for arg in "$@"; do case "$arg" in -Dsurefire.reportNameSuffix=*) nonce="\${arg#*=}";; esac; done
echo "[ERROR] org.opentest4j.AssertionFailedError: expected 3"
mkdir -p ${dir}/target/surefire-reports
cat > ${dir}/target/surefire-reports/TEST-${cls}-$nonce.xml <<'XML'
<testsuite ${suite}><testcase name="CALC_001" classname="${cls}(NONCE)">${failure}</testcase></testsuite>
XML
sed -i.bak "s/NONCE/$nonce/" ${dir}/target/surefire-reports/TEST-${cls}-$nonce.xml && rm ${dir}/target/surefire-reports/TEST-${cls}-$nonce.xml.bak
exit ${status}
`;
const assertionFailure = '<failure type="org.opentest4j.AssertionFailedError" message="x"/>';

describe('issue 142 reactor mutation probe', () => {
  it('uses the verification module selection, including nested classes', () => {
    const args = runnerOf(reactor('#!/bin/sh\nexit 0\n')).run_command[1];
    expect(args).toEqual(expect.arrayContaining(['-pl', 'app', '-am', 'test', '-Dtest=demo.CalcTest,demo.CalcTest$*', '-Dsurefire.failIfNoSpecifiedTests=false']));
  });

  it('counts a kill only from the owning module report with an assertion failure', () => {
    expect(killed(runnerOf(reactor(launcher('app', 'demo.CalcTest', assertionFailure))))).toBe(true);
    expect(killed(runnerOf(reactor(launcher('app', 'demo.CalcTest$Inner', assertionFailure))))).toBe(true);
  });

  it('does not count console text, another module report, another class, an error or a clean exit', () => {
    expect(killed(runnerOf(reactor(launcher('lib', 'demo.CalcTest', assertionFailure))))).toBe(false);
    expect(killed(runnerOf(reactor(launcher('app', 'demo.OtherTest', assertionFailure))))).toBe(false);
    expect(killed(runnerOf(reactor(launcher('app', 'demo.CalcTest', '<error type="java.lang.NullPointerException"/>'))))).toBe(false);
    expect(killed(runnerOf(reactor(launcher('app', 'demo.CalcTest', assertionFailure, 0))))).toBe(false);
    expect(killed(runnerOf(reactor('#!/bin/sh\necho "[ERROR] org.opentest4j.AssertionFailedError: expected 3"\nexit 1\n')))).toBe(false);
  });

  it('[#152] reads the report with the verifier\'s reader, so text a test wrote into its report is not a failure element', () => {
    const printed = '<error type="java.lang.IllegalStateException"/><system-out><![CDATA[<failure type="org.opentest4j.AssertionFailedError" message="x"/>]]></system-out>';
    expect(killed(runnerOf(reactor(launcher('app', 'demo.CalcTest', printed))))).toBe(false);
  });

  it('[#152] reports invalid evidence apart from a kill or a survivor', () => {
    const invalidRun = (script: string) => {
      const runner = runnerOf(reactor(script));
      const run = spawnSync(runner.run_command[0], runner.run_command[1], { encoding: 'utf8' });
      const reasons = runner.invalid!();
      runner.cleanup!();
      return { status: run.status, killed: run.status === 1 && runner.failure_pattern!.test(run.stdout), reasons };
    };
    const cases: [string, RegExp][] = [
      ['#!/bin/sh\nexit 0\n', /no Surefire report was written for this run/],
      [launcher('app', 'demo.CalcTest', assertionFailure, 1, 'tests="2" failures="1" errors="0" skipped="0"'), /totals do not match/],
      [launcher('app', 'demo.CalcTest', '<failure type="org.opentest4j.AssertionFailedError"><bogus/></failure>'), /invalid Surefire report: unknown Surefire element <bogus>/],
      [launcher('app', 'demo.CalcTest', assertionFailure, 0), /Maven passed but its Surefire report holds a failed test/],
      [launcher('app', 'demo.OtherTest', '', 0), /no test case of demo\.CalcTest ran/],
      // A selected class whose only case was skipped ran no test.
      [launcher('app', 'demo.CalcTest', '<skipped/>', 0, 'tests="1" failures="0" errors="0" skipped="1"'), /no test case of demo\.CalcTest ran \(skipped cases do not count\)/],
      // A report that cannot be read (here a folder with a report's name) is invalid, not a crash of the wrapper.
      [`#!/bin/sh\nfor arg in "$@"; do case "$arg" in -Dsurefire.reportNameSuffix=*) nonce="\${arg#*=}";; esac; done\nmkdir -p app/target/surefire-reports/TEST-demo.CalcTest-$nonce.xml\nexit 0\n`, /a Surefire report of this run could not be read: EISDIR/],
    ];
    for (const [script, reason] of cases) {
      const result = invalidRun(script);
      // Seal counts a survivor only on exit 0 and a kill only on exit 1 with the marker: this is neither.
      expect(result.status).toBe(3);
      expect(result.killed).toBe(false);
      expect(result.reasons).toEqual([expect.stringMatching(reason)]);
    }
    // A passing run of the selected class with a valid report is a survivor run, with nothing invalid,
    // also when its only cases sit in a @Nested class (Surefire writes Outer$Inner).
    const passing = invalidRun(launcher('app', 'demo.CalcTest', '', 0));
    expect(passing).toEqual({ status: 0, killed: false, reasons: [] });
    const nested = invalidRun(launcher('app', 'demo.CalcTest$Inner', '', 0));
    expect(nested).toEqual({ status: 0, killed: false, reasons: [] });
  });

  it('[#152] probePlanTasks names invalid Maven evidence in an advisory note, with no trust change', async () => {
    const root = reactor('#!/bin/sh\nexit 0\n');
    const changeDir = join(root, 'openspec', 'changes', 'c');
    mkdirSync(changeDir, { recursive: true });
    writePlanJson(changeDir, { schema_version: '1.0', change_id: 'c', traces_to: { target: 'intent.md', status: 'RESOLVED' }, escalation: { max_improvement_iterations: 6 },
      tasks: [{ id: 'T1', status: 'complete', behavior: 'b', acceptance: 'a', files: [], test: CALC, consumes: [], produces: [] }] });
    // Stands in for Seal: runs the probe command twice (a baseline and one mutation), each with the same invalid evidence.
    const runOnce = async (_spec: unknown, _log: unknown, _diff: unknown, opts: Array<{ run_command: [string, string[]] }>) => {
      for (const opt of opts) for (let i = 0; i < 2; i++) spawnSync(opt.run_command[0], opt.run_command[1]);
      return { issues: [], coverage: [] };
    };
    const never = async () => ({ skipped: true, reason: 'inconclusive' });
    const { result } = await probePlanTasks({ advisory_notes: [] as string[], trust_score: 100 }, changeDir, { content: '# s', testLog: '', diffOutput: '' },
      { validateWithProbe: runOnce as unknown as ValidateWithProbeFn, checkTestPinsBehavior: never as unknown as CheckTestPinsBehaviorFn }, root);
    expect(result.advisory_notes).toEqual([expect.stringMatching(/^mutation-probe: T1 — 2 probe run\(s\) had invalid Maven evidence and counted as neither kill nor survivor: no Surefire report was written for this run$/)]);
    expect(result.trust_score).toBe(100);
  });

  it('does not let a test print the kill marker', () => {
    expect(killed(runnerOf(reactor('#!/bin/sh\necho ORCA_MAVEN_PROBE_KILL\nexit 1\n')))).toBe(false);
  });

  it('reports a probe as not probed when another module declares the same test class', async () => {
    const root = reactor('#!/bin/sh\nexit 0\n');
    file(root, 'lib/src/test/java/demo/CalcTest.java', 'package demo;\nclass CalcTest {}');
    expect(probeRunner(root, join(root, CALC))).toEqual({ skip: expect.stringMatching(/reactor.*probe.*same test class demo\.CalcTest/i) });
    const changeDir = join(root, 'openspec', 'changes', 'c');
    mkdirSync(changeDir, { recursive: true });
    writePlanJson(changeDir, { schema_version: '1.0', change_id: 'c', traces_to: { target: 'intent.md', status: 'RESOLVED' }, escalation: { max_improvement_iterations: 6 },
      tasks: [{ id: 'T1', status: 'complete', behavior: 'b', acceptance: 'a', files: [], test: CALC, consumes: [], produces: [] }] });
    const never = async () => { throw new Error('must not probe'); };
    const { result } = await probePlanTasks({ advisory_notes: [] as string[], trust_score: 100 }, changeDir, { content: '# s', testLog: '', diffOutput: '' },
      { validateWithProbe: never as unknown as ValidateWithProbeFn, checkTestPinsBehavior: never as unknown as CheckTestPinsBehaviorFn }, root);
    expect(result.advisory_notes?.join('\n')).toMatch(/T1 .*not probed.*same test class/);
  });
});

const JAVA_HOME = process.env.JAVA_HOME ?? '/opt/homebrew/Cellar/openjdk/26.0.1/libexec/openjdk.jdk/Contents/Home';
const toolchain = spawnSync('mvn', ['--version'], { encoding: 'utf8', env: { ...process.env, JAVA_HOME } }).status === 0;
const jdk = spawnSync(join(JAVA_HOME, 'bin/javac'), ['-version']).status === 0;
if (process.env.ORCA_REQUIRE_MAVEN === '1' && !(toolchain && jdk)) {
  it('needs mvn and javac when ORCA_REQUIRE_MAVEN=1', () => { throw new Error('mvn and javac are required'); });
}

describe.runIf(toolchain && jdk)('issue 142 reactor mutation probe with real Maven', () => {
  const pom = (body: string) => `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>${body}</project>`;
  const real = () => {
    const root = reactor('#!/bin/sh\nexit 0\n');
    process.env.JAVA_HOME = JAVA_HOME;
    file(root, 'launcher', '#!/bin/sh\nexec mvn "$@"\n');
    file(root, 'pom.xml', pom(`<groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging>
<modules><module>lib</module><module>app</module></modules>
<properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
<build><pluginManagement><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.14.0</version></plugin>
<plugin><artifactId>maven-surefire-plugin</artifactId><version>3.5.4</version></plugin></plugins></pluginManagement></build>`));
    file(root, 'lib/pom.xml', pom('<parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>lib</artifactId>'));
    file(root, 'lib/src/main/java/demo/Base.java', 'package demo;\npublic class Base { public static int one() { return 1; } }');
    file(root, 'app/pom.xml', pom(`<parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>app</artifactId>
<dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency>
<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.4</version><scope>test</scope></dependency></dependencies>`));
    file(root, CALC, `package demo;
import static org.junit.jupiter.api.Assertions.assertEquals;
import org.junit.jupiter.api.Test;
class CalcTest {
  @Test void sums() { assertEquals(3, Base.one() + 2); }
  @Test void unchecked() { int unused = 7; }
}
`);
    return root;
  };
  const probe = (root: string, from: string, to: string) => {
    const path = join(root, CALC);
    const source = readFileSync(path, 'utf8');
    writeFileSync(path, source.replace(from, to));
    try { return killed(runnerOf(root)); } finally { writeFileSync(path, source); }
  };

  it('kills a mutation the selected module test asserts on, and reports a surviving one', () => {
    const root = real();
    expect(killed(runnerOf(root))).toBe(false); // the unmutated test passes
    expect(probe(root, 'assertEquals(3,', 'assertEquals(4,')).toBe(true); // killed by the executed assertion
    expect(probe(root, 'int unused = 7', 'int unused = 8')).toBe(false); // survives
    expect(probe(root, 'int unused = 7;', 'int unused = ;')).toBe(false); // compile error is not a kill
  }, 300000);

  // #153: the complete probe path, Seal's own mutation run included, for Kotlin module tests.
  const kotlinApp = (sourceDir: string) => pom(`<parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>app</artifactId>
<dependencies><dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency>
<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.4</version><scope>test</scope></dependency>
<dependency><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-stdlib</artifactId><version>2.1.10</version></dependency></dependencies>
<build><plugins><plugin><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId><version>2.1.10</version>
<executions><execution><id>test-compile</id><phase>test-compile</phase><goals><goal>test-compile</goal></goals>
<configuration><jvmTarget>17</jvmTarget><sourceDirs><sourceDir>${sourceDir}</sourceDir></sourceDirs></configuration></execution></executions></plugin></plugins></build>`);
  // Seal's numeric operator bumps the first integer of 2 or more: in `asserted` an assertion reads it, in `unasserted` nothing does.
  const kotlinTest = (pkg: string, cls: string, body: string) => `package ${pkg}
import demo.Base
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
class ${cls} {
  @Test fun sums() { ${body} }
}
`;
  const asserted = 'assertEquals(3, Base.one() + 2)';
  const unasserted = 'val unused = 7; assertEquals(1, Base.one())';
  const javaTest = (_pkg: string, _cls: string, body: string) => `package demo;
import static org.junit.jupiter.api.Assertions.assertEquals;
import org.junit.jupiter.api.Test;
class CalcTest {
  @Test void sums() { ${body.replace('val unused = 7;', 'int unused = 7;')}; }
}
`;
  const layouts = [
    { name: 'a Java test', path: CALC, pkg: 'demo', cls: 'CalcTest', dir: null as string | null },
    // A Kotlin test whose package and class differ from its path.
    { name: 'src/test/kotlin, package and class differ from the path', path: 'app/src/test/kotlin/unrelated/Different.kt', pkg: 'demo.probe', cls: 'ProbeTest', dir: 'src/test/kotlin' },
    { name: 'a .kt test under src/test/java', path: 'app/src/test/java/demo/CalcTest.kt', pkg: 'demo', cls: 'CalcTest', dir: 'src/test/java' },
  ];
  const kotlinRoot = (layout: typeof layouts[number], body: string) => {
    const root = real();
    rmSync(join(root, CALC));
    if (layout.dir === null) {
      file(root, layout.path, javaTest(layout.pkg, layout.cls, body));
      return root;
    }
    file(root, 'app/pom.xml', kotlinApp(layout.dir));
    file(root, layout.path, kotlinTest(layout.pkg, layout.cls, body));
    return root;
  };
  const sealProbe = async (root: string, path: string) => {
    const runner = probeRunner(root, join(root, path));
    if ('skip' in runner) throw new Error(runner.skip);
    const { cleanup, invalid, ...run } = runner;
    const { checkTestPinsBehavior } = await import('seal-gate') as unknown as { checkTestPinsBehavior: CheckTestPinsBehaviorFn };
    try {
      const outcome = await checkTestPinsBehavior({ criterion: 'c', test_file: join(root, path), workdir: root, cap: 1, ...run } as never);
      return { outcome, invalid: invalid!() };
    } finally { cleanup!(); }
  };

  for (const layout of layouts) {
    it(`[#153] ${layout.name}: Seal's probe is killed by an asserted mutation and reports an unasserted one`, async () => {
      const pinned = await sealProbe(kotlinRoot(layout, asserted), layout.path);
      expect(pinned).toEqual({ outcome: { pinned: true, survivors: [] }, invalid: [] });
      const survived = await sealProbe(kotlinRoot(layout, unasserted), layout.path);
      expect(survived.outcome).toMatchObject({ pinned: false });
      expect(survived.invalid).toEqual([]);
    }, 600000);
  }

  it('[#153] gate-code adds nothing for a Kotlin module test that pins its behavior, and reports one that does not, through Seal', async () => {
    const layout = layouts[1];
    const gate = async (body: string) => {
      const root = kotlinRoot(layout, body);
      const changeDir = join(root, 'openspec', 'changes', 'c');
      mkdirSync(changeDir, { recursive: true });
      writePlanJson(changeDir, { schema_version: '1.0', change_id: 'c', traces_to: { target: 'intent.md', status: 'RESOLVED' }, escalation: { max_improvement_iterations: 6 },
        tasks: [{ id: 'T1', status: 'complete', behavior: 'b', acceptance: 'sums the values', files: [], test: layout.path, consumes: [], produces: [] }] });
      return (await probePlanTasks({ advisory_notes: [] as string[], trust_score: 100 }, changeDir, { content: '# s', testLog: '', diffOutput: '' }, {}, root)).result;
    };
    const pinned = await gate(asserted);
    expect(pinned.advisory_notes).toEqual([]);
    expect(pinned.trust_score).toBe(100);
    const unpinned = await gate(unasserted);
    expect(unpinned.advisory_notes?.join('\n')).toMatch(/T1 — test does NOT pin its behavior/);
    expect(unpinned.trust_score).toBeLessThan(100);
  }, 900000);
});
