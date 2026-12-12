import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { godotEvidence, godotProjectOf, gutVersion, linkedProjectEntries, summarizeGut } from '../../src/verify/godot.js';

/** CI downloads Godot and GUT and points these at them (see .github/workflows/verify.yml). */
const gutAddon = process.env.ORCA_TEST_GUT;
const hasGodot = (() => {
  if (!gutAddon || !existsSync(join(gutAddon, 'gut_cmdln.gd'))) return false;
  try { return /^4\./.test(execFileSync(process.env.ORCA_GODOT ?? 'godot', ['--headless', '--version'], { encoding: 'utf8' }).trim().split('\n').pop()!); }
  catch { return false; }
})();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const PROJECT = 'games/kit';
const TEST = `${PROJECT}/test/test_calc.gd`;
const CALC = (body: string) => `extends RefCounted\n\nstatic func add(a, b):\n\treturn ${body}\n`;
const gdTest = (body: string, head = '') => `extends GutTest\n\nconst Calc = preload("res://src/calc.gd")\n${head}\n${body}\n`;
const ADDS = 'func test_calc_001_adds():\n\tassert_eq(Calc.add(2, 3), 5)\n';

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}
const git = (root: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' });

/** A git repository holding one Godot project in games/kit, with GUT copied in when CI provided it. */
function project(files: Record<string, string>, withGut = true): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-godot-fixture-'));
  roots.push(root);
  write(root, { [`${PROJECT}/project.godot`]: 'config_version=5\n\n[application]\nconfig/name="orca-fixture"\n',
    [`${PROJECT}/src/calc.gd`]: CALC('a + b'), 'openspec/config.yaml': 'schema: spec-driven\ntdd:\n  framework: godot-gut\n', ...files });
  if (withGut && gutAddon) cpSync(gutAddon, join(root, PROJECT, 'addons/gut'), { recursive: true });
  git(root, ['init', '-q']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture']);
  return root;
}

const execution = () => import('../../src/verify/execution.js');
const run = async (root: string, selection: { id: string; test: string; assertion?: string }[]) =>
  (await execution()).executeTests(root, selection as never);

type Test = { status: string; passing?: string[]; failing?: string[]; pending?: string[] };
/** A GUT results dictionary as Orca's post-run hook writes it. */
function results(scripts: Record<string, Record<string, Test>>, errors: { test: string; type: string; code: string; handled: boolean }[] = [],
  scriptFailures: Record<string, number> = {}) {
  const all = Object.values(scripts).flatMap(s => Object.values(s));
  const full = (t: Test) => ({ passing: [], failing: [], pending: [], orphans: [], orphan_count: 0, time_taken: 0.001, ...t });
  return JSON.stringify({
    orca: { errors, no_test: '__no__test__' },
    test_scripts: {
      props: { tests: all.length, failures: all.filter(t => t.status === 'fail').length, passing: all.filter(t => t.status === 'pass').length,
        pending: all.filter(t => t.status === 'pending').length, risky: all.filter(t => t.status === 'no asserts').length, errors: 0, warnings: 0, orphans: 0, time: 0.1 },
      scripts: Object.fromEntries(Object.entries(scripts).map(([path, tests]) => [path, {
        props: { tests: Object.keys(tests).length, pending: 0, skipped: false,
          failures: scriptFailures[path] ?? Object.values(tests).reduce((n, t) => n + (t.failing?.length ?? 0), 0) },
        tests: Object.fromEntries(Object.entries(tests).map(([name, t]) => [name, full(t)])) }])),
    },
  });
}

describe('godot-gut report reading', () => {
  it('[GD-001] classes GUT results: a failed assert is a failure, an engine error after it is an error, no asserts is risky', () => {
    const report = JSON.parse(summarizeGut(results({ 'res://test/test_calc.gd': {
      test_calc_001_adds: { status: 'pass', passing: ['[5] expected to equal [5]:  '] },
      test_calc_002_fails: { status: 'fail', failing: ['[1] expected to equal [2]:  sum\n      at line 7'] },
      test_calc_003_crash: { status: 'fail', failing: ['[1] expected to equal [2]\n      at line 9', "Unexpected Errors:\n[1] <engine-2>Invalid call.\n      at line -1"] },
      test_calc_004_later: { status: 'pending', pending: ['later'] },
      test_calc_005_idle: { status: 'no asserts' },
    } })));
    expect(report.error).toBeUndefined();
    expect(report.outside).toEqual([]);
    expect(report.cases.map((c: { name: string; status: string; assertions: number }) => [c.name, c.status, c.assertions])).toEqual([
      ['test_calc_001_adds', 'passed', 1], ['test_calc_002_fails', 'failed', 1], ['test_calc_003_crash', 'error', 2],
      ['test_calc_004_later', 'skipped', 0], ['test_calc_005_idle', 'risky', 0]]);
    expect(report.cases[1].failures).toEqual(['AssertionError: GUT assert']);
    expect(report.cases[2].failures).toEqual(['AssertionError: GUT assert', 'Error: unexpected engine-2']);
    expect(JSON.stringify(report)).not.toContain('sum');
  });

  it('[GD-002] keeps errors raised outside a test and failed asserts in before_all, but not handled errors or warnings', () => {
    const report = JSON.parse(summarizeGut(results({ 'res://test/test_calc.gd': { test_calc_001_adds: { status: 'pass', passing: [''] } } }, [
      { test: '__no__test__', type: 'engine', code: "Invalid call. Nonexistent function 'bar' in base 'Nil'.", handled: false },
      { test: '__no__test__', type: 'push_error', code: 'checked by assert_push_error', handled: true },
      { test: '__no__test__', type: 'warning', code: 'careful', handled: false },
      { test: 'res://test/test_calc.gd:test_calc_001_adds', type: 'push_error', code: 'inside the test', handled: false },
    ], { 'res://test/test_calc.gd': 1 })));
    expect(report.outside).toEqual(['res://test/test_calc.gd: 1 failed assert(s) outside a test', '<engine> error outside a test']);
    expect(JSON.stringify(report)).not.toContain('Nonexistent');
    expect(summarizeGut(null)).toContain('GUT wrote no results for this run');
    expect(JSON.parse(summarizeGut('{"test_scripts":{}}')).error).toMatch(/orca|Required/i);
  });

  it('[GD-003] reads GREEN, assertion RED, an inner class by its exact name, and refuses errors, outside failures and bad totals', () => {
    const root = project({ [TEST]: gdTest(ADDS) }, false);
    const suite = 'res://test/test_calc.gd';
    const sel = [{ id: 'CALC-001', test: TEST }];
    const evidence = (json: string, exit: number | null, selection = sel) => godotEvidence(root, selection, summarizeGut(json), exit);

    const green = evidence(results({ [suite]: { test_calc_001_adds: { status: 'pass', passing: [''] }, other: { status: 'pending', pending: ['x'] } } }), 0);
    expect(green.reasons).toEqual([]);
    expect(green.outcome).toBe('green');
    expect(green.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'test_calc_001_adds', status: 'passed', failures: [] }]);

    const red = evidence(results({ [suite]: { test_calc_001_adds: { status: 'fail', failing: ['[1] expected to equal [5]'] } } }), 1);
    expect(red.outcome).toBe('red');

    const inner = evidence(results({ [`${suite}.TestAdd`]: { test_adds: { status: 'pass', passing: [''] } } }), 0,
      [{ id: 'CALC-001', test: TEST, assertion: 'TestAdd > test_adds' } as never]);
    expect(inner.outcome).toBe('green');
    expect(inner.assertions[0].name).toBe('TestAdd > test_adds');

    const crash = evidence(results({ [suite]: { test_calc_001_adds: { status: 'fail', failing: ['x', 'Unexpected Errors:\n[1] <engine-2>boom'] } } }), 1);
    expect(crash.outcome).toBe('inconclusive');
    const otherCrash = evidence(results({ [suite]: { test_calc_001_adds: { status: 'fail', failing: ['x'] }, other: { status: 'fail', failing: ['Unexpected Errors:\n[1] <push_error>y'] } } }), 1);
    expect(otherCrash.outcome).toBe('inconclusive');
    const setup = evidence(results({ [suite]: { test_calc_001_adds: { status: 'pass', passing: [''] } } },
      [{ test: '__no__test__', type: 'engine', code: 'before_each crashed', handled: false }]), 0);
    expect(setup.outcome).toBe('inconclusive');
    expect(setup.reasons.join()).toMatch(/after_all\): <engine> error outside a test/);
    const risky = evidence(results({ [suite]: { test_calc_001_adds: { status: 'no asserts' } } }), 0);
    expect(risky.outcome).toBe('inconclusive');
    const missing = evidence(results({ [suite]: { test_other: { status: 'pass', passing: [''] } } }), 0);
    expect(missing.reasons.join()).toMatch(/found 0/);
    const tampered = JSON.parse(summarizeGut(results({ [suite]: { test_calc_001_adds: { status: 'pass', passing: [''] } } })));
    tampered.totals.tests = 2;
    expect(godotEvidence(root, sel, JSON.stringify(tampered), 0).reasons).toContain('Reporter assertion totals are inconsistent');
    expect(evidence(results({ [suite]: { test_calc_001_adds: { status: 'pass', passing: [''] } } }), 1).outcome).toBe('inconclusive');
  });

  it('[GD-004] finds the nearest project.godot and needs GUT 9.6 or later', () => {
    const root = project({ [TEST]: gdTest(ADDS), 'loose.gd': 'extends Node\n' }, false);
    expect(godotProjectOf(root, TEST)).toBe(PROJECT);
    expect(() => godotProjectOf(root, 'loose.gd')).toThrow(/no project\.godot at or above/);
    expect(() => godotProjectOf(root, `${PROJECT}/project.godot`)).toThrow(/must be a \.gd file/);
    expect(gutVersion('[plugin]\nname="Gut"\nversion="9.6.1"\n')).toBe('9.6.1');
    expect(gutVersion('version="10.0.0"')).toBe('10.0.0');
    expect(() => gutVersion('version="9.5.0"')).toThrow(/GUT 9\.6 or later/);
    expect(() => gutVersion('name="Gut"')).toThrow(/found none/);
  });
});

describe('godot-gut hardening', () => {
  it('[GD-009] refuses a reported case whose status, assert count and failure kinds disagree', () => {
    const root = project({ [TEST]: gdTest(ADDS) }, false);
    const sel = [{ id: 'CALC-001', test: TEST }];
    const summary = JSON.parse(summarizeGut(results({ 'res://test/test_calc.gd': { test_calc_001_adds: { status: 'pass', passing: [''] } } })));
    expect(godotEvidence(root, sel, JSON.stringify(summary), 0).outcome).toBe('green');
    const tamper = (change: (c: Record<string, unknown>) => void, exit: number) => {
      const copy = structuredClone(summary);
      change(copy.cases[0]);
      return godotEvidence(root, sel, JSON.stringify(copy), exit);
    };
    const noAsserts = tamper(c => { c.assertions = 0; }, 0);
    expect(noAsserts.outcome).toBe('inconclusive');
    expect(noAsserts.reasons).toContain('A reported case is inconsistent with its status');
    expect(tamper(c => { c.failures = ['AssertionError: GUT assert']; }, 0).outcome).toBe('inconclusive');
    expect(tamper(c => { c.status = 'failed'; c.failures = ['Error: unexpected engine-2']; }, 1).outcome).toBe('inconclusive');
    expect(tamper(c => { c.status = 'failed'; c.failures = ['AssertionError: GUT assert', 'AssertionError: GUT assert']; }, 1).outcome).toBe('inconclusive');
    expect(tamper(c => { c.status = 'risky'; }, 0).outcome).toBe('inconclusive');
  });

  it('[GD-010] never copies text of malformed GUT output into the report', () => {
    const marker = 'synthetic-private-value-9b3e';
    const inputs = [`${marker} is not json`, `{"${marker}": `, JSON.stringify({ orca: { errors: marker, no_test: 'x' }, test_scripts: {} }),
      results({ [`user://${marker}.gd`]: { test_a: { status: 'pass', passing: [''] } } })];
    for (const input of inputs) {
      const report = summarizeGut(input);
      expect(report).not.toContain(marker);
      expect(JSON.parse(report).error).toMatch(/^GUT (results|reported a script outside res:\/\/$)/);
      expect(JSON.stringify(godotEvidence(project({ [TEST]: gdTest(ADDS) }, false), [{ id: 'CALC-001', test: TEST }], report, 0))).not.toContain(marker);
    }
    expect(godotEvidence(project({ [TEST]: gdTest(ADDS) }, false), [{ id: 'CALC-001', test: TEST }], `${marker}{`, 0).reasons.join()).not.toContain(marker);
  });

  it('[GD-012] reads a saved report only with exactly one GUT results file and one of the fixed error texts', () => {
    const marker = 'synthetic-private-value-71fa';
    const root = project({ [TEST]: gdTest(ADDS) }, false);
    const sel = [{ id: 'CALC-001', test: TEST }];
    const summary = JSON.parse(summarizeGut(results({ 'res://test/test_calc.gd': { test_calc_001_adds: { status: 'pass', passing: [''] } } })));
    expect(godotEvidence(root, sel, JSON.stringify(summary), 0).outcome).toBe('green');
    for (const reports of [0, 2]) {
      const evidence = godotEvidence(root, sel, JSON.stringify({ ...summary, reports }), 0);
      expect(evidence.outcome).toBe('inconclusive');
      expect(evidence.assertions).toEqual([]);
    }
    expect(godotEvidence(root, sel, JSON.stringify({ ...summary, reports: 0 }), 0).reasons)
      .toEqual(['Missing or invalid GUT report: the report holds no GUT results']);
    const forged = godotEvidence(root, sel, JSON.stringify({ ...summary, error: `${marker} quoted by a parser` }), 0);
    expect(forged.outcome).toBe('inconclusive');
    expect(JSON.stringify(forged)).not.toContain(marker);
    const fixed = godotEvidence(root, sel, summarizeGut(null), 0);
    expect(fixed.reasons).toEqual(['Missing or invalid GUT report: GUT wrote no results for this run']);
  });

  it('[GD-011] refuses a project that holds a symbolic link, including a linked addon folder, before Godot starts', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'orca-godot-outside-'));
    roots.push(outside);
    write(outside, { 'texture.txt': 'outside bytes\n', 'gut/gut_cmdln.gd': 'extends SceneTree\n', 'gut/plugin.cfg': 'version="9.6.1"\n' });
    const root = project({ [TEST]: gdTest(ADDS) }, false);
    symlinkSync(join(outside, 'texture.txt'), join(root, PROJECT, 'texture.txt'));
    mkdirSync(join(root, PROJECT, 'addons'), { recursive: true });
    symlinkSync(join(outside, 'gut'), join(root, PROJECT, 'addons/gut'), 'dir');
    symlinkSync(outside, join(root, PROJECT, '.godot'), 'dir');
    expect(linkedProjectEntries(join(root, PROJECT))).toEqual(['addons/gut', 'texture.txt']);
    const before = process.env.ORCA_GODOT;
    process.env.ORCA_GODOT = join(outside, 'not-godot');
    try {
      await expect(run(root, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/symbolic links.*addons\/gut, texture\.txt/);
    } finally {
      if (before === undefined) delete process.env.ORCA_GODOT; else process.env.ORCA_GODOT = before;
    }
  });
});

describe.skipIf(!hasGodot)('godot-gut runner', () => {
  it('[GD-005] runs a passing GUT test to GREEN, binds Godot and GUT, ignores .gutconfig.json and leaves the project untouched', async () => {
    const root = project({ [TEST]: gdTest(`${ADDS}\nfunc test_other():\n\tassert_true(true)\n`),
      [`${PROJECT}/.gutconfig.json`]: JSON.stringify({ pre_run_script: 'res://hook.gd' }),
      [`${PROJECT}/hook.gd`]: 'extends GutHookScript\n\nfunc run():\n\tabort()\n' });
    const receipt = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons) + (receipt.diagnostics?.stdout ?? '').slice(-3000)).toBe('green');
    expect(receipt.runner.framework).toBe('godot-gut');
    expect(receipt.runner.version).toMatch(/^Godot 4\.[\s\S]*\nGUT 9\.\d+\.\d+ sha256:[0-9a-f]{64}$/);
    expect(receipt.assertions).toEqual([{ id: 'CALC-001', test: TEST, name: 'test_calc_001_adds', status: 'passed', failures: [] }]);
    expect(receipt.command.args).toContain('-gconfig=');
    expect(receipt.command.args.some(a => a === '-gtest=res://test/test_calc.gd')).toBe(true);
    expect((await execution()).validateExecutionReceipt(root, receipt)).toBe(true);
    expect(existsSync(join(root, PROJECT, '.godot'))).toBe(false);
    expect(git(root, ['status', '--porcelain'])).toBe('');
  }, 300000);

  it('[GD-006] records a failed assert as RED, and a runtime error, an error in before_each or a parse error as inconclusive', async () => {
    const marker = 'synthetic-private-value-4c2d';
    const wrong = project({ [`${PROJECT}/src/calc.gd`]: CALC('a - b'), [TEST]: gdTest(ADDS) });
    const red = await run(wrong, [{ id: 'CALC-001', test: TEST }]);
    expect(red.outcome, JSON.stringify(red.reasons) + (red.diagnostics?.stdout ?? '').slice(-3000)).toBe('red');
    expect(red.assertions[0]).toMatchObject({ status: 'failed', failures: ['AssertionError: GUT assert'] });
    expect((await execution()).validateExecutionReceipt(wrong, red)).toBe(true);

    const crash = project({ [TEST]: gdTest(`func test_calc_001_adds():\n\tprint("${marker}")\n\tassert_eq(Calc.add(2, 3), 5)\n\tvar x = null\n\tx.missing()\n`) });
    const error = await run(crash, [{ id: 'CALC-001', test: TEST }]);
    expect(error.outcome).toBe('inconclusive');
    expect(error.assertions[0]).toMatchObject({ status: 'error', failures: ['Error: unexpected engine-2'] });
    expect(JSON.stringify(error)).not.toContain(marker);

    const setup = project({ [TEST]: gdTest(ADDS, 'func before_each():\n\tvar x = null\n\tx.missing()\n') });
    const before = await run(setup, [{ id: 'CALC-001', test: TEST }]);
    expect(before.outcome).toBe('inconclusive');
    expect(before.reasons.join()).toMatch(/outside a test/);

    const broken = project({ [TEST]: 'extends GutTest\nfunc test_calc_001_adds(:\n\tpass\n' });
    const parse = await run(broken, [{ id: 'CALC-001', test: TEST }]);
    expect(parse.outcome).toBe('inconclusive');
  }, 600000);

  it('[GD-007] keeps a test with no asserts or a pending test inconclusive, and a project without GUT is refused', async () => {
    const root = project({ [TEST]: gdTest('func test_calc_001_adds():\n\tCalc.add(2, 3)\n\nfunc test_calc_002_later():\n\tpending("later")\n') });
    const idle = await run(root, [{ id: 'CALC-001', test: TEST }]);
    expect(idle.outcome).toBe('inconclusive');
    expect(idle.assertions[0]).toMatchObject({ status: 'risky' });
    const later = await run(root, [{ id: 'CALC-002', test: TEST }]);
    expect(later.outcome).toBe('inconclusive');
    const bare = project({ [TEST]: gdTest(ADDS) }, false);
    await expect(run(bare, [{ id: 'CALC-001', test: TEST }])).rejects.toThrow(/needs GUT installed in the project/);
  }, 600000);

  it('[GD-008] replays a regression test RED at base and GREEN now', async () => {
    const root = project({ [`${PROJECT}/src/calc.gd`]: CALC('a - b'), [TEST]: gdTest('func test_other():\n\tassert_true(true)\n') });
    write(root, { [`${PROJECT}/src/calc.gd`]: CALC('a + b'), [TEST]: gdTest(ADDS) });
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'fix']);
    const { replayTests } = await import('../../src/verify/replay.js');
    const replay = replayTests(root, 'HEAD~1', [{ id: 'CALC-001', test: TEST }]);
    expect(replay.reasons).toEqual([]);
    expect(replay.passed).toBe(true);
    expect(replay.base.outcome).toBe('red');
    expect(replay.head.outcome).toBe('green');
    expect(replay.setup.dependency_root).toBe('godot-project-addons');
  }, 600000);
});
