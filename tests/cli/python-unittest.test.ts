import { afterEach, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
const roots: string[] = [];

function project(method: string) {
  const root = mkdtempSync(join(tmpdir(), 'orca-python-cli-'));
  roots.push(root);
  const change = join(root, 'openspec/changes/value-fix');
  mkdirSync(change, { recursive: true });
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: python-unittest\n');
  writeFileSync(join(root, 'source.py'), 'value = 1\n');
  writeFileSync(join(root, 'tests/test_value.py'), `import unittest\nclass ValueTest(unittest.TestCase):\n    def test_value(self):\n${method}\n`);
  writeFileSync(join(change, 'spec.md'), '# Value Specification\n## Requirements\n### Requirement: Value\nThe value MUST be correct.\n#### Scenario: Correct\n- **WHEN** the value is read\n- **THEN** it is one\n');
  writeFileSync(join(change, '.traceability.yaml'), 'scenarios:\n  - scenario: value-correct\n    test: tests/test_value.py\n    assertion: ValueTest.test_value\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
  return { root, change };
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('[python-cli-green] verify executes a real Python unittest and writes a GREEN receipt', () => {
  const { root, change } = project('        self.assertEqual(1 + 1, 2)');
  const run = spawnSync(process.execPath, [cli, 'verify', 'value-fix'], { cwd: root, encoding: 'utf8' });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
  expect(receipt.passed).toBe(true);
  expect(receipt.execution_verified).toBe(true);
  expect(receipt.execution.runner.framework).toBe('python-unittest');
  expect(receipt.execution.assertions[0].name).toBe('ValueTest.test_value');
}, 30000);

it('[python-cli-red] record-red records a genuine Python assertion failure', () => {
  const { root, change } = project('        self.assertEqual(1, 2)');
  const run = spawnSync(process.execPath, [cli, 'record-red', 'value-fix'], { cwd: root, encoding: 'utf8' });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  const receipt = JSON.parse(readFileSync(join(change, '.orca-red.json'), 'utf8'));
  expect(receipt.red_recorded).toBe(true);
  expect(receipt.execution.outcome).toBe('red');
  expect(receipt.execution_verified).toBe(false);
}, 30000);

it('[python-cli-inconclusive] record-red refuses a runtime error as RED', () => {
  const { root, change } = project('        raise RuntimeError("broken")');
  const run = spawnSync(process.execPath, [cli, 'record-red', 'value-fix'], { cwd: root, encoding: 'utf8' });
  expect(run.status, run.stdout + run.stderr).not.toBe(0);
  const receipt = JSON.parse(readFileSync(join(change, '.orca-red.json'), 'utf8'));
  expect(receipt.red_recorded).toBe(false);
  expect(receipt.execution.outcome).toBe('inconclusive');
}, 30000);

it('[python-cli-replay] verify refuses unsupported Python base/head replay', () => {
  const { root, change } = project('        self.assertEqual(1, 1)');
  const run = spawnSync(process.execPath, [cli, 'verify', 'value-fix', '--base', 'HEAD'], { cwd: root, encoding: 'utf8' });
  expect(run.status, run.stdout + run.stderr).not.toBe(0);
  const receipt = JSON.parse(readFileSync(join(change, '.orca-verify.json'), 'utf8'));
  expect(receipt.reasons.join(' ')).toMatch(/python-unittest.*unsupported|unsupported.*python-unittest/i);
}, 30000);
