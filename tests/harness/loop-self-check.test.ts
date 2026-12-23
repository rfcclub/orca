import { describe, expect, it } from 'vitest';
import { Seal } from 'seal-gate';
import { formatSelfCheckEvidenceOutput, type SelfCheckGreenReceipt } from '../../src/cli/commands/loop.js';

const SIMPLE_DIFF = [
  'diff --git a/src/a.js b/src/a.js',
  'index 1111111..2222222 100644',
  '--- a/src/a.js',
  '+++ b/src/a.js',
  '@@ -1 +1 @@',
  '-export const value = 0;',
  '+export const value = 2;',
].join('\n');

function makeReceipt(
  overrides: Partial<SelfCheckGreenReceipt> & { reportObj: Record<string, unknown> },
): SelfCheckGreenReceipt {
  const { reportObj, ...rest } = overrides;
  return {
    outcome: 'green',
    report: JSON.stringify(reportObj),
    report_sha256: 'a'.repeat(64),
    command: { executable: 'node', args: ['node_modules/vitest/vitest.mjs', 'run'], exit_code: 0 },
    ...rest,
  };
}

async function reviewWithSeal(receipt: SelfCheckGreenReceipt) {
  const output = formatSelfCheckEvidenceOutput(receipt);
  const verdict = await Seal.review({
    artifact_type: 'code_diff',
    spec: null,
    output: SIMPLE_DIFF,
    risk_hint: null,
    evidence: {
      test_log: '',
      build_log: '',
      diff: SIMPLE_DIFF,
      references: [
        {
          type: 'command',
          command: [receipt.command.executable, ...receipt.command.args].join(' '),
          exit_code: receipt.command.exit_code ?? 1,
          output,
        },
      ],
    },
  });
  return { output, verdict };
}

describe('formatSelfCheckEvidenceOutput with Seal', () => {
  it('emits passing summary counts so a real GREEN receipt passes TW201', async () => {
    const receipt = makeReceipt({
      reportObj: {
        success: true,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 0,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).toContain('1 passed, 0 failed (1 total).');
    expect(verdict.blocking_issues.filter(i => i.rule_id === 'TW201')).toEqual([]);
    expect(verdict.verdict).toBe('PASS');
  });

  it('includes skipped count when at least one assertion passed and none failed', async () => {
    const receipt = makeReceipt({
      reportObj: {
        success: true,
        numTotalTests: 3,
        numPassedTests: 2,
        numFailedTests: 0,
        numPendingTests: 1,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [
              { fullName: '[T1] one', status: 'passed', failureMessages: [] },
              { fullName: '[T1] two', status: 'passed', failureMessages: [] },
              { fullName: '[T1] legacy', status: 'skipped', failureMessages: [] },
            ],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).toContain('2 passed, 0 failed (3 total, 1 skipped).');
    expect(verdict.verdict).toBe('PASS');
  });

  it('does not emit passing counts for zero-test reports and stays non-PASS', async () => {
    const receipt = makeReceipt({
      outcome: 'inconclusive',
      reportObj: {
        success: true,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        numPendingTests: 0,
        testResults: [],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).not.toMatch(/\d+ passed/);
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts for all-skipped reports and stays non-PASS', async () => {
    const receipt = makeReceipt({
      outcome: 'inconclusive',
      reportObj: {
        success: true,
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 0,
        numPendingTests: 1,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'skipped',
            message: '',
            assertionResults: [{ fullName: '[T1] skipped', status: 'skipped', failureMessages: [] }],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).not.toMatch(/\d+ passed/);
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts for failing reports and stays non-PASS', async () => {
    const receipt = makeReceipt({
      outcome: 'red',
      command: { executable: 'node', args: ['node_modules/vitest/vitest.mjs', 'run'], exit_code: 1 },
      reportObj: {
        success: false,
        numTotalTests: 2,
        numPassedTests: 1,
        numFailedTests: 1,
        numPendingTests: 0,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'failed',
            message: '',
            assertionResults: [
              { fullName: '[T1] ok', status: 'passed', failureMessages: [] },
              { fullName: '[T1] bad', status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2'] },
            ],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).not.toMatch(/\d+ passed/);
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts when reporter totals disagree with assertionResults', async () => {
    const receipt = makeReceipt({
      reportObj: {
        success: true,
        numTotalTests: 2,
        numPassedTests: 2,
        numFailedTests: 0,
        numPendingTests: 0,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).not.toMatch(/\d+ passed/);
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts when report.success is false', async () => {
    const receipt = makeReceipt({
      reportObj: {
        success: false,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 0,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
          },
        ],
      },
    });
    const { output, verdict } = await reviewWithSeal(receipt);
    expect(output).not.toMatch(/\d+ passed/);
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts when exit_code is non-zero or outcome is not green', async () => {
    const reportObj = {
      success: true,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: 'tests/a.test.js',
          status: 'passed',
          message: '',
          assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
        },
      ],
    };
    const badExit = await reviewWithSeal(makeReceipt({
      command: { executable: 'node', args: ['node_modules/vitest/vitest.mjs', 'run'], exit_code: 1 },
      reportObj,
    }));
    expect(badExit.output).not.toMatch(/\d+ passed/);
    expect(badExit.verdict.verdict).toBe('REVISE');
    expect(badExit.verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);

    const badOutcome = await reviewWithSeal(makeReceipt({ outcome: 'inconclusive', reportObj }));
    expect(badOutcome.output).not.toMatch(/\d+ passed/);
    expect(badOutcome.verdict.verdict).toBe('REVISE');
    expect(badOutcome.verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);
  });

  it('does not emit passing counts when numPendingTests or numTodoTests disagrees with assertionResults (#111)', async () => {
    const mismatchPending = await reviewWithSeal(makeReceipt({
      reportObj: {
        success: true,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 5,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
          },
        ],
      },
    }));
    expect(mismatchPending.output).not.toMatch(/\d+ passed/);
    expect(mismatchPending.verdict.verdict).toBe('REVISE');
    expect(mismatchPending.verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);

    const mismatchTodo = await reviewWithSeal(makeReceipt({
      reportObj: {
        success: true,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 2,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [{ fullName: '[T1]', status: 'passed', failureMessages: [] }],
          },
        ],
      },
    }));
    expect(mismatchTodo.output).not.toMatch(/\d+ passed/);
    expect(mismatchTodo.verdict.verdict).toBe('REVISE');
    expect(mismatchTodo.verdict.deterministic_findings.some(i => i.rule_id === 'TW201')).toBe(true);

    const validTodo = await reviewWithSeal(makeReceipt({
      reportObj: {
        success: true,
        numTotalTests: 2,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 1,
        testResults: [
          {
            name: 'tests/a.test.js',
            status: 'passed',
            message: '',
            assertionResults: [
              { fullName: '[T1] ok', status: 'passed', failureMessages: [] },
              { fullName: '[T1] later', status: 'todo', failureMessages: [] },
            ],
          },
        ],
      },
    }));
    expect(validTodo.output).toContain('1 passed, 0 failed (2 total, 1 skipped).');
    expect(validTodo.verdict.verdict).toBe('PASS');
  });
});
