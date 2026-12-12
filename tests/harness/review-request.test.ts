import { expect, it } from 'vitest'
import { buildReviewRecord, MAX_EXCERPT_CHARS, MAX_ITEMS } from '../../src/harness/review-request.ts'

const base = { diffSha256: 'd'.repeat(64), testRecords: [], nextAction: 'commit, push', fullTextIn: 'this verdict file', blockingIssues: [] }

it('states every missing item as unknown instead of leaving it out', () => {
  const r = buildReviewRecord({ ...base, blockingIssues: [{}] })
  expect(r.applies_to).toEqual({ base: 'unknown', diff_sha256: 'd'.repeat(64) })
  expect(r.reasons).toEqual([expect.objectContaining({ finding: 'unknown', rule_id: 'unknown', severity: 'unknown', evidence: 'unknown' })])
  expect(r.not_verified).toBe('unknown')
  expect(r.tests).toBe('unknown')
  expect(r.build).toBe('unknown')
  expect(buildReviewRecord(base).reasons).toBe('unknown')
})

it('is bounded: excerpts are cut with a stated pointer and the item count is capped', () => {
  const issues = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => ({ type: `T${i}`, evidence: 'e'.repeat(MAX_EXCERPT_CHARS + 10) }))
  const r = buildReviewRecord({ ...base, blockingIssues: issues, knownLimitations: [' ', 'limited'] })
  expect(r.reasons).toHaveLength(MAX_ITEMS)
  expect(r.omitted).toEqual({ reasons: 5 })
  const first = (r.reasons as Exclude<typeof r.reasons, 'unknown'>)[0]
  expect(first.evidence).toEqual({ text: 'e'.repeat(MAX_EXCERPT_CHARS), truncated: { original_chars: MAX_EXCERPT_CHARS + 10, full_text_in: 'this verdict file' } })
  expect(r.not_verified).toEqual([{ text: 'limited' }])
})

it('keeps test results as identities, not output', () => {
  const r = buildReviewRecord({ ...base, base: 'abc', testRecords: [{ command: 'npm test', exit_code: 1, output_bytes: 9, output_sha256: 's' }] })
  expect(r.applies_to.base).toBe('abc')
  expect(r.tests).toEqual([{ command: 'npm test', exit_code: 1, output_bytes: 9, output_sha256: 's' }])
})
