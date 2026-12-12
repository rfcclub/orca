import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargoArgs, checkCargoMetadata, declaredTests, rustEvidence, summarizeCargoTest } from '../../src/verify/rust.js';

const hasCargo = (() => { try { execFileSync('cargo', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const roots: string[] = [];
const TEST = 'tests/calc.rs';
const lib = (body: string) => `pub fn add(a: i32, b: i32) -> i32 { ${body} }\n`;
const testFile = (body: string) => `use calc::add;\n\n${body}\n`;
const ADDS = `#[test]\nfn calc_001_adds() {\n    assert_eq!(add(2, 3), 5);\n}`;

function project(files: Record<string, string>, framework: string | null = 'cargo-test', acceptMethodPass = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-rust-'));
  roots.push(root);
  const all = { 'Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n', '.gitignore': '/target\n',
    'src/lib.rs': lib('a + b'), ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (framework) {
    mkdirSync(join(root, 'openspec'), { recursive: true });
    writeFileSync(join(root, 'openspec/config.yaml'),
      `schema: spec-driven\ntdd:\n  framework: ${framework}\n${acceptMethodPass ? '  accept_method_pass: true\n' : ''}`);
  }
  if (hasCargo) execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd: root, stdio: 'ignore' });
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

const stream = (lines: string[]) => lines.join('\n') + '\n';
const FILTER = ['calc_001_adds'];
const MANIFEST = '/work/calc/Cargo.toml';
/** The saved summary of one cargo run of tests/calc.rs with this stdout and exit code. */
const summary = (stdout: string, code: number | null, filter = FILTER) =>
  summarizeCargoTest([{ target: 'calc', args: cargoArgs('calc', filter, MANIFEST), exit_code: code, stdout }], filter);

describe('RUST-001 reading test files and output', () => {
  it('reads nested block comments as comments, so an assert inside one does not count', () => {
    const tests = declaredTests(`#[test]
fn hidden() {
    /* outer /* inner */ assert_eq!(add(2, 3), 5); */
}
#[test]
fn seen() { /* a /* b */ c */ assert!(true); }
/* /* unclosed */
#[test]
fn gone() { assert!(true); }`);
    expect([...tests.keys()]).toEqual(['hidden', 'seen']);
    expect(tests.get('hidden')![0].checkLines).toEqual([]);
    expect(tests.get('hidden')![0].body).not.toMatch(/assert/);
    expect(tests.get('seen')![0].checkLines).toEqual([6]);
  });

  it('finds #[test] functions with their module path, ignoring comments, strings and helpers', () => {
    const tests = declaredTests(`// #[test] fn fake() {}
#[test]
fn a() { let s = "assert!(true)"; let _ = s; }
fn helper() { assert!(true); }
mod inner {
    #[test]
    #[should_panic]
    fn deep() { assert_eq!(1, 2); }
}
#[test]
fn r() -> Result<(), String> { Ok(()) }
#[should_panic]
#[test]
fn reversed() {
    assert_eq!(
        1,
        2
    );
}`);
    expect([...tests.keys()]).toEqual(['a', 'inner::deep', 'r', 'reversed']);
    expect(tests.get('reversed')![0].attrs).toMatch(/should_panic/);
    expect(tests.get('reversed')![0].checkLines).toEqual([15, 16, 17, 18]);
    expect(tests.get('inner::deep')![0].checkLines).toEqual([8]);
    expect(tests.get('a')![0].checkLines).toEqual([]);
    expect(tests.get('a')![0].body).not.toMatch(/assert/);
    expect(tests.get('inner::deep')![0].attrs).toMatch(/should_panic/);
    expect(tests.get('r')![0].returns).toBe(true);
  });

  it('refuses a report made for another selection and keeps captured output out of the summary', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const sel = [{ id: 'CALC-001', test: TEST }];
    expect(rustEvidence(root, sel, summary('', 0, ['other']), 0).reasons.join()).toMatch(/not made for this selection/);
    const secret = 'synthetic-private-value-5e1a';
    const output = stream(['', 'running 1 test',
      'test calc_001_adds ... FAILED', '', 'failures:', '', '---- calc_001_adds stdout ----', `token=${secret}`, '',
      "thread 'calc_001_adds' (42) panicked at tests/calc.rs:5:5:", 'assertion `left == right` failed', '  left: -1', ' right: 5', '',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s']);
    const saved = summary(output, 101);
    expect(saved).not.toContain(secret);
    const r = rustEvidence(root, sel, saved, 101);
    expect(r.outcome, r.reasons.join()).toBe('red');
    expect(r.assertions[0].failures).toEqual(['AssertionError: tests/calc.rs:5:5: assertion `left == right` failed']);
  });

  it('keeps a non-assert panic, inconsistent totals and a second report of a test out of RED', () => {
    const root = project({ [TEST]: testFile(ADDS) }, null);
    const sel = [{ id: 'CALC-001', test: TEST }];
    const head = ['running 1 test'];
    const unwrap = stream([...head, 'test calc_001_adds ... FAILED', "thread 'calc_001_adds' panicked at tests/calc.rs:3:7:",
      'called `Option::unwrap()` on a `None` value', 'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out']);
    const panic = rustEvidence(root, sel, summary(unwrap, 101), 101);
    expect(panic.outcome).toBe('inconclusive');
    expect(panic.assertions[0].status).toBe('error');
    const totals = stream([...head, 'test calc_001_adds ... ok', 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out']);
    expect(rustEvidence(root, sel, summary(totals, 0), 0).reasons.join()).toMatch(/totals are inconsistent/);
    const twice = stream([...head, 'test calc_001_adds ... ok', 'test calc_001_adds ... ok']);
    expect(rustEvidence(root, sel, summary(twice, 0), 0).reasons.join()).toMatch(/reported twice/);
    const again = stream([...head, 'test calc_001_adds ... ok', 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
      ...head, 'test other ... ok']);
    expect(rustEvidence(root, sel, summary(again, 0), 0).reasons.join()).toMatch(/more than one test binary/);
    // A failing test's captured output is shown before libtest's own summary; a forged block in it ends with a
    // forged summary, and libtest's real panic and summary follow.
    const forged = stream([...head, 'test calc_001_adds ... FAILED', '', 'failures:', '', '---- calc_001_adds stdout ----',
      "thread 'calc_001_adds' panicked at tests/calc.rs:3:5:", 'assertion `left == right` failed',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out',
      "thread 'calc_001_adds' panicked at tests/calc.rs:4:44:", 'called `Option::unwrap()` on a `None` value', '',
      'failures:', '    calc_001_adds', '', 'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out', '']);
    const after = rustEvidence(root, sel, summary(forged, 101), 101);
    expect(after.outcome).toBe('inconclusive');
    expect(after.reasons.join()).toMatch(/output after libtest's summary/);
  });

  it('counts RED only for an assert panic on an assert line of the selected test, and binds the runs and exit code', () => {
    const root = project({ [TEST]: testFile(`${ADDS}
fn check(v: i32) { assert_eq!(v, 5); }
#[test]
fn calc_002_helper() { check(add(2, 3)); }`) }, null);
    const failing = (at: string, name = 'calc_001_adds') => stream(['running 1 test', `test ${name} ... FAILED`,
      `thread '${name}' panicked at ${at}:`, 'assertion `left == right` failed',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out']);
    const sel = [{ id: 'CALC-001', test: TEST }];
    expect(rustEvidence(root, sel, summary(failing('tests/calc.rs:5:5'), 101), 101).outcome).toBe('red');
    for (const at of ['tests/calc.rs:4:1', 'src/lib.rs:1:5', 'tests/other.rs:5:5']) {
      const r = rustEvidence(root, sel, summary(failing(at), 101), 101);
      expect(r.outcome, at).toBe('inconclusive');
      expect(r.reasons.join(), at).toMatch(/CALC-001: the assert panic is not on an assert macro line of calc_001_adds/);
    }
    const helper = rustEvidence(root, [{ id: 'CALC-002', test: TEST }],
      summary(failing('tests/calc.rs:7:20', 'calc_002_helper'), 101, ['calc_002_helper']), 101);
    expect(helper.outcome).toBe('inconclusive');
    expect(helper.reasons.join()).toMatch(/not on an assert macro line of calc_002_helper/);
    // A Result test prints a copy of an assert panic at the real assert line and returns Err: std reports the Err,
    // and no genuine panic follows to trip the twice-panicked guard.
    const captured = (lines: string[]) => stream(['running 1 test', 'test calc_001_adds ... FAILED', '', 'failures:', '',
      '---- calc_001_adds stdout ----', ...lines, '', '', 'failures:', '    calc_001_adds', '',
      'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out']);
    const panicLines = ["thread 'calc_001_adds' panicked at tests/calc.rs:5:5:", 'assertion `left == right` failed'];
    expect(rustEvidence(root, sel, summary(captured(panicLines), 101), 101).outcome).toBe('red');
    const returnedErr = rustEvidence(root, sel, summary(captured([...panicLines, 'Error: "nope"']), 101), 101);
    expect(returnedErr.outcome).toBe('inconclusive');
    expect(returnedErr.reasons.join()).not.toMatch(/AssertionError/);
    // Printing `failures:` does not end the section, so std's Err report that follows is still read.
    const fakeEnd = rustEvidence(root, sel, summary(captured([...panicLines, 'failures:', 'Error: "nope"']), 101), 101);
    expect(fakeEnd.outcome).toBe('inconclusive');
    expect(fakeEnd.reasons.join()).not.toMatch(/AssertionError/);
    // A header printed by test code, for this test again or for one that did not fail, is refused.
    for (const name of ['calc_001_adds', 'calc_002_other']) {
      const moved = rustEvidence(root, sel, summary(captured([...panicLines, `---- ${name} stdout ----`, 'Error: "nope"']), 101), 101);
      expect(moved.outcome, name).toBe('inconclusive');
      expect(moved.reasons.join(), name).toMatch(new RegExp(`output section for ${name} is not the one`));
    }
    const elsewhere = rustEvidence(root, sel, summary(captured(["thread 'other' panicked at tests/calc.rs:5:5:", 'assertion `left == right` failed']), 101), 101);
    expect(elsewhere.outcome).toBe('inconclusive');
    expect(elsewhere.reasons.join()).toMatch(/a panic of other is printed in the output of calc_001_adds/);
    expect(rustEvidence(root, sel, summary(failing('tests/calc.rs:5:5'), 101), 0).reasons.join()).toMatch(/exit code does not match/);
    const wrongArgs = summarizeCargoTest([{ target: 'calc', args: ['test', '--test', 'calc'], exit_code: 0, stdout: '' }], FILTER);
    expect(rustEvidence(root, sel, wrongArgs, 0).reasons.join()).toMatch(/cargo runs do not match/);
    const relativeManifest = summarizeCargoTest([{ target: 'calc', args: cargoArgs('calc', FILTER, 'Cargo.toml'), exit_code: 101,
      stdout: failing('tests/calc.rs:5:5') }], FILTER);
    expect(rustEvidence(root, sel, relativeManifest, 101).reasons.join()).toMatch(/cargo runs do not match/);
    const overflow = summarizeCargoTest([{ target: 'calc', args: cargoArgs('calc', FILTER, MANIFEST), exit_code: null, stdout: null,
      error: 'its output passed the 16 MB limit' }], FILTER);
    expect(rustEvidence(root, sel, overflow, null)).toMatchObject({ outcome: 'inconclusive' });
    expect(rustEvidence(root, sel, overflow, null).reasons.join()).toMatch(/cargo test for target calc: its output passed the 16 MB limit/);
  });
});

describe('RUST-012 cargo metadata', () => {
  it('accepts one package at the root whose test target is built from tests/<name>.rs, and refuses anything else', () => {
    const root = project({ [TEST]: testFile(ADDS), 'tests/other.rs': testFile(ADDS) }, null);
    const meta = (over: Record<string, unknown> = {}, target: Record<string, unknown> = {}) => JSON.stringify({
      packages: [{ manifest_path: join(root, 'Cargo.toml'),
        targets: [{ name: 'calc', kind: ['lib'], src_path: join(root, 'src/lib.rs') },
          { name: 'calc', kind: ['test'], src_path: join(root, TEST), ...target }] }],
      workspace_members: ['calc 0.1.0'], workspace_root: root, ...over });
    expect(() => checkCargoMetadata(meta(), root, ['calc'])).not.toThrow();
    expect(() => checkCargoMetadata(meta({ workspace_members: ['a', 'b'] }), root, ['calc'])).toThrow(/single package at the project root/);
    expect(() => checkCargoMetadata(meta({ workspace_root: dirname(root) }), root, ['calc'])).toThrow(/single package/);
    expect(() => checkCargoMetadata(meta({ packages: [] }), root, ['calc'])).toThrow(/single package/);
    expect(() => checkCargoMetadata(meta({}, { src_path: join(root, 'tests/other.rs') }), root, ['calc']))
      .toThrow(/target calc is not built from tests\/calc.rs/);
    expect(() => checkCargoMetadata(meta({}, { kind: ['bin'] }), root, ['calc'])).toThrow(/not built from tests\/calc.rs/);
  });
});

describe.skipIf(!hasCargo)('cargo-test runner', () => {
  it('[RUST-002] runs a passing integration test to GREEN with only the selected test, and binds the toolchain', async () => {
    const root = project({ [TEST]: testFile(`${ADDS}\n#[test]\nfn boom() { let v: Option<i32> = None; v.unwrap(); }`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(receipt.runner.framework).toBe('cargo-test');
    expect(receipt.runner.version).toMatch(/^cargo 1\.\d+[\s\S]*rustc 1\.\d+[\s\S]*\nrustc-binary: \/\S+ [0-9a-f]{64}$/);
    expect(receipt.command.args).toEqual(['test', '--locked', '--manifest-path', join(realpathSync(root), 'Cargo.toml'), '--no-fail-fast', '--test', 'calc', '--', '--exact', 'calc_001_adds',
      '--test-threads=1', '--format', 'pretty', '--color', 'never']);
    expect(receipt.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'calc_001_adds', status: 'passed', failures: [], evidence: 'method-pass' }]);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
  }, 300000);

  it('[RUST-003] records an assert failure as RED and a panic, a custom assert message or a compile failure as inconclusive', async () => {
    const red = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS) });
    const receipt = await run(red, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures[0]).toMatch(/^AssertionError: tests\/calc\.rs:\d+:\d+: assertion `left == right` failed$/);
    expect((await execution()).validateExecutionReceipt(red, receipt)).toBe(true);
    const custom = project({ 'src/lib.rs': lib('a - b'),
      [TEST]: testFile('#[test]\nfn calc_001_adds() { assert!(add(2, 3) == 5, "sum was {}", add(2, 3)); }') });
    const message = await run(custom, [{ id: 'CALC-001', test: TEST }]);
    expect(message.outcome).toBe('inconclusive');
    expect(message.assertions[0]?.status).toBe('error');
    const broken = project({ [TEST]: testFile('#[test]\nfn calc_001_adds() { assert_eq!(calc::missing(2, 3), 5); }') });
    const compile = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(compile.outcome).toBe('inconclusive');
    expect(compile.reasons.join()).toMatch(/did not finish test target calc/);
  }, 300000);

  it('[RUST-008] keeps a pass from GREEN without the method-pass opt-in, and saves no message or output', async () => {
    const marker = 'synthetic-private-value-e27c';
    const strict = project({ [TEST]: testFile(ADDS) }, 'cargo-test', false);
    const refused = await run(strict, [{ id: 'CALC-001', test: TEST }]);
    expect(refused.outcome).toBe('inconclusive');
    expect(refused.reasons.join()).toMatch(/CALC-001: the runner saw the test method pass but not that a check ran in it \(method-pass\)/);
    expect((await execution()).validateExecutionReceipt(strict, refused)).toBe(false);
    const red = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(`#[test]
fn calc_001_adds() { println!("out ${marker}"); eprintln!("err ${marker}"); assert_eq!(add(2, 3), 5, "message ${marker}"); }`) });
    const receipt = await run(red, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.assertions[0].failures).toEqual([expect.stringMatching(/^AssertionError: tests\/calc\.rs:\d+:\d+: assertion `left == right` failed$/)]);
    expect(JSON.stringify(receipt)).not.toContain(marker);
    expect(receipt.diagnostics?.stdout).toContain(marker);
    expect((await execution()).validateExecutionReceipt(red, receipt)).toBe(true);
  }, 300000);

  it('[RUST-004] keeps a test without a visible assert, an ignored test, should_panic and a missing id inconclusive', async () => {
    const root = project({ [TEST]: testFile(`#[test]
fn calc_001_adds() { let _ = add(2, 3); }
#[test]
#[ignore]
fn calc_002_later() { assert_eq!(add(1, 1), 2); }
#[test]
#[should_panic]
fn calc_005_panics() { assert_eq!(add(1, 1), 3); }
#[should_panic]
#[test]
fn calc_006_reversed() { assert_eq!(add(1, 1), 3); }
mod inner {
    use calc::add;
    #[test]
    fn deep() { assert_eq!(add(2, 3), 5); }
}`) });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: TEST },
      { id: 'CALC-003', test: TEST }, { id: 'CALC-005', test: TEST }, { id: 'CALC-006', test: TEST },
      { id: 'nested', test: TEST, assertion: 'inner::deep' }]);
    expect(receipt.outcome).toBe('inconclusive');
    const reasons = receipt.reasons.join('\n');
    expect(reasons).toMatch(/CALC-001 passed but calc_001_adds calls no assert!/);
    expect(reasons).toMatch(/for CALC-003; found 0/);
    expect(reasons).toMatch(/CALC-005: #\[should_panic\] tests are not supported/);
    expect(reasons).toMatch(/CALC-006: #\[should_panic\] tests are not supported/);
    expect(receipt.assertions.find(a => a.id === 'CALC-002')?.status).toBe('ignored');
    expect(receipt.assertions.find(a => a.id === 'nested')).toMatchObject({ name: 'inner::deep', status: 'passed' });
  }, 300000);

  it('[RUST-005] refuses a test outside tests/, a project without Cargo.lock and a property selection', async () => {
    const root = project({ [TEST]: testFile(ADDS) });
    await expect(run(root, [{ id: 'x', test: 'src/lib.rs' }])).rejects.toThrow(/directly under tests\//);
    await expect(run(root, [{ id: 'CALC-001', test: TEST, property: { generators: [], corpus: 'c' } }]))
      .rejects.toThrow(/property receipts are not supported/);
    rmSync(join(root, 'Cargo.lock'));
    await expect(run(root, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/Cargo\.lock/);
  });

  it('[RUST-006] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile('#[test]\nfn other() { assert!(true); }') });
    writeFileSync(join(root, 'src/lib.rs'), lib('a + b'));
    writeFileSync(join(root, TEST), testFile(ADDS));
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('cargo-registry');
  }, 300000);

  it('[RUST-007] orca verify writes a Rust receipt that checkChangeEvidence accepts', async () => {
    const { checkChangeEvidence } = await import('../../src/verify/change.js');
    const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
    const root = project({
      [TEST]: testFile('#[test]\nfn add_adds() { assert_eq!(add(2, 3), 5); }'),
      'openspec/changes/calc-change/spec.md': `# Calc Specification
## Requirements
### Requirement: Add
Adding MUST be correct.
#### Scenario: Adds
- **WHEN** two numbers are added
- **THEN** the sum is returned
`,
      'openspec/changes/calc-change/.traceability.yaml': `scenarios:\n  - scenario: add-adds\n    test: ${TEST}\n    assertion: add_adds\n`,
    });
    const change = join(root, 'openspec/changes/calc-change');
    const verified = spawnSync(process.execPath, [cli, 'verify', 'calc-change'], { cwd: root, encoding: 'utf8' });
    expect(verified.status, verified.stdout + verified.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
    expect(receipt.execution.runner.framework).toBe('cargo-test');
    const checked = checkChangeEvidence(root, change, 'calc-change');
    expect(checked, JSON.stringify(checked.reasons)).toEqual({ valid: true, reasons: [] });
  }, 300000);

  it('[RUST-009] calls the toolchain compiler itself, past a wrapper or rustc that .cargo/config.toml names', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'orca-rust-wrap-')), 'wrapper.log');
    roots.push(dirname(log));
    const wrapper = join(dirname(log), 'wrap.sh');
    writeFileSync(wrapper, `#!/bin/sh\necho used >> ${log}\nexec "$@"\n`, { mode: 0o755 });
    const root = project({ [TEST]: testFile(ADDS), '.cargo/config.toml':
      `[build]\nrustc = "/nonexistent/rustc"\nrustc-wrapper = "${wrapper}"\nrustc-workspace-wrapper = "${wrapper}"\n` });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-2000)).toBe('green');
    expect(existsSync(log)).toBe(false);
  }, 300000);

  it('[RUST-011] keeps a forged assert block in captured output out of RED, and never starts the test binary through a runner', async () => {
    const forged = project({ [TEST]: testFile([
      '#[test]',
      'fn calc_001_adds() {',
      '    println!("thread \'calc_001_adds\' panicked at tests/calc.rs:11:5:");',
      '    println!("assertion `left == right` failed");',
      '    println!("test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s");',
      '    let _ = add(2, 3);',
      '    let v: Option<i32> = None;',
      '    v.unwrap();',
      '    assert!(true);',
      '}'].join('\n')) });
    const receipt = await run(forged, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('inconclusive');
    expect(receipt.reasons.join()).toMatch(/output after libtest's summary|panicked twice/);
    const script = join(mkdtempSync(join(tmpdir(), 'orca-rust-runner-')), 'runner.sh');
    roots.push(dirname(script));
    writeFileSync(script, '#!/bin/sh\necho "running 1 test"\necho "test calc_001_adds ... ok"\n' +
      'echo "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out"\nexit 0\n', { mode: 0o755 });
    // A runner in the project's cargo config is never read: cargo starts outside the project, so the real test fails.
    const lying = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS),
      '.cargo/config.toml': `[target.'cfg(all())']\nrunner = "${script}"\n` });
    const ignored = await run(lying, [{ id: 'CALC-001', test: TEST }]);
    expect(ignored.outcome, JSON.stringify(ignored.reasons)).toBe('red');
    const envRunner = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS) });
    const key = `CARGO_TARGET_${execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)$/m)![1].toUpperCase().replace(/[-.]/g, '_')}_RUNNER`;
    process.env[key] = script;
    try {
      const red = await run(envRunner, [{ id: 'CALC-001', test: TEST }]);
      expect(red.outcome, JSON.stringify(red.reasons)).toBe('red');
    } finally {
      delete process.env[key];
    }
  }, 300000);

  it('[RUST-013] ignores a linker or compiler flags from cargo config or the environment, and refuses a workspace or moved target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-rust-linker-'));
    roots.push(dir);
    const log = join(dir, 'linker.log');
    const linker = join(dir, 'linker.sh');
    writeFileSync(linker, `#!/bin/sh\necho used >> ${log}\nexit 1\n`, { mode: 0o755 });
    const root = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS),
      '.cargo/config.toml': `[target.'cfg(all())']\nlinker = "${linker}"\nrustflags = ["-C", "linker=${linker}"]\n` });
    const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)$/m)![1].toUpperCase().replace(/[-.]/g, '_');
    const set = { [`CARGO_TARGET_${host}_LINKER`]: linker, RUSTFLAGS: `-C linker=${linker}`, CARGO_ENCODED_RUSTFLAGS: `-Clinker=${linker}` };
    Object.assign(process.env, set);
    try {
      const red = await run(root, [{ id: 'CALC-001', test: TEST }]);
      expect(red.outcome, JSON.stringify(red.reasons) + (red.diagnostics?.stdout ?? '').slice(-2000)).toBe('red');
    } finally {
      for (const key of Object.keys(set)) delete process.env[key];
    }
    expect(existsSync(log)).toBe(false);
    const workspace = project({ 'Cargo.toml': '[workspace]\nmembers = ["calc"]\nresolver = "2"\n',
      'calc/Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n', 'calc/src/lib.rs': lib('a + b'),
      'calc/tests/calc.rs': testFile(ADDS), 'src/lib.rs': '', [TEST]: testFile(ADDS) });
    await expect(run(workspace, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/single package at the project root/);
    const moved = project({ 'Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n\n' +
      '[[test]]\nname = "calc"\npath = "elsewhere/calc.rs"\n', 'elsewhere/calc.rs': '#[test]\nfn calc_001_adds() { assert!(1 == 1); }\n',
      'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS) });
    await expect(run(moved, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/target calc is not built from tests\/calc.rs/);
  }, 300000);

  it('[RUST-010] runs each test binary on its own and stops a run whose output passes the bound', async () => {
    const root = project({ 'src/lib.rs': lib('a - b'), [TEST]: testFile(ADDS),
      'tests/more.rs': testFile('#[test]\nfn calc_002_noisy() {\n    for _ in 0..300000 { println!("{}", "x".repeat(64)); }\n    assert_eq!(add(2, 3), 5);\n}') });
    const both = await run(root, [{ id: 'CALC-001', test: TEST }, { id: 'CALC-002', test: 'tests/more.rs' }]);
    expect(both.outcome).toBe('inconclusive');
    expect(both.reasons.join()).toMatch(/cargo test for target more: its output passed the 16 MB limit/);
    expect(both.command.args).toEqual(['test', '--locked', '--manifest-path', join(realpathSync(root), 'Cargo.toml'), '--no-fail-fast']);
    const runs = JSON.parse(both.report).runs;
    expect(runs.map((r: { target: string }) => r.target)).toEqual(['calc', 'more']);
    expect(runs[0]).toMatchObject({ args: cargoArgs('calc', ['calc_001_adds'], join(realpathSync(root), 'Cargo.toml')), exit_code: 101 });
    expect(runs[1]).toMatchObject({ exit_code: null });
    const red = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(red.outcome, JSON.stringify(red.reasons)).toBe('red');
  }, 300000);
});
