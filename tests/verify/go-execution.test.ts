import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declaredTests, goEvidence, summarizeGoTest } from '../../src/verify/golang.js';

const hasGo = (() => { try { execFileSync('go', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const roots: string[] = [];
const TEST = 'calc/calc_test.go';
const calc = (body: string) => `package calc\n\nfunc Add(a, b int) int { ${body} }\n`;
const testFile = (body: string) => `package calc\n\nimport "testing"\n\n${body}\n`;
const ADDS = `func TestCALC_001_adds(t *testing.T) {
\tif got := Add(2, 3); got != 5 {
\t\tt.Errorf("Add(2, 3) = %d, want 5", got)
\t}
}`;

function project(files: Record<string, string>, framework: string | null = 'go-test', acceptMethodPass = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-go-'));
  roots.push(root);
  const all = { 'go.mod': 'module example.com/demo\n\ngo 1.22\n', 'calc/calc.go': calc('return a + b'), ...files };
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

describe('GO-001 reading test files and events', () => {
  it('finds top-level tests and their bodies, ignoring comments and strings', () => {
    const tests = declaredTests(testFile(`// func TestFake(t *testing.T) {}
func TestA(t *testing.T) { s := "t.Errorf(" ; _ = s }
func TestB(t *testing.T) {
\tt.Run("sub", func(t *testing.T) { t.Fatal("x") })
}
func helper(t *testing.T) { t.Error("no") }`));
    expect([...tests.keys()]).toEqual(['TestA', 'TestB']);
    expect(tests.get('TestA')![0]).not.toMatch(/Errorf/);
    expect(tests.get('TestB')![0]).toMatch(/t\.Fatal/);
  });

  it('refuses a report made for another selection and a malformed event', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const sel = [{ id: 'CALC-001', test: TEST }];
    const wrong = goEvidence(root, sel, summarizeGoTest('', '^(TestOther)$'), 0);
    expect(wrong.reasons.join()).toMatch(/not made for this selection/);
    const bad = goEvidence(root, sel, summarizeGoTest('{"Action":"weird"}\n', '^(TestCALC_001_adds)$'), 0);
    expect(bad.reasons.join()).toMatch(/invalid go test report/);
  });

  it('reads the OutputType label Go 1.25 adds to output events, and refuses a value Go does not document', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const pkg = 'example.com/demo/calc';
    const stream = (type: string) => [
      { Action: 'run', Package: pkg, Test: 'TestCALC_001_adds' },
      { Action: 'output', Package: pkg, Test: 'TestCALC_001_adds', Output: '=== RUN   TestCALC_001_adds\n', OutputType: 'frame' },
      { Action: 'output', Package: pkg, Test: 'TestCALC_001_adds', Output: '    calc_test.go:7: Add(2, 3) = -1, want 5\n', OutputType: type },
      { Action: 'output', Package: pkg, Test: 'TestCALC_001_adds', Output: '--- FAIL: TestCALC_001_adds (0.00s)\n', OutputType: 'frame' },
      { Action: 'fail', Package: pkg, Test: 'TestCALC_001_adds' },
      { Action: 'fail', Package: pkg },
    ].map(e => JSON.stringify(e)).join('\n');
    const red = goEvidence(root, [{ id: 'CALC-001', test: TEST }], summarizeGoTest(stream('error'), '^(TestCALC_001_adds)$'), 1);
    expect(red.outcome, red.reasons.join()).toBe('red');
    const unknown = goEvidence(root, [{ id: 'CALC-001', test: TEST }], summarizeGoTest(stream('mystery'), '^(TestCALC_001_adds)$'), 1);
    expect(unknown.outcome).toBe('inconclusive');
    expect(unknown.reasons.join()).toMatch(/invalid go test report/);
  });

  it('keeps what a test printed out of the saved report and labels a pass as method-pass', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const secret = 'synthetic-private-value-4b8e';
    const pkg = 'example.com/demo/calc';
    const events = [
      { Action: 'run', Package: pkg, Test: 'TestCALC_001_adds' },
      { Action: 'output', Package: pkg, Test: 'TestCALC_001_adds', Output: `token=${secret}\n` },
      { Action: 'pass', Package: pkg, Test: 'TestCALC_001_adds' },
      { Action: 'pass', Package: pkg },
    ].map(e => JSON.stringify(e)).join('\n');
    const saved = summarizeGoTest(events, '^(TestCALC_001_adds)$');
    expect(events).toContain(secret);
    expect(saved).not.toContain(secret);
    const r = goEvidence(root, [{ id: 'CALC-001', test: TEST }], saved, 0);
    expect(r.outcome, r.reasons.join()).toBe('green');
    expect(r.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'TestCALC_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
  });
});

describe.skipIf(!hasGo)('go-test runner', () => {
  it('[GO-002] runs a passing Go test to GREEN with only the selected test, and binds the toolchain', async () => {
    const root = project({ [TEST]: testFile(`${ADDS}\nfunc TestPanics(t *testing.T) { var m map[string]int; m["x"] = 1 }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stderr ?? '')).toBe('green');
    expect(receipt.runner.framework).toBe('go-test');
    expect(receipt.runner.version).toMatch(/^go version go1\.\d+/);
    expect(receipt.command.args).toEqual(['test', '-json', '-count=1', '-run=^(TestCALC_001_adds)$', './calc']);
    expect(receipt.assertions[0].evidence).toBe('method-pass');
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
  }, 180000);

  it('[GO-008] keeps a pass whose check never ran from GREEN unless the project opts into method-pass', async () => {
    const secret = 'synthetic-private-value-c03d';
    const files = { [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) {
\tt.Log("token=${secret}")
\tif Add(2, 3) == 99 {
\t\tt.Errorf("never")
\t}
}`) };
    const strict = project(files, 'go-test', false);
    const refused = await run(strict, [{ id: 'CALC-001', test: TEST }]);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/CALC-001: the runner saw the test method pass but not that a check ran in it \(method-pass\)/);
    expect(JSON.stringify(refused)).not.toContain(secret);
    const root = project(files);
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(receipt.assertions[0].evidence).toBe('method-pass');
    expect(JSON.stringify(receipt)).not.toContain(secret);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
  }, 180000);

  it('[GO-011] saves neither a check message nor console output in the receipt', async () => {
    const marker = 'synthetic-private-value-8a1f';
    const root = project({ 'calc/calc.go': calc('return a - b'), [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) {
\tprintln("err ${marker}")
\tt.Log("log ${marker}")
\tif got := Add(2, 3); got != 5 {
\t\tt.Errorf("message ${marker} %d", got)
\t}
}`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures).toEqual([expect.stringMatching(/^AssertionError: calc_test\.go:\d+$/)]);
    expect(JSON.stringify(receipt)).not.toContain(marker);
    expect(`${receipt.diagnostics?.stdout}${receipt.diagnostics?.stderr}`).toContain(marker);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
  }, 180000);

  it('[GO-003] records a reported failure as RED and a panic or a build failure as inconclusive', async () => {
    const red = project({ 'calc/calc.go': calc('return a - b'), [TEST]: testFile(ADDS) });
    const receipt = await run(red, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures[0]).toMatch(/^AssertionError: calc_test\.go:\d+$/);
    expect((await execution()).validateExecutionReceipt(red, receipt)).toBe(true);
    const panic = project({ [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) {
\tvar m map[string]int
\tm["x"] = Add(2, 3)
\tif m["x"] != 5 { t.Fatal("bad") }
}`) });
    const crashed = await run(panic, [{ id: 'CALC-001', test: TEST }]);
    expect(crashed.outcome).toBe('inconclusive');
    expect(crashed.assertions[0]?.status).toBe('error');
    const broken = project({ [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) { if Missing() != 5 { t.Fatal("x") } }`) });
    const build = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(build.outcome).toBe('inconclusive');
    expect(build.reasons.join()).toMatch(/did not finish package|found 0/);
  }, 300000);

  it('[GO-004] keeps a test without a visible check, a skip, a missing id and an ambiguous id inconclusive', async () => {
    const root = project({ [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) { _ = Add(2, 3) }
func TestCALC_002_skipped(t *testing.T) { t.Skip("later") }
func TestCALC_004_a(t *testing.T) { t.Fatal("a") }
func TestCALC_004_b(t *testing.T) { t.Fatal("b") }
func TestSub(t *testing.T) {
\tt.Run("case one", func(t *testing.T) { if Add(1, 1) != 2 { t.Fatal("bad") } })
}`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST },
      { id: 'CALC-003', test: TEST }, { id: 'CALC-004', test: TEST }, { id: 'sub', test: TEST, assertion: 'TestSub/case_one' }]);
    expect(receipt.outcome).toBe('inconclusive');
    const reasons = receipt.reasons.join('\n');
    expect(reasons).toMatch(/CALC-001 passed but TestCALC_001_adds calls no t\.Error/);
    expect(reasons).toMatch(/for CALC-003; found 0/);
    expect(reasons).toMatch(/for CALC-004; found 2/);
    expect(receipt.assertions.find(a => a.id === 'CALC-002')?.status).toBe('skipped');
    expect(reasons).toMatch(/sub: selecting the subtest TestSub\/case_one is not supported/);
  }, 180000);

  it('[GO-009] does not count a logged line before a bare t.Fail as an assertion failure', async () => {
    const root = project({ 'calc/calc.go': calc('return a - b'), [TEST]: testFile(`func TestCALC_001_adds(t *testing.T) {
\tt.Logf("Add(2, 3) = %d", Add(2, 3))
\tif Add(2, 3) != 5 {
\t\tt.Fail()
\t}
}`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.assertions[0].failures).toEqual([]);
    expect(receipt.reasons.join()).toMatch(/failed without a reported check/);
  }, 180000);

  it('[GO-010] refuses a subtest whose only check is in a sibling, and a name that another selected package also declares', async () => {
    const root = project({ [TEST]: testFile(`func TestSub(t *testing.T) {
\tt.Run("selected", func(t *testing.T) { _ = Add(1, 1) })
\tt.Run("sibling", func(t *testing.T) { t.Skip("x"); t.Error("never") })
}`),
      'other/other.go': 'package other\n', 'other/other_test.go': testFile('func TestCALC_001_adds(t *testing.T) { t.Fatal("other package") }\nfunc TestOther(t *testing.T) { if 1 != 1 { t.Fatal("x") } }').replace('package calc', 'package other'),
      'calc/more_test.go': testFile(ADDS) });
    const sub = await run(root, [{ id: 'sub', test: TEST, assertion: 'TestSub/selected' }]);
    expect(sub.outcome).toBe('inconclusive');
    expect(sub.reasons.join()).toMatch(/selecting the subtest TestSub\/selected is not supported/);
    // TestCALC_001_adds is selected in calc only; with TestOther selected in other, -run would also start
    // other's TestCALC_001_adds.
    const both = await run(root, [{ id: 'CALC-001', test: 'calc/more_test.go' },
      { id: 'other', test: 'other/other_test.go', assertion: 'TestOther' }]);
    expect(both.outcome).toBe('inconclusive');
    expect(both.reasons.join()).toMatch(/TestCALC_001_adds is also a test in/);
  }, 180000);

  it('[GO-005] refuses a non _test.go file and a property selection', async () => {
    const root = project({ [TEST]: testFile(ADDS) });
    await expect(run(root, [{ id: 'x', test: 'calc/calc.go' }])).rejects.toThrow(/_test\.go/);
    await expect(run(root, [{ id: 'CALC-001', test: TEST, property: { generators: [], corpus: 'c' } }]))
      .rejects.toThrow(/property receipts are not supported/);
  });

  it('[GO-006] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ 'calc/calc.go': calc('return a - b'), [TEST]: testFile('func TestOther(t *testing.T) { t.Log("x") }') });
    writeFileSync(join(root, 'calc/calc.go'), calc('return a + b'));
    writeFileSync(join(root, TEST), testFile(ADDS));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('go-module-cache');
  }, 300000);

  it('[GO-007] orca verify writes a Go receipt that checkChangeEvidence accepts', async () => {
    const { checkChangeEvidence } = await import('../../src/verify/change.js');
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const root = project({
      [TEST]: testFile(`func TestAdd_adds(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("bad") } }`),
      'openspec/changes/calc-change/spec.md': `# Calc Specification
## Requirements
### Requirement: Add
Adding MUST be correct.
#### Scenario: Adds
- **WHEN** two numbers are added
- **THEN** the sum is returned
`,
      'openspec/changes/calc-change/.traceability.yaml': `scenarios:\n  - scenario: add-adds\n    test: ${TEST}\n    assertion: TestAdd_adds\n`,
    });
    const change = join(root, 'openspec/changes/calc-change');
    const verified = spawnSync(process.execPath, [cli, 'verify', 'calc-change'], { cwd: root, encoding: 'utf8' });
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
    expect(receipt.execution.runner.framework).toBe('go-test');
    const checked = checkChangeEvidence(root, change, 'calc-change');
    expect(checked, JSON.stringify(checked.reasons)).toEqual({ valid: true, reasons: [] });
  }, 300000);
  it('[GO-012] orca verify keeps runner output out of its console and receipt unless --runner-output is given', async () => {
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const marker = 'synthetic-private-value-3e9d';
    const root = project({ 'calc/calc.go': calc('return a - b'),
      [TEST]: testFile(`func TestAdd_adds(t *testing.T) {\n\tt.Log("log ${marker}")\n\tif Add(2, 3) != 5 { t.Fatalf("message ${marker}") }\n}`),
      'openspec/changes/calc-change/spec.md': `# Calc Specification
## Requirements
### Requirement: Add
Adding MUST be correct.
#### Scenario: Adds
- **WHEN** two numbers are added
- **THEN** the sum is returned
`,
      'openspec/changes/calc-change/.traceability.yaml': `scenarios:\n  - scenario: add-adds\n    test: ${TEST}\n    assertion: TestAdd_adds\n`,
    });
    const change = join(root, 'openspec/changes/calc-change');
    const quiet = spawnSync(process.execPath, [cli, 'verify', 'calc-change'], { cwd: root, encoding: 'utf8' });
    expect(quiet.status).toBe(1);
    expect(quiet.stdout, quiet.stdout).toMatch(/Runner output: not shown/);
    expect(quiet.stdout + quiet.stderr).not.toContain(marker);
    const saved = join(change, '.orca-verify.json');
    if (existsSync(saved)) expect(readFileSync(saved, 'utf8')).not.toContain(marker);
    const loud = spawnSync(process.execPath, [cli, 'verify', 'calc-change', '--runner-output'], { cwd: root, encoding: 'utf8' });
    expect(loud.status).toBe(1);
    expect(loud.stderr).toContain(marker);
    if (existsSync(saved)) expect(readFileSync(saved, 'utf8')).not.toContain(marker);
  }, 300000);
});
