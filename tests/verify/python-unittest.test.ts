import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { executeTests, hashBytes, validateExecutionReceipt } from '../../src/verify/execution.js';
import { checkChangeEvidence, readTestContract } from '../../src/verify/change.js';
import { replayTests } from '../../src/verify/replay.js';

const roots: string[] = [];
const testFile = 'tests/test_value.py';
const selection = [{ id: 'value-correct', test: testFile }];

function project(body: string): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-python-unittest-'));
  roots.push(root);
  mkdirSync(dirname(join(root, testFile)), { recursive: true });
  writeFileSync(join(root, 'source.py'), 'value = 1\n');
  writeFileSync(join(root, testFile), `import unittest\n${body}\n`);
  const git = (args: string[]) => execFileSync('git',
    ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
  git(['init', '-q']);
  git(['add', '.']);
  git(['commit', '-qm', 'fixture']);
  mkdirSync(join(root, 'openspec'));
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: python-unittest\n');
  return root;
}

function testCase(method: string): string {
  return `class ValueTest(unittest.TestCase):\n    def test_value(self):\n        """[value-correct]"""\n${method}\n`;
}

function contract(root: string) {
  const dir = join(root, 'openspec/changes/value-change');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spec.md'), '# Value Specification\n\n## Requirements\n\n### Requirement: Value\nThe value MUST be correct.\n\n#### Scenario: Correct\n- **WHEN** the value is read\n- **THEN** it is one\n');
  writeFileSync(join(dir, '.traceability.yaml'), `scenarios:\n  - scenario: value-correct\n    test: ${testFile}\n`);
  const mapped = readTestContract(root, dir, 'value-change');
  const execution = executeTests(root, mapped.selection);
  writeFileSync(join(dir, '.orca-verify.json'), JSON.stringify({ version: 1, mode: 'executable',
    change: 'value-change', passed: true, execution_verified: true, inputs: mapped.inputs, execution, replay: null }));
  return { dir, mapped, execution };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Python unittest executable evidence', () => {
  it('[python-runner-passing-assertion] observes a real passing unittest assertion', () => {
    const root = project(testCase('        self.assertEqual(1 + 1, 2)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(receipt.runner).toMatchObject({ framework: 'python-unittest', node_version: process.version });
    expect(receipt.runner.entry).toMatch(/^\//);
    expect(receipt.runner.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.runner.version).toMatch(/Python 3\./);
    expect(receipt.command.exit_code).toBe(0);
    expect(validateExecutionReceipt(root, receipt)).toBe(true);
  }, 30000);

  it('[python-runner-assertion-failure] records RED from a failing unittest helper', () => {
    const root = project(testCase('        self.assertEqual(1, 2)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(receipt.command.exit_code).toBe(1);
    expect(receipt.assertions[0].failures[0]).toMatch(/^AssertionError\b/);
    expect(validateExecutionReceipt(root, receipt)).toBe(true);
  }, 30000);

  it('[python-runner-passing-assertion] supports an explicit class and method selector', () => {
    const root = project(testCase('        self.assertTrue(True)'));
    const receipt = executeTests(root, [{ ...selection[0], assertion: 'ValueTest.test_value' }]);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(receipt.assertions[0].name).toBe('ValueTest.test_value');
  }, 30000);

  it('[python-runner-passing-assertion] resolves imports beside a selected test file', () => {
    const root = project(testCase('        import sibling_helper\n        self.assertEqual(sibling_helper.value, 1)'));
    writeFileSync(join(root, 'tests/sibling_helper.py'), 'value = 1\n');
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
  }, 30000);

  it('[python-runner-passing-assertion] loads a test module defining a dataclass with a string annotation', () => {
    const body = 'from dataclasses import dataclass\n@dataclass\nclass Value:\n    number: "int"\n' +
      testCase('        self.assertEqual(Value(3).number, 3)');
    const root = project(body);
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(validateExecutionReceipt(root, receipt)).toBe(true);
  }, 30000);

  it('[python-runner-passing-assertion] accepts successful subtests that actually assert', () => {
    const root = project(testCase('        for value in (1, 2):\n            with self.subTest(value=value):\n                self.assertGreater(value, 0)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(validateExecutionReceipt(root, receipt)).toBe(true);
  }, 30000);

  it('[python-runner-assertion-failure] records a real assertion failure inside a subtest', () => {
    const root = project(testCase('        for value in (1, 0):\n            with self.subTest(value=value):\n                self.assertGreater(value, 0)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('red');
    expect(validateExecutionReceipt(root, receipt)).toBe(true);
  }, 30000);

  it.each([
    ['runtime error', testCase('        raise RuntimeError("broken")')],
    ['bare assertion', testCase('        assert True')],
    ['manually raised AssertionError', testCase('        raise AssertionError("not a helper")')],
    ['empty method', testCase('        pass')],
    ['unused assertion context', testCase('        self.assertRaises(ValueError)')],
    ['unused warning context', testCase('        self.assertWarns(UserWarning)')],
    ['runtime error in a subtest', testCase('        with self.subTest(value=1):\n            raise RuntimeError("broken")')],
    ['skipped subtest', testCase('        with self.subTest(value=1):\n            self.skipTest("later")')],
    ['used assertion context whose exit is not yet instrumented', testCase('        with self.assertRaises(ValueError):\n            raise ValueError("expected")')],
    ['skipped method', `class ValueTest(unittest.TestCase):\n    @unittest.skip("later")\n    def test_value(self):\n        """[value-correct]"""\n        self.assertTrue(True)`],
    ['setup failure', `class ValueTest(unittest.TestCase):\n    def setUp(self):\n        self.assertEqual(1, 2)\n    def test_value(self):\n        """[value-correct]"""\n        self.assertTrue(True)`],
    ['teardown failure', `class ValueTest(unittest.TestCase):\n    def tearDown(self):\n        self.assertEqual(1, 2)\n    def test_value(self):\n        """[value-correct]"""\n        self.assertTrue(True)`],
    ['swallowed assertion failure', testCase('        try:\n            self.assertEqual(1, 2)\n        except AssertionError:\n            pass')],
    ['import failure', `import nonexistent_orca_fixture\n${testCase('        self.assertTrue(True)')}`],
    ['missing marker', `class ValueTest(unittest.TestCase):\n    def test_value(self):\n        self.assertTrue(True)`],
    ['duplicate marker', `${testCase('        self.assertTrue(True)')}\nclass OtherTest(unittest.TestCase):\n    def test_other(self):\n        """[value-correct]"""\n        self.assertTrue(True)`],
    ['unproven overridden helper', `class ValueTest(unittest.TestCase):\n    def assertTrue(self, value):\n        pass\n    def test_value(self):\n        """[value-correct]"""\n        self.assertTrue(False)`],
    ['overridden fail used by another helper', `class ValueTest(unittest.TestCase):\n    def fail(self, message=None):\n        pass\n    def test_value(self):\n        """[value-correct]"""\n        self.assertEqual(1, 2)`],
  ])('[python-runner-uncertain-result] leaves %s inconclusive', (_name, body) => {
    const root = project(body);
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('inconclusive');
    expect(validateExecutionReceipt(root, receipt)).toBe(false);
  }, 30000);

  it.each([
    ['class setup error', 'class BadTest(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls):\n        raise RuntimeError("class setup failed")\n    def test_bad(self):\n        self.assertTrue(True)\n', 'fixture error: RuntimeError: class setup failed'],
    ['class setup skip', 'class BadTest(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls):\n        raise unittest.SkipTest("class setup skipped")\n    def test_bad(self):\n        self.assertTrue(True)\n', 'fixture skipped: class setup skipped'],
    ['class teardown error', 'class BadTest(unittest.TestCase):\n    @classmethod\n    def tearDownClass(cls):\n        raise RuntimeError("class teardown failed")\n    def test_bad(self):\n        self.assertTrue(True)\n', 'fixture error: RuntimeError: class teardown failed'],
    ['module teardown error', 'def tearDownModule():\n    raise RuntimeError("module teardown failed")\n', 'fixture error: RuntimeError: module teardown failed'],
  ])('[python-runner-uncertain-result] preserves fixture errors and other results: %s', (_name, prefix, diagnostic) => {
    const root = project(prefix + testCase('        self.assertTrue(True)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.report, `${receipt.reasons.join('; ')}\n${receipt.command.stderr}`).not.toBe('');
    const report = JSON.parse(receipt.report);
    expect(report.errors).toContain(diagnostic);
    expect(report.cases).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'ValueTest.test_value', status: 'passed' })]));
    expect(receipt.reasons.join('\n')).toContain(diagnostic);
    expect(validateExecutionReceipt(root, receipt)).toBe(false);
  }, 30000);

  it.each([
    ['module setup error', 'raise RuntimeError("module setup failed")', 'fixture error: RuntimeError: module setup failed'],
    ['module setup skip', 'raise unittest.SkipTest("module setup skipped")', 'fixture skipped: module setup skipped'],
  ])('[python-runner-uncertain-result] reports fixture setup without executed cases: %s', (_name, statement, diagnostic) => {
    const root = project(`def setUpModule():\n    ${statement}\n${testCase('        self.assertTrue(True)')}`);
    const receipt = executeTests(root, selection);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.report, `${receipt.reasons.join('; ')}\n${receipt.command.stderr}`).not.toBe('');
    const report = JSON.parse(receipt.report);
    expect(report.errors).toContain(diagnostic);
    expect(report.cases).toEqual([]);
    expect(receipt.reasons.join('\n')).toContain(diagnostic);
    expect(validateExecutionReceipt(root, receipt)).toBe(false);
  }, 30000);

  it('[evidence-binding-changed-or-malformed-evidence] rejects a modified structured report and assertion list', () => {
    const root = project(testCase('        self.assertTrue(True)'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
    expect(validateExecutionReceipt(root, { ...receipt, report: '{}' })).toBe(false);
    expect(validateExecutionReceipt(root, { ...receipt, report: '{}', report_sha256: hashBytes('{}') })).toBe(false);
    expect(validateExecutionReceipt(root, { ...receipt, assertions: [] })).toBe(false);
  }, 30000);

  it('[evidence-binding-changed-or-malformed-evidence] marks a run that changes source inconclusive', () => {
    const root = project(testCase('        self.assertTrue(True)\n        with open("source.py", "w") as file:\n            file.write("value = 2\\n")'));
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('inconclusive');
    expect(receipt.reasons.join('\n')).toContain('Execution inputs changed');
  }, 30000);

  it('[evidence-binding-fresh-acceptance] accepts a fresh Python receipt and reruns its selected test', () => {
    const root = project(testCase('        self.assertEqual(1, 1)'));
    const { dir, execution } = contract(root);
    expect(execution.outcome, JSON.stringify(execution.reasons)).toBe('green');
    expect(checkChangeEvidence(root, dir, 'value-change')).toEqual({ valid: true, reasons: [] });
  }, 30000);

  it('[evidence-binding-fresh-acceptance] refuses an unavailable interpreter during acceptance', () => {
    const root = project(testCase('        self.assertEqual(1, 1)'));
    const { dir, execution } = contract(root);
    expect(execution.outcome).toBe('green');
    const previous = process.env.ORCA_PYTHON;
    try {
      process.env.ORCA_PYTHON = join(root, 'missing-python');
      expect(checkChangeEvidence(root, dir, 'value-change', { execute: false }).valid).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ORCA_PYTHON;
      else process.env.ORCA_PYTHON = previous;
    }
  }, 30000);

  it('[evidence-binding-fresh-acceptance] runs inside the selected venv and refuses a receipt from another venv on the same interpreter', () => {
    const venvs = mkdtempSync(join(tmpdir(), 'orca-python-venvs-'));
    roots.push(venvs);
    const make = (name: string) => {
      const dir = join(venvs, name);
      execFileSync('python3', ['-m', 'venv', '--without-pip', dir]);
      const python = join(dir, 'bin/python3');
      const purelib = execFileSync(python, ['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'], { encoding: 'utf8' }).trim();
      return { dir, python, purelib };
    };
    const a = make('a');
    const b = make('b');
    writeFileSync(join(a.purelib, 'orca_marker.py'), 'value = 1\n');
    const root = project(testCase('        import orca_marker\n        self.assertEqual(orca_marker.value, 1)'));
    const previous = process.env.ORCA_PYTHON;
    try {
      process.env.ORCA_PYTHON = a.python;
      const { dir, execution } = contract(root);
      expect(execution.outcome, JSON.stringify(execution.reasons) + execution.command.stderr).toBe('green');
      expect(execution.runner.entry).toBe(a.python);
      expect(execution.runner.version).toContain(`prefix=${a.dir}`);
      expect(checkChangeEvidence(root, dir, 'value-change', { execute: false }).valid).toBe(true);
      process.env.ORCA_PYTHON = b.python;
      const switched = checkChangeEvidence(root, dir, 'value-change', { execute: false });
      expect(switched.valid).toBe(false);
      expect(switched.reasons.join()).toMatch(/Runner binding changed/);
    } finally {
      if (previous === undefined) delete process.env.ORCA_PYTHON;
      else process.env.ORCA_PYTHON = previous;
    }
  }, 60000);

  it('[evidence-binding-changed-or-malformed-evidence] runs the hashed source even when a stale bytecode cache would be accepted', () => {
    const root = project(testCase('        import source\n        self.assertEqual(source.value, 1)'));
    writeFileSync(join(root, '.gitignore'), '__pycache__/\n');
    const sourcePath = join(root, 'source.py');
    const stamp = new Date('2026-01-01T00:00:00Z');
    writeFileSync(sourcePath, 'value = 2\n');
    utimesSync(sourcePath, stamp, stamp);
    execFileSync('python3', ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], doraise=True)', sourcePath]);
    writeFileSync(sourcePath, 'value = 1\n');
    utimesSync(sourcePath, stamp, stamp);
    // The stale cache matches the source's size and mtime, so a plain import would load value = 2.
    expect(execFileSync('python3', ['-c', 'import source; print(source.value)'], { cwd: root, encoding: 'utf8' }).trim()).toBe('2');
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'add', '.gitignore'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'ignore caches'], { cwd: root });
    const receipt = executeTests(root, selection);
    expect(receipt.outcome, JSON.stringify(receipt.reasons)).toBe('green');
  }, 30000);

  it('[evidence-binding-changed-or-malformed-evidence] is inconclusive when the interpreter does not use the isolated bytecode cache', () => {
    const root = project(testCase('        self.assertEqual(1, 1)'));
    const bin = mkdtempSync(join(tmpdir(), 'orca-python-wrapper-'));
    roots.push(bin);
    const real = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    // Starts the real interpreter but drops "-X pycache_prefix=...", as an interpreter that ignored it would.
    const wrapper = join(bin, 'python3');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'for a; do shift; if [ "$skip" = 1 ]; then skip=0; continue; fi',
      '  if [ "$a" = "-X" ]; then skip=1; continue; fi; set -- "$@" "$a"; done',
      `exec ${real} "$@"`,
    ].join('\n') + '\n', { mode: 0o755 });
    const previous = process.env.ORCA_PYTHON;
    try {
      process.env.ORCA_PYTHON = wrapper;
      const receipt = executeTests(root, selection);
      expect(receipt.outcome).toBe('inconclusive');
      expect(receipt.reasons.join()).toMatch(/unsupported interpreter: Python 3\.8\+ with the isolated pycache_prefix/);
    } finally {
      if (previous === undefined) delete process.env.ORCA_PYTHON;
      else process.env.ORCA_PYTHON = previous;
    }
  }, 30000);

  it('[evidence-binding-fresh-acceptance] refuses an interpreter older than Python 3.8 before running tests', () => {
    const root = project(testCase('        self.assertEqual(1, 1)'));
    const bin = mkdtempSync(join(tmpdir(), 'orca-python-old-'));
    roots.push(bin);
    const old = join(bin, 'python3');
    writeFileSync(old, '#!/bin/sh\necho "Python 3.7.17"\necho "prefix=/opt/python3.7"\n', { mode: 0o755 });
    const previous = process.env.ORCA_PYTHON;
    try {
      process.env.ORCA_PYTHON = old;
      expect(() => executeTests(root, selection)).toThrow(/requires Python 3\.8 or newer/);
    } finally {
      if (previous === undefined) delete process.env.ORCA_PYTHON;
      else process.env.ORCA_PYTHON = previous;
    }
  });

  it('[python-runner-assertion-failure] does not count a bare assert after a swallowed helper failure as RED', () => {
    const root = project(testCase([
      '        try:',
      '            self.assertEqual(1, 2)',
      '        except AssertionError:',
      '            pass',
      '        assert False, "bare assert"',
    ].join('\n')));
    for (let i = 0; i < 3; i++) {
      const receipt = executeTests(root, selection);
      expect(receipt.outcome).toBe('inconclusive');
      expect(receipt.assertions[0]?.status).toBe('unverified');
    }
  }, 30000);

  it('[workflow-boundaries-unsupported-replay] explicitly refuses Python replay before preparing a checkout', () => {
    const root = project(testCase('        self.assertTrue(True)'));
    expect(() => replayTests(root, 'HEAD', selection)).toThrow(/python-unittest.*unsupported|unsupported.*python-unittest/i);
  }, 30000);

  it('[workflow-boundaries-unsupported-property] explicitly refuses Python property evidence', () => {
    const root = project(testCase('        self.assertTrue(True)'));
    expect(() => executeTests(root, [{ ...selection[0], property: { runs: 1, maxDiscardRatio: 0, generators: [], corpus: 'corpus.json' } }]))
      .toThrow(/property.*not supported/i);
  }, 30000);
});
