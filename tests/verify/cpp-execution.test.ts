import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { combinedExitCode, cppEvidence, declaredTests, skipTextIn, summarizeGoogleTest } from '../../src/verify/cpp.js';

const CMAKE = `cmake_minimum_required(VERSION 3.20)
project(calc CXX)
set(CMAKE_CXX_STANDARD 17)
find_package(GTest REQUIRED)
enable_testing()
add_library(calc src/calc.cpp)
target_include_directories(calc PUBLIC include)
add_executable(calc_test tests/calc_test.cpp)
target_link_libraries(calc_test calc GTest::gtest_main)
include(GoogleTest)
gtest_discover_tests(calc_test)
`;

/** GoogleTest is found by CMake here, so the runner tests can build a real fixture. */
const hasGTest = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-gtest-probe-'));
  try {
    writeFileSync(join(dir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\nproject(p CXX)\nfind_package(GTest REQUIRED)\n');
    execFileSync('cmake', ['-S', dir, '-B', join(dir, 'b')], { stdio: 'ignore', timeout: 120000 });
    return true;
  } catch { return false; } finally { rmSync(dir, { recursive: true, force: true }); }
})();
const roots: string[] = [];

const TEST = 'tests/calc_test.cpp';
const calc = (body: string) => `#include "calc.h"\nint add(int a, int b) { return ${body}; }\n`;
const testFile = (body: string) => `#include <gtest/gtest.h>\n#include <iostream>\n#include <stdexcept>\n#include "calc.h"\n\n${body}\n`;
const ADDS = 'TEST(Calc, CALC_001_adds) {\n  EXPECT_EQ(add(2, 3), 5);\n}';

function project(files: Record<string, string>, framework: string | null = 'cmake-gtest', acceptMethodPass = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-cpp-'));
  roots.push(root);
  const all = { 'CMakeLists.txt': CMAKE, 'include/calc.h': 'int add(int a, int b);\n', 'src/calc.cpp': calc('a + b'), ...files };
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

describe('CPP-001 reading test files', () => {
  it('finds ctest\'s skip text only in the test\'s own lines or on stderr', () => {
    const out = [
      '[ RUN      ] Calc.A', '[  SKIPPED ] printed by the test', '[       OK ] Calc.A (0 ms)',
      '[ RUN      ] Calc.B', 'plain output', '[       OK ] Calc.B (0 ms)',
      '[ RUN      ] Calc.C', 'tests/calc_test.cpp:9: Skipped', '[  SKIPPED ] Calc.C (0 ms)',
      '[  PASSED  ] 2 tests.', '[  SKIPPED ] 1 test, listed below:',
    ].join('\n');
    expect(skipTextIn(out, '', 'Calc.A')).toBe(true);
    expect(skipTextIn(out, '', 'Calc.B')).toBe(false);
    expect(skipTextIn(out, '', 'Calc.C')).toBe(false);
    expect(skipTextIn(out, '', 'Calc.Missing')).toBe(false);
    expect(skipTextIn(out, 'warning [  SKIPPED ]', 'Calc.B')).toBe(true);
  });

  it('finds TEST and TEST_F bodies and the lines of their checks, ignoring comments, strings and mock setup', () => {
    const tests = declaredTests(testFile(`// TEST(Fake, Commented) { EXPECT_TRUE(true); }
TEST(Calc, A) { const char* s = "EXPECT_EQ(1, 2)"; (void)s; }
TEST_F(CalcFixture, B) {
  EXPECT_CALL(mock, f());
  ASSERT_EQ(add(1, 1),
            2) << "why "
               << 2;
}
TEST(Calc, C) { FAIL(); }`));
    expect([...tests.keys()]).toEqual(['Calc.A', 'CalcFixture.B', 'Calc.C']);
    expect(tests.get('Calc.A')![0].checkLines.size).toBe(0);
    expect([...tests.get('CalcFixture.B')![0].checkLines]).toEqual([10, 11, 12]);
    expect([...tests.get('Calc.C')![0].checkLines]).toEqual([14]);
  });

  it('combines the exit codes of several test binaries', () => {
    expect(combinedExitCode([0, 0])).toBe(0);
    expect(combinedExitCode([0, 1])).toBe(1);
    expect(combinedExitCode([1, 139, 0])).toBe(139);
    expect(combinedExitCode([0, null])).toBe(null);
    expect(combinedExitCode([])).toBe(null);
  });
});

describe('CPP-002 report reading', () => {
  const xml = (root: string, cases: string) => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="1" failures="0" disabled="0" errors="0" name="AllTests">
  <testsuite name="Calc" tests="1">
${cases}
  </testsuite>
</testsuites>
`;
  const caseXml = (root: string, inner: string, attrs = 'status="run" result="completed"') =>
    `<testcase name="CALC_001_adds" file="${realpathSync(root)}/${TEST}" line="6" ${attrs} classname="Calc">${inner}</testcase>`;
  const runOf = (root: string, inner: string, exit: number, attrs?: string) =>
    summarizeGoogleTest(root, ['Calc.CALC_001_adds'], [{ binary: 'calc_test', directory: 'build:.', filter: ['Calc.CALC_001_adds'], exit_code: exit, xml: xml(root, caseXml(root, inner, attrs)) }]);
  const sel = [{ id: 'CALC-001', test: TEST }];

  it('keeps only the check location of a failure and labels a pass as method-pass', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const marker = 'synthetic-private-value-0b6d';
    const saved = runOf(root, `<failure message="${realpathSync(root)}/${TEST}:7&#x0A;Expected equality&#x0A;${marker}&#x0A;" type=""><![CDATA[${marker}]]></failure>`, 1);
    expect(saved).not.toContain(marker);
    const red = cppEvidence(root, sel, saved, 1);
    expect(red.outcome, red.reasons.join()).toBe('red');
    expect(red.assertions[0].failures).toEqual([`AssertionError: ${TEST}:7`]);
    const green = cppEvidence(root, sel, runOf(root, '', 0), 0);
    expect(green.outcome, green.reasons.join()).toBe('green');
    expect(green.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'Calc.CALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
  });

  it('keeps an exception, a failure off a check line, a skip, an incomplete report and another selection out of RED and GREEN', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const thrown = cppEvidence(root, sel, runOf(root, '<failure message="unknown file&#x0A;C++ exception with description &quot;x&quot; thrown in the test body.&#x0A;" type=""/>', 1), 1);
    expect(thrown.outcome).toBe('inconclusive');
    expect(thrown.assertions[0].status).toBe('error');
    const elsewhere = cppEvidence(root, sel, runOf(root, `<failure message="${realpathSync(root)}/${TEST}:2&#x0A;x" type=""/>`, 1), 1);
    expect(elsewhere.reasons.join()).toMatch(/failed outside a check line of Calc\.CALC_001_adds/);
    const skipped = cppEvidence(root, sel, runOf(root, '<skipped message="later"/>', 0, 'status="run" result="skipped"'), 0);
    expect(skipped.outcome).toBe('inconclusive');
    const cut = summarizeGoogleTest(root, ['Calc.CALC_001_adds'], [{ binary: 'calc_test', directory: 'build:.', filter: ['Calc.CALC_001_adds'], exit_code: 0, xml: '<testsuites>' }]);
    expect(cppEvidence(root, sel, cut, 0).reasons.join()).toMatch(/incomplete GoogleTest report/);
    const crashed = summarizeGoogleTest(root, ['Calc.CALC_001_adds'], [{ binary: 'calc_test', directory: 'build:.', filter: ['Calc.CALC_001_adds'], exit_code: null, xml: null }]);
    expect(cppEvidence(root, sel, crashed, null).reasons.join()).toMatch(/calc_test wrote no GoogleTest report/);
    const other = summarizeGoogleTest(root, ['Calc.Other'], []);
    expect(cppEvidence(root, sel, other, null).reasons.join()).toMatch(/not made for this selection/);
  });

  it('keeps a run whose exit disagrees with its own report out of RED, even when another run failed a check', () => {
    const root = project({ [TEST]: testFile(`${ADDS}\nTEST(Calc, CALC_002_more) {\n  EXPECT_EQ(add(1, 1), 2);\n}`) }, null);
    const two = [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST }];
    const file = `${realpathSync(root)}/${TEST}`;
    const doc = (body: string) => xml(root, body);
    const passing = doc(`<testcase name="CALC_002_more" file="${file}" line="9" status="run" result="completed" classname="Calc"></testcase>`);
    const failing = doc(`<testcase name="CALC_001_adds" file="${file}" line="6" status="run" result="completed" classname="Calc"><failure message="${file}:7&#x0A;x" type=""/></testcase>`);
    const runs = (exit: number) => [
      { binary: 'calc_test', directory: 'source:a', filter: ['Calc.CALC_001_adds'], exit_code: 1, xml: failing },
      { binary: 'calc_test', directory: 'source:b', filter: ['Calc.CALC_002_more'], exit_code: exit, xml: passing }];
    const names = ['Calc.CALC_001_adds', 'Calc.CALC_002_more'];
    const honest = cppEvidence(root, two, summarizeGoogleTest(root, names, runs(0)), 1);
    expect(honest.outcome, honest.reasons.join()).toBe('red');
    const mixed = cppEvidence(root, two, summarizeGoogleTest(root, names, runs(1)), 1);
    expect(mixed.outcome).toBe('inconclusive');
    expect(mixed.reasons.join()).toMatch(/calc_test exited 1 but its report shows 0 failing test/);
  });
});

// CI installs GoogleTest and sets ORCA_REQUIRE_CMAKE_GTEST, so there the runner tests below must run, not skip.
it.runIf(process.env.ORCA_REQUIRE_CMAKE_GTEST === '1')('CMake finds GoogleTest where the runner tests are required', () => {
  expect(hasGTest).toBe(true);
});

describe.skipIf(!hasGTest)('cmake-gtest runner', () => {
  it('[CPP-003] builds with CMake and runs a passing GoogleTest test to GREEN only under the method-pass opt-in', async () => {
    const files = { [TEST]: testFile(`${ADDS}\nTEST(Calc, Other) { throw std::runtime_error("not selected"); }`) };
    const root = project(files);
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-3000)).toBe('green');
    expect(receipt.runner.framework).toBe('cmake-gtest');
    expect(receipt.runner.version).toMatch(/^cmake version \d+\.\d+[\s\S]*ctest version[\s\S]*\n\/\S+ [0-9a-f]{64} /);
    expect(receipt.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'Calc.CALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
    expect(JSON.parse(receipt.report).runs).toEqual([{ binary: 'calc_test', directory: 'build:.', filter: ['Calc.CALC_001_adds'], exit_code: 0, report: true }]);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
    const strict = project(files, 'cmake-gtest', false);
    const refused = await run(strict, [{ id: 'CALC-001', test: TEST }]);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/CALC-001: the runner saw the test method pass but not that a check ran in it \(method-pass\)/);
  }, 600000);

  it('[CPP-004] records a check failure as RED without its message or output, and an exception or a build failure as inconclusive', async () => {
    const marker = 'synthetic-private-value-7c2a';
    const red = project({ 'src/calc.cpp': calc('a - b'), [TEST]: testFile(`TEST(Calc, CALC_001_adds) {
  std::cout << "out ${marker}" << std::endl;
  std::cerr << "err ${marker}" << std::endl;
  EXPECT_EQ(add(2, 3), 5) << "message ${marker}";
}`) });
    const receipt = await run(red, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures).toEqual([`AssertionError: ${TEST}:9`]);
    expect(JSON.stringify(receipt)).not.toContain(marker);
    expect(receipt.diagnostics?.stdout).toContain(marker);
    expect((await execution()).validateExecutionReceipt(red, receipt)).toBe(true);
    const thrown = project({ [TEST]: testFile('TEST(Calc, CALC_001_adds) {\n  throw std::runtime_error("boom");\n  EXPECT_EQ(add(2, 3), 5);\n}') });
    const exception = await run(thrown, [{ id: 'CALC-001', test: TEST }]);
    expect(exception.outcome).toBe('inconclusive');
    expect(exception.assertions[0]?.status).toBe('error');
    const broken = project({ [TEST]: testFile('TEST(Calc, CALC_001_adds) { EXPECT_EQ(missing(2, 3), 5); }') });
    const compile = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(compile.outcome).toBe('inconclusive');
    expect(compile.reasons.join()).toMatch(/cmake build failed/);
  }, 600000);

  it('[CPP-005] keeps a test without a check, a skipped or disabled test and a missing id inconclusive, and refuses other files', async () => {
    const root = project({ [TEST]: testFile(`TEST(Calc, CALC_001_adds) { add(2, 3); }
TEST(Calc, CALC_002_later) { GTEST_SKIP() << "later"; EXPECT_EQ(1, 1); }
TEST(Calc, DISABLED_CALC_004_off) { EXPECT_EQ(1, 1); }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST },
      { id: 'CALC-003', test: TEST }, { id: 'CALC-004', test: TEST }]);
    expect(receipt.outcome).toBe('inconclusive');
    const reasons = receipt.reasons.join('\n');
    expect(reasons).toMatch(/CALC-001 passed but Calc\.CALC_001_adds calls no EXPECT_, ASSERT_, FAIL or ADD_FAILURE check/);
    expect(reasons).toMatch(/Expected exactly one TEST or TEST_F in tests\/calc_test\.cpp for CALC-003; found 0/);
    expect(reasons).toMatch(/CALC-004: Calc\.DISABLED_CALC_004_off is disabled/);
    expect(receipt.assertions.find(a => a.id === 'CALC-002')?.status).toBe('skipped');
    await expect(run(root, [{ id: 'x', test: 'include/calc.h' }])).rejects.toThrow(/\.cpp, \.cc or \.cxx/);
    await expect(run(root, [{ id: 'CALC-001', test: TEST, property: { generators: [], corpus: 'c' } }]))
      .rejects.toThrow(/property receipts are not supported/);
    const bare = project({ [TEST]: testFile(ADDS), 'CMakeLists.txt': '' });
    rmSync(join(bare, 'CMakeLists.txt'));
    await expect(run(bare, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/needs a CMakeLists\.txt/);
  }, 600000);

  it('[CPP-006] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ 'src/calc.cpp': calc('a - b'), [TEST]: testFile('TEST(Calc, Other) { EXPECT_TRUE(true); }') });
    writeFileSync(join(root, 'src/calc.cpp'), calc('a + b'));
    writeFileSync(join(root, TEST), testFile(ADDS));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.passed).toBe(true);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('cmake-system-packages');
  }, 900000);

  it('[CPP-007] orca verify writes a C++ receipt that checkChangeEvidence accepts', async () => {
    const { checkChangeEvidence } = await import('../../src/verify/change.js');
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const root = project({
      [TEST]: testFile('TEST(Calc, add_adds) {\n  EXPECT_EQ(add(2, 3), 5);\n}'),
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
    expect(receipt.execution.runner.framework).toBe('cmake-gtest');
    const checked = checkChangeEvidence(root, change, 'calc-change');
    expect(checked, JSON.stringify(checked.reasons)).toEqual({ valid: true, reasons: [] });
  }, 900000);

  it('[CPP-008] runs each test from the directory ctest registered for it, and refuses a property Orca does not apply', async () => {
    const reads = (name: string, want: string) => `TEST(Calc, ${name}) {
  std::ifstream in("data.txt");
  std::string got;
  std::getline(in, got);
  EXPECT_EQ(got, "${want}");
}`;
    const cmake = (extra: string) => `cmake_minimum_required(VERSION 3.20)
project(calc CXX)
set(CMAKE_CXX_STANDARD 17)
find_package(GTest REQUIRED)
enable_testing()
add_library(calc src/calc.cpp)
target_include_directories(calc PUBLIC include)
add_executable(calc_test tests/calc_test.cpp)
target_link_libraries(calc_test calc GTest::gtest_main)
add_test(NAME a COMMAND calc_test --gtest_filter=Calc.CALC_001_reads_a WORKING_DIRECTORY \${CMAKE_SOURCE_DIR}/a)
add_test(NAME b COMMAND calc_test --gtest_filter=Calc.CALC_002_reads_b WORKING_DIRECTORY \${CMAKE_SOURCE_DIR}/b)
${extra}`;
    const files = (extra: string) => ({ 'CMakeLists.txt': cmake(extra), 'a/data.txt': 'from a\n', 'b/data.txt': 'from b\n',
      [TEST]: testFile(`#include <fstream>\n#include <string>\n${reads('CALC_001_reads_a', 'from a')}\n${reads('CALC_002_reads_b', 'from b')}`) });
    const sel = [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST }];
    const root = project(files(''));
    const receipt = await run(root, sel);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(JSON.parse(receipt.report).runs.map((r: { directory: string }) => r.directory)).toEqual(['source:a', 'source:b']);
    const env = project(files('set_tests_properties(b PROPERTIES ENVIRONMENT "MODE=fast")'));
    const refused = await run(env, sel);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/ctest sets ENVIRONMENT on Calc\.CALC_002_reads_b, which Orca does not apply/);
  }, 300000);

  it('[CPP-009] applies gtest_discover_tests\' skip pattern to each test\'s output and refuses any other skip pattern', async () => {
    const printsSkip = `TEST(Calc, CALC_001_adds) {\n  std::cout << "[  SKIPPED ] not really" << std::endl;\n  EXPECT_EQ(add(2, 3), 5);\n}`;
    const root = project({ [TEST]: testFile(`${printsSkip}\n${ADDS.replace('CALC_001_adds', 'CALC_002_adds')}`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.reasons.join()).toMatch(/ctest would count Calc\.CALC_001_adds as skipped: its output shows "\[  SKIPPED \]"/);
    const other = await run(root, [{ id: 'CALC-002', test: TEST }]);
    expect(other.outcome, JSON.stringify(other.reasons)).toBe('green');
    const custom = project({ [TEST]: testFile(ADDS), 'CMakeLists.txt': CMAKE.replace('gtest_discover_tests(calc_test)',
      'gtest_discover_tests(calc_test PROPERTIES SKIP_REGULAR_EXPRESSION "later")') });
    const refused = await run(custom, [{ id: 'CALC-001', test: TEST }]);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/a SKIP_REGULAR_EXPRESSION other than gtest_discover_tests' own/);
  }, 600000);
});
