import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

// Keep the real child process, but shorten only the Python runner's timeout so
// this test exercises an actual process timeout without waiting two minutes.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const spawnSync: typeof real.spawnSync = ((command: string, args: string[], options: object) => {
    if (args?.[0] === '-I' && args?.[1] === '-B') {
      return real.spawnSync(command, args, { ...options, timeout: 500 });
    }
    return real.spawnSync(command, args, options);
  }) as typeof real.spawnSync;
  return { ...real, spawnSync };
});

import { executeTests, validateExecutionReceipt } from '../../src/verify/execution.js';

it('leaves a real timed-out Python process inconclusive and refuses its receipt', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-python-timeout-'));
  try {
    const git = (args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'tests/test_timeout.py'), `import time\nimport unittest\nclass TimeoutTest(unittest.TestCase):\n    def test_wait(self):\n        time.sleep(3)\n        self.assertTrue(True)\n`);
    git(['init', '-q']);
    git(['add', '.']);
    git(['commit', '-qm', 'fixture']);
    mkdirSync(join(root, 'openspec'));
    writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: python-unittest\n');

    const receipt = executeTests(root, [{ id: 'timeout', test: 'tests/test_timeout.py', assertion: 'TimeoutTest.test_wait' }]);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.command.exit_code).toBeNull();
    expect(receipt.reasons.join('\n')).toMatch(/Runner failed:.*ETIMEDOUT/);
    expect(validateExecutionReceipt(root, receipt)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(process.platform === 'win32')('terminates a child ignoring SIGTERM at the deadline', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-python-sigterm-'));
  try {
    const git = (args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, '.gitignore'), 'timeout-ready\n');
    writeFileSync(join(root, 'tests/test_timeout.py'), `import signal\nimport time\nimport unittest\nclass TimeoutTest(unittest.TestCase):\n    def test_wait(self):\n        signal.signal(signal.SIGTERM, signal.SIG_IGN)\n        with open('timeout-ready', 'w') as ready:\n            ready.write('ready')\n        time.sleep(3)\n        self.assertTrue(True)\n`);
    git(['init', '-q']);
    git(['add', '.']);
    git(['commit', '-qm', 'fixture']);
    mkdirSync(join(root, 'openspec'));
    writeFileSync(join(root, 'openspec/config.yaml'), 'schema: spec-driven\ntdd:\n  framework: python-unittest\n');

    const started = performance.now();
    const receipt = executeTests(root, [{ id: 'timeout', test: 'tests/test_timeout.py', assertion: 'TimeoutTest.test_wait' }]);
    const elapsed = performance.now() - started;
    expect(existsSync(join(root, 'timeout-ready')), 'fixture installed the SIGTERM handler').toBe(true);
    expect(receipt.outcome).toBe('inconclusive');
    expect(receipt.reasons.join('\n')).toMatch(/Runner failed:.*ETIMEDOUT/);
    expect(elapsed, `SIGTERM-ignoring child returned in ${Math.round(elapsed)} ms`).toBeLessThan(2000);
    expect(validateExecutionReceipt(root, receipt)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
