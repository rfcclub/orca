import { describe, expect, it, vi } from 'vitest'

// #38: a failed base assertion without a failures list must be refused explicitly, not by a TypeError.
const replay = vi.hoisted(() => ({ value: undefined as unknown }))
vi.mock('../../src/verify/change.ts', () => ({
  readTestContract: () => ({ selection: [{ id: 'v', test: 't.test.js' }] }),
}))
vi.mock('../../src/verify/replay.ts', () => ({ replayTests: () => replay.value }))

const { regressionEvidence } = await import('../../src/harness/gate-code.ts')

function receipt(base: Record<string, unknown>) {
  return {
    passed: true,
    base: { outcome: 'red', tests: { 't.test.js': 'a'.repeat(64) }, assertions: [{ id: 'v', test: 't.test.js', name: '[v] value', status: 'failed', ...base }] },
    head: { outcome: 'green', tests: { 't.test.js': 'a'.repeat(64) }, assertions: [{ id: 'v', test: 't.test.js', name: '[v] value', status: 'passed', failures: [] }] },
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
})
