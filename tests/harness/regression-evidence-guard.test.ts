import { describe, expect, it, vi } from 'vitest'

// #38: a failed base assertion without a failures list must be refused explicitly, not by a TypeError.
const replay = vi.hoisted(() => ({ value: undefined as unknown }))
vi.mock('../../src/verify/change.ts', () => ({
  readTestContract: () => ({ selection: [{ id: 'v', test: 't.test.js' }] }),
}))
vi.mock('../../src/verify/replay.ts', () => ({ replayTests: () => replay.value }))

const { redGreenEvidence, regressionEvidence } = await import('../../src/harness/gate-code.ts')

function receipt(base: Record<string, unknown>, exits: { base: number | null; head: number | null } = { base: 1, head: 0 }) {
  return {
    passed: true,
    base: { outcome: 'red', command: { exit_code: exits.base }, tests: { 't.test.js': 'a'.repeat(64) }, assertions: [{ id: 'v', test: 't.test.js', name: '[v] value', status: 'failed', ...base }] },
    head: { outcome: 'green', command: { exit_code: exits.head }, tests: { 't.test.js': 'a'.repeat(64) }, assertions: [{ id: 'v', test: 't.test.js', name: '[v] value', status: 'passed', failures: [] }] },
  }
}

describe('regressionEvidence failures guard', () => {
  it('refuses a failed base assertion that has no failures list, without throwing', () => {
    replay.value = receipt({})
    expect(regressionEvidence('/unused', '/unused/change')).toBeUndefined()
  })

  it('accepts the same replay when the base failure is an assertion error', () => {
    replay.value = receipt({ failures: ['AssertionError: expected 1 to be 2'] })
    expect(regressionEvidence('/unused', '/unused/change')).toEqual({
      red: [{ test: 't.test.js', name: '[v] value', status: 'failed', test_sha256: 'a'.repeat(64) }],
      green: [{ test: 't.test.js', name: '[v] value', status: 'passed', test_sha256: 'a'.repeat(64) }],
    })
  })

  it('maps the replay to Seal red_green with each run\'s exit code and the assertion line', () => {
    replay.value = receipt({ failures: ['AssertionError: expected 1 to be 2\n    at /tmp/orca-replay-x/base/t.test.js:3:9'] })
    expect(redGreenEvidence('/unused', '/unused/change')).toEqual({
      red: { test: 't.test.js > [v] value', exit_code: 1, output: 'AssertionError: expected 1 to be 2' },
      green: { test: 't.test.js > [v] value', exit_code: 0, output: '' },
    })
  })

  it.each([
    ['a RED run that exited 0', { base: 0, head: 0 }],
    ['a RED run with no exit code', { base: null, head: 0 }],
    ['a GREEN run that exited nonzero', { base: 1, head: 1 }],
  ])('refuses %s', (_label, exits) => {
    replay.value = receipt({ failures: ['AssertionError: expected 1 to be 2'] }, exits)
    expect(regressionEvidence('/unused', '/unused/change')).toBeUndefined()
    expect(redGreenEvidence('/unused', '/unused/change')).toBeUndefined()
  })
})
