import type { TestRecordSummary } from './test-evidence.js'

/**
 * What a REQUEST_REVIEWERS verdict record carries so a reviewer can understand it on reading,
 * without searching the repository. It is data in the verdict file Orca already writes, never a
 * message to anyone: Orca sends nothing, addresses no reviewer and makes no network call for it.
 *
 * The record never repeats the code or the diff: once the change is pushed, the pull request
 * against the base is the diff. It is bounded: each text is a short excerpt, a cut is stated with
 * where the full text is, and a missing item is the string `unknown`, never left out.
 */
export const UNKNOWN = 'unknown' as const
export const MAX_EXCERPT_CHARS = 600
export const MAX_ITEMS = 20

export interface Excerpt {
  text: string
  /** Present when the text was cut; says where the full text is. */
  truncated?: { original_chars: number; full_text_in: string }
}

export interface ReviewReason {
  finding: string
  rule_id: string
  severity: string
  evidence: Excerpt | typeof UNKNOWN
  question: string
}

export interface ReviewRecord {
  /** What the verdict applies to: the commit the reviewed change was based on, and the change itself. */
  applies_to: { base: string; diff_sha256: string }
  reasons: ReviewReason[] | typeof UNKNOWN
  not_verified: Excerpt[] | typeof UNKNOWN
  tests: Array<{ command: string; exit_code: number | null; output_bytes: number; output_sha256: string }> | typeof UNKNOWN
  build: typeof UNKNOWN
  /** The next action, as for finished code. */
  next_action: string
  /** Items left out because there were more than MAX_ITEMS. */
  omitted?: { reasons?: number; not_verified?: number }
}

export interface ReviewRecordInput {
  base?: string
  diffSha256: string
  blockingIssues: Array<{ type?: string; severity?: string; evidence?: string; rule_id?: string }>
  advisoryNotes?: string[]
  assumptions?: string[]
  knownLimitations?: string[]
  unresolvedAssumptions?: string[]
  testRecords: TestRecordSummary[]
  nextAction: string
  /** Where the full text of cut items is, relative to the change. */
  fullTextIn: string
}

function excerpt(text: string, fullTextIn: string): Excerpt {
  const clean = text.trim()
  if (clean.length <= MAX_EXCERPT_CHARS) return { text: clean }
  return { text: clean.slice(0, MAX_EXCERPT_CHARS), truncated: { original_chars: clean.length, full_text_in: fullTextIn } }
}

const present = (s: string | undefined): s is string => typeof s === 'string' && s.trim().length > 0

/** Builds the review record from artifacts gate-code already has. Pure: reads and writes nothing. */
export function buildReviewRecord(input: ReviewRecordInput): ReviewRecord {
  const reasons = input.blockingIssues.map(issue => {
    const finding = present(issue.type) ? issue.type : UNKNOWN
    const rule = present(issue.rule_id) ? issue.rule_id : UNKNOWN
    return {
      finding,
      rule_id: rule,
      severity: present(issue.severity) ? issue.severity : UNKNOWN,
      evidence: present(issue.evidence) ? excerpt(issue.evidence, input.fullTextIn) : UNKNOWN,
      question: `Is the ${finding} finding${rule === UNKNOWN ? '' : ` (${rule})`} a real problem in this change, and if so, what must change before it can be approved?`,
    }
  })
  const notVerified = [
    ...(input.assumptions ?? []), ...(input.advisoryNotes ?? []),
    ...(input.knownLimitations ?? []), ...(input.unresolvedAssumptions ?? []),
  ].filter(present).map(t => excerpt(t, input.fullTextIn))

  return {
    applies_to: { base: present(input.base) ? input.base : UNKNOWN, diff_sha256: input.diffSha256 },
    reasons: reasons.length ? reasons.slice(0, MAX_ITEMS) : UNKNOWN,
    not_verified: notVerified.length ? notVerified.slice(0, MAX_ITEMS) : UNKNOWN,
    tests: input.testRecords.length
      ? input.testRecords.map(r => ({ command: r.command, exit_code: r.exit_code, output_bytes: r.output_bytes, output_sha256: r.output_sha256 }))
      : UNKNOWN,
    // gate-code is given no build log, so there is no build result to report
    build: UNKNOWN,
    next_action: input.nextAction,
    ...(reasons.length > MAX_ITEMS || notVerified.length > MAX_ITEMS ? { omitted: {
      ...(reasons.length > MAX_ITEMS ? { reasons: reasons.length - MAX_ITEMS } : {}),
      ...(notVerified.length > MAX_ITEMS ? { not_verified: notVerified.length - MAX_ITEMS } : {}),
    } } : {}),
  }
}
