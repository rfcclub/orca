import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkChangeEvidence, readTestContract } from '../../src/verify/change.js';
import { executeTests, validateExecutionReceipt, type ExecutionReceipt } from '../../src/verify/execution.js';
import { replayTests } from '../../src/verify/replay.js';

const roots: string[] = [];
const selected = [{ id: 'value-correct', test: 'tests/test_value.py' }];

function project(method: string): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-python-contract-'));
  roots.push(root);
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'source.py'), 'value = 1\n');
  writeFileSync(join(root, 'tests/test_value.py'), `import unittest\nclass ValueTest(unittest.TestCase):\n    def test_value(self):\n        """[value-correct]"""\n${method}\n`);
  const git = (args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
  git(['init', '-q']);
  git(['add', '.']);
  git(['commit', '-qm', 'fixture']);
  mkdirSync(join(root, 'openspec'));
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: python-unittest\n');
  return root;
}

// Failure to provide the configured runner is itself a failure of this public contract.
function run(root: string): ExecutionReceipt {
  let receipt: ExecutionReceipt | undefined;
  expect(() => { receipt = executeTests(root, selected); }).not.toThrow();
  expect(receipt).toBeDefined();
  return receipt!;
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('[python-runner-passing-assertion] runs a passing Python assertion', () => {
  expect(run(project('        self.assertEqual(1, 1)')).outcome).toBe('green');
}, 30000);

it('[python-runner-assertion-failure] identifies a failed Python assertion', () => {
  expect(run(project('        self.assertEqual(1, 2)')).outcome).toBe('red');
}, 30000);

it('[python-runner-uncertain-result] refuses a method with no executed assertion', () => {
  expect(run(project('        self.assertRaises(ValueError)')).outcome).toBe('inconclusive');
}, 30000);

it('[evidence-binding-changed-or-malformed-evidence] rejects a changed report', () => {
  const root = project('        self.assertEqual(1, 1)');
  const receipt = run(root);
  expect(receipt.outcome).toBe('green');
  expect(validateExecutionReceipt(root, { ...receipt, report: '{}' })).toBe(false);
}, 30000);

it('[evidence-binding-fresh-acceptance] rechecks the Python interpreter and test', () => {
  const root = project('        self.assertEqual(1, 1)');
  const change = join(root, 'openspec/changes/value-change');
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, 'spec.md'), '# Value\n## Requirements\n### Requirement: Value\nThe value MUST be correct.\n#### Scenario: Correct\n- **WHEN** it is read\n- **THEN** it is one\n');
  writeFileSync(join(change, '.traceability.yaml'), 'scenarios:\n  - scenario: value-correct\n    test: tests/test_value.py\n');
  const contract = readTestContract(root, change, 'value-change');
  const execution = run(root);
  writeFileSync(join(change, '.orca-verify.json'), JSON.stringify({ version: 1, mode: 'executable',
    change: 'value-change', passed: true, execution_verified: true, inputs: contract.inputs, execution, replay: null }));
  expect(checkChangeEvidence(root, change, 'value-change')).toEqual({ valid: true, reasons: [] });
}, 30000);

it('[workflow-boundaries-unsupported-replay] explains that Python replay is unsupported', () => {
  const root = project('        self.assertEqual(1, 1)');
  expect(() => replayTests(root, 'HEAD', selected)).toThrow(/python-unittest.*unsupported|unsupported.*python-unittest/i);
}, 30000);

it('[workflow-boundaries-unsupported-property] refuses Python property evidence', () => {
  const root = project('        self.assertEqual(1, 1)');
  expect(() => executeTests(root, [{ ...selected[0], property: { runs: 1, maxDiscardRatio: 0, generators: [], corpus: 'corpus.json' } }]))
    .toThrow(/property.*not supported/i);
}, 30000);

it('[existing-runners-existing-runner-preservation] still executes Bun and Vitest', () => {
  const root = project('        self.assertTrue(True)');
  const test = 'tests/value.test.js';
  writeFileSync(join(root, 'openspec/config.yaml'), 'tdd:\n  framework: bun\n');
  writeFileSync(join(root, test), "import {test, expect} from 'bun:test'; test('[value-correct] v', () => expect(1).toBe(1));\n");
  const bun = executeTests(root, [{ id: 'value-correct', test }]);
  expect(bun.outcome, JSON.stringify(bun.reasons)).toBe('green');
  writeFileSync(join(root, 'openspec/config.yaml'), 'tdd:\n  framework: vitest\n');
  writeFileSync(join(root, test), "import {it, expect} from 'vitest'; it('[value-correct] v', () => expect(1).toBe(1));\n");
  symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir');
  const vitest = executeTests(root, [{ id: 'value-correct', test }]);
  expect(vitest.outcome, JSON.stringify(vitest.reasons)).toBe('green');
}, 30000);
