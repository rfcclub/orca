import { createHash } from 'crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { randomUUID } from 'crypto'
import { basename, join, resolve } from 'path'
import { parseSelfCheck } from './self-check.js'
import { readPhaseJson, recordGateVerdict, sha256String } from './phase-json.js'
import { readPlanJson } from './plan-json.js'
import { TransitionGuard } from './transition-guard.js'
import { reviewedCodeDiff, reviewedCodeFiles, reviewedCodeHead } from './code-diff.js'
import { buildReviewRecord } from './review-request.js'
import { selectTestEvidence, type TestEvidence } from './test-evidence.js'
import { recheckPendingPath } from './gate-plan.js'
import { parseSpec } from '../spec/parser.js'
import { readApprovedSpecSource } from '../verify/spec-source.js'
import { createPropertySealBridge } from './property-seal.js'
import { runFormalGate, type FormalGateMode, type FormalGateResult } from './formal-gate.js'
import { GATE_VERDICTS, LEGACY_ESCALATIONS, normalizeGateVerdict, REQUEST_REVIEWERS_NEXT_ACTION, type GateVerdict, type VerdictEntry } from './types.js'
import { executeTests, sourceBinding, validateExecutionReceipt, type ExecutionReceipt } from '../verify/execution.js'
import { readTestContract } from '../verify/change.js'
import { replayTests } from '../verify/replay.js'
import { probeRunner } from './probe-runner.js'
import { decideGateCodeInputAction, decideGateCodeResponseAction } from './gate-code-stage.js'

export interface GateCodeResult {
  verdict: GateVerdict
  trust_score: number
  bound_diff_sha256: string
  blocking_issues: Array<{ type: string; severity: string; evidence: string; rule_id?: string }>
  next_action: string
  advisory_notes?: string[]
  llm_hint?: string
  /** Original SEAL verdict before monotonic B-prime tightening, when tightened. */
  original_seal_verdict?: GateVerdict
  /** Files in the reviewed and bound diff (the whole working tree, not only this change). */
  reviewed_files: string[]
}

interface AssertionRecord { test: string; name: string; status: string; test_sha256: string }

interface SealReviewPayload {
  verdict: GateVerdict
  trust_score: number
  blocking_issues: Array<{ type: string; severity: string; evidence: string; rule_id?: string }>
  next_action: string
  advisory_notes?: string[]
  [key: string]: unknown
}

const BUG_FIX_PATTERN = /\b(fix(?:ed)?|bug|defect|regression)\b/i
// SEAL may still answer with the legacy escalation name; it is normalized before anything is recorded.
const VALID_SEAL_VERDICTS: ReadonlySet<string> = new Set<string>([...GATE_VERDICTS, ...LEGACY_ESCALATIONS])

/** The blocking issue a fail-closed BLOCK receipt carries. */
interface FailClosedIssue { type: string; severity: string; rule_id: string; next_action: string }
const SEAL_ADAPTER_ISSUE: FailClosedIssue = {
  type: 'COMPATIBILITY_RISK', severity: 'CRITICAL', rule_id: 'SEAL_ADAPTER_CONTRACT',
  next_action: 'Fix the Seal adapter contract error and rerun gate-code',
}
const SELF_CHECK_ISSUE: FailClosedIssue = {
  type: 'EVIDENCE_INVALID', severity: 'CRITICAL', rule_id: 'SELF_CHECK_EVIDENCE',
  next_action: 'Fix the evidence in self-check.md and rerun gate-code',
}
const ABORTED_RUN_ISSUE: FailClosedIssue = {
  type: 'STATE_CHANGED', severity: 'HIGH', rule_id: 'GATE_RUN_ABORTED',
  next_action: 'Rerun gate-code on the current tree',
}

/**
 * Keeps the original failure as the reported error when the fail-closed receipt cannot be written
 * either, and attaches the write failure as context instead of replacing the original.
 */
export function withFailClosedWriteError(err: unknown, writeErr: unknown): Error {
  const detail = sanitizeDiagnostic(writeErr instanceof Error ? writeErr.message : String(writeErr))
  const context = ` [the fail-closed BLOCK receipt could not be written: ${detail}; the pending recheck marker keeps this change blocked]`
  if (err instanceof Error) {
    err.message += context
    return err
  }
  return new Error(String(err) + context)
}

function nextVerdictTimestamp(verdictDir: string): number {
  let maxExisting = 0
  if (existsSync(verdictDir)) {
    for (const name of readdirSync(verdictDir)) {
      const m = /^(\d+)\.json$/.exec(name)
      if (m) {
        const ts = Number(m[1])
        if (Number.isFinite(ts) && ts > maxExisting) maxExisting = ts
      }
    }
  }
  return Math.max(Date.now(), maxExisting + 1)
}

const ANSI_ESCAPE_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/g
const PEM_KEY_PATTERN = new RegExp('-----BEG' + 'IN [A-Z ]*PRIV' + 'ATE KEY-----[\\s\\S]*', 'g')
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi
const COOKIE_ARRAY_PATTERN = /(^|[^A-Za-z0-9])((?:set-)?cookie(?:\\?["'])?\s*[:=]\s*)\[[^\r\n\]]*\]/gi
const COOKIE_QUOTED_PATTERN = /(^|[^A-Za-z0-9])((?:set-)?cookie(?:\\?["'])?\s*[:=]\s*)(?:\\"[^\r\n"]*\\"|"[^\r\n"]*"|'[^\r\n']*')/gi
const COOKIE_PLAIN_PATTERN = /(^|[^A-Za-z0-9])((?:set-)?cookie\s*[:=]\s*)[^\r\n"',)]+/gi
const AUTH_HEADER_PATTERN = /(^|[^A-Za-z0-9])(authorization(?:\\?["'])?\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?)(?:\\"[^\r\n"]*\\"|"[^\r\n"]*"|'[^\r\n']*'|[^\s,;)}\r\n]+)/gi
const SECRET_LABELS = [
  'x-api-key',
  'api[_-]?key',
  'access[_-]?token',
  'auth[_-]?token',
  'refresh[_-]?token',
  'client[_-]?secret',
  'session[_-]?token',
  'private[_-]?key',
  'secret',
  'password',
  'passwd',
  'token',
]
const LABELLED_SECRET_PATTERN = new RegExp(
  `(^|[^A-Za-z0-9])((?:${SECRET_LABELS.join('|')})(?:\\\\?["'])?\\s*[:=]\\s*)(?:\\\\"[^\\r\\n"]*\\\\"|"[^\\r\\n"]*"|'[^\\r\\n']*'|[^\\s,;)}\\r\\n]+)`,
  'gi',
)
const AUTH_SCHEME_PATTERN = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const VENDOR_TOKEN_PREFIXES = [
  'gh' + '[pousr]_[A-Za-z0-9]{16,}',
  'github_' + 'pat_[A-Za-z0-9_]{16,}',
  'sk-' + '(?:ant-|proj-)?[A-Za-z0-9_-]{16,}',
  'AI' + 'za[0-9A-Za-z_-]{16,}',
  'AK' + 'IA[0-9A-Z]{16}',
  'xox' + '[baprs]-[A-Za-z0-9-]{10,}',
]
const VENDOR_TOKEN_PATTERN = new RegExp(VENDOR_TOKEN_PREFIXES.join('|'), 'g')

function redactSecrets(text: string): string {
  return text
    .replace(PEM_KEY_PATTERN, '[redacted]')
    .replace(URL_USERINFO_PATTERN, '$1[redacted]@')
    .replace(COOKIE_ARRAY_PATTERN, '$1$2[redacted]')
    .replace(COOKIE_QUOTED_PATTERN, '$1$2[redacted]')
    .replace(COOKIE_PLAIN_PATTERN, '$1$2[redacted]')
    .replace(AUTH_HEADER_PATTERN, '$1$2[redacted]')
    .replace(LABELLED_SECRET_PATTERN, '$1$2[redacted]')
    .replace(AUTH_SCHEME_PATTERN, '$1 [redacted]')
    .replace(VENDOR_TOKEN_PATTERN, '[redacted]')
}

/**
 * Strips ANSI escapes, redacts obvious secret shapes and labelled opaque credentials
 * (while line breaks still separate headers), replaces control characters, collapses
 * whitespace, and bounds diagnostic length.
 */
export function sanitizeDiagnostic(text: string, maxChars = 400): string {
  const cleaned = redactSecrets(text.replace(ANSI_ESCAPE_PATTERN, ''))
    .replace(CONTROL_CHAR_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length > maxChars) {
    return `${cleaned.slice(0, Math.max(0, maxChars))}...`
  }
  return cleaned
}

function isEmptySealResponse(raw: unknown): boolean {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim().length === 0)
}

/**
 * Returns true when `## Claims` contains non-empty, non-comment text that does not start
 * with `- ` (i.e. prose claims that `parseSelfCheck` does not collect as bullet items).
 */
export function hasProseClaims(md: string): boolean {
  const match = md.match(/## Claims\s*([\s\S]*?)(?=##|$)/)
  if (!match) return false
  const withoutComments = match[1]!.replace(/<!--[\s\S]*?-->/g, '')
  return withoutComments
    .split('\n')
    .map(l => l.trim())
    .some(l => l.length > 0 && l !== '-' && !l.startsWith('- '))
}

function validateSealReviewPayload(raw: unknown): { ok: true; value: SealReviewPayload } | { ok: false; reason: string } {
  if (isEmptySealResponse(raw)) {
    return { ok: false, reason: 'Seal review returned empty output' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Seal review returned a non-object response' }
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.verdict !== 'string' || !VALID_SEAL_VERDICTS.has(rec.verdict)) {
    return { ok: false, reason: `Seal review returned invalid verdict: ${String(rec.verdict)}` }
  }
  if (!Array.isArray(rec.blocking_issues)) {
    return { ok: false, reason: 'Seal review response is missing blocking_issues array' }
  }
  for (const issue of rec.blocking_issues) {
    if (!issue || typeof issue !== 'object' || Array.isArray(issue)) {
      return { ok: false, reason: 'Seal review blocking_issues contains a non-object entry' }
    }
    const item = issue as Record<string, unknown>
    if (typeof item.type !== 'string' || typeof item.severity !== 'string' || typeof item.evidence !== 'string') {
      return { ok: false, reason: 'Seal review blocking_issues entry is missing required type/severity/evidence strings' }
    }
  }
  if (typeof rec.trust_score !== 'number' || !Number.isFinite(rec.trust_score)) {
    return { ok: false, reason: 'Seal review response is missing numeric trust_score' }
  }
  if (typeof rec.next_action !== 'string') {
    return { ok: false, reason: 'Seal review response is missing string next_action' }
  }
  if (rec.advisory_notes !== undefined && (!Array.isArray(rec.advisory_notes) || !rec.advisory_notes.every(n => typeof n === 'string'))) {
    return { ok: false, reason: 'Seal review response has invalid advisory_notes (expected string[])' }
  }
  if (rec.assumptions_detected !== undefined && (!Array.isArray(rec.assumptions_detected) || !rec.assumptions_detected.every(a => typeof a === 'string'))) {
    return { ok: false, reason: 'Seal review response has invalid assumptions_detected (expected string[])' }
  }
  return { ok: true, value: rec as SealReviewPayload }
}

/**
 * Option B-prime monotonic TW203 enforcement: Orca may only add strictness and never
 * removes a SEAL finding or weakens a SEAL verdict. When a bug-fix diff has non-empty
 * test_log and Orca's own live base/head replay is absent or invalid, B-prime produces
 * BLOCK (tightening PASS, PASS_WITH_WARNINGS, and REVISE; preserving REQUEST_REVIEWERS
 * and BLOCK) with a stated reason and records the original SEAL verdict in evidence.
 */
function enforceMonotonicTw203(
  result: SealReviewPayload,
  diffOutput: string,
  testLog: string,
  hasLiveReplay: boolean,
): { result: SealReviewPayload; originalSealVerdict?: GateVerdict } {
  if (hasLiveReplay) return { result }
  // A change is classified as a bug fix from the reviewed diff only. Self-check claims are the
  // agent's own words and never select stricter rules (an empty diff with "fix:" in a claim is
  // not a bug fix).
  if (!BUG_FIX_PATTERN.test(diffOutput) || testLog.trim().length === 0) return { result }

  const originalSealVerdict = normalizeGateVerdict(result.verdict)
  const hasTw203 = result.blocking_issues.some(i => i.rule_id === 'TW203')
  const reason = `Bug fix detected without valid live Orca base-RED / head-GREEN replay evidence (original SEAL verdict: ${originalSealVerdict}; keyword or written log claims cannot satisfy TW203)`
  const blocking_issues = hasTw203
    ? result.blocking_issues
    : [
        ...result.blocking_issues,
        {
          type: 'TEST_GAP',
          severity: 'HIGH',
          rule_id: 'TW203',
          evidence: reason,
        },
      ]
  const shouldTightenToBlock =
    originalSealVerdict === 'PASS' ||
    originalSealVerdict === 'PASS_WITH_WARNINGS' ||
    originalSealVerdict === 'REVISE'
  const verdict: GateVerdict = shouldTightenToBlock ? 'BLOCK' : result.verdict
  const next_action = shouldTightenToBlock
    ? 'Provide a regression test that fails by assertion at HEAD and passes on the current tree, then rerun gate-code'
    : result.next_action
  const advisory_notes = [
    ...(result.advisory_notes ?? []),
    `B-prime TW203 enforcement: ${reason}`,
  ]
  return {
    result: { ...result, verdict, blocking_issues, next_action, advisory_notes },
    originalSealVerdict,
  }
}

/**
 * What Seal is told about one failed base assertion: the failure's class and where in the test file it
 * failed, e.g. `AssertionError at tests/discount.test.js:12`. The message itself is left out, because an
 * assertion message quotes the actual and expected values, which can be any data the test touched; the
 * stack is left out because it names temporary replay paths. A failure whose first line names no error
 * class is reported as `Failure`, which Seal does not take as assertion evidence.
 */
export function failureSummary(failure: string, testPath: string): string {
  const [first, ...stack] = failure.split('\n')
  const kind = /^\s*(?:error:\s*)?((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*(?:Error|Exception|Failure))\b/.exec(first)?.[1] ?? 'Failure'
  const file = testPath.split(/[\\/]/).pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const line = stack.map(l => new RegExp(`(?:^|[\\\\/\\s(])${file}:(\\d+)(?::\\d+)?\\)?\\s*$`).exec(l)?.[1]).find(Boolean)
  return line ? `${kind} at ${testPath}:${line}` : `${kind} in ${testPath}`
}

const isAssertionSummary = (summary: string) => /^(?:[\w$]+\.)*(?:\w*Assert\w*|ComparisonFailure) (?:at|in) /.test(summary)

/** Seal's evidence.red_green (TW203): one RED run and one GREEN run of the same named test. */
export interface RedGreenRecord {
  red: { test: string; exit_code: number; output: string }
  green: { test: string; exit_code: number; output: string }
}

/**
 * The live base/head replay of this change's mapped tests: once against HEAD (the base the
 * reviewed diff is taken from, with the current test files overlaid) and once against the current
 * tree. It counts only when HEAD fails with an assertion error and the current tree passes.
 * Receipt files are not read, so neither an earlier RED nor an edited one can stand in. Bun
 * projects, a committed fix (HEAD already passes) or any error give undefined.
 *
 * `regression` is the per-assertion record Orca keeps in its own history. `red_green` is the
 * record Seal's TW203 reads: the first assertion that failed at HEAD and passes now, with the
 * exit code of each run and the assertion failure text of the RED run.
 */
function liveRegressionReplay(root: string, changeDir: string):
  { regression: { red: AssertionRecord[]; green: AssertionRecord[] }; red_green: RedGreenRecord } | undefined {
  try {
    const { selection } = readTestContract(root, changeDir, basename(changeDir))
    if (!selection.length) return undefined
    const replay = replayTests(root, 'HEAD', selection)
    if (!replay.passed || replay.base.outcome !== 'red' || replay.head.outcome !== 'green') return undefined
    if (replay.base.assertions.length === 0 || replay.base.assertions.length !== replay.head.assertions.length) return undefined
    const baseExit = replay.base.command.exit_code
    const headExit = replay.head.command.exit_code
    // A RED run exits nonzero and a GREEN run exits 0; anything else is not a replay Seal can trust.
    if (!Number.isInteger(baseExit) || baseExit === 0 || headExit !== 0) return undefined

    const keyOf = (a: { id: string; test: string; name: string }) => `${a.id}\0${a.test}\0${a.name}`
    const headByKey = new Map<string, (typeof replay.head.assertions)[number]>()
    for (const h of replay.head.assertions) {
      const key = keyOf(h)
      if (headByKey.has(key)) return undefined
      headByKey.set(key, h)
    }

    let redGreen: RedGreenRecord | undefined
    const red: AssertionRecord[] = []
    const green: AssertionRecord[] = []
    for (const b of replay.base.assertions) {
      const h = headByKey.get(keyOf(b))
      if (!h) return undefined
      const baseHash = replay.base.tests[b.test]
      const headHash = replay.head.tests[h.test]
      if (!baseHash || baseHash !== headHash) return undefined
      if (h.status !== 'passed') return undefined
      if (b.status !== 'failed' && b.status !== 'passed') return undefined
      // A failed base assertion without a failures list is not an assertion RED: refuse the replay
      // explicitly rather than through a TypeError swallowed by the catch below.
      if (b.status === 'failed' && !Array.isArray(b.failures)) return undefined
      const summaries = b.status === 'failed' ? b.failures.map(f => failureSummary(f, b.test)) : []
      // Only an assertion class is RED evidence. A test path can itself contain words Seal reads as
      // assertion text (tests/expected.test.js), so a crash is never summarized into a record at all.
      if (summaries.length > 0 && summaries.every(isAssertionSummary) && !redGreen) {
        const test = `${b.test} > ${b.name}`
        const output = summaries.join('\n')
        redGreen = {
          red: { test, exit_code: baseExit as number, output },
          green: { test, exit_code: 0, output: '' },
        }
      }
      red.push({ test: b.test, name: b.name, status: b.status, test_sha256: baseHash })
      green.push({ test: h.test, name: h.name, status: h.status, test_sha256: headHash })
    }
    if (!redGreen) return undefined
    return { regression: { red, green }, red_green: redGreen }
  } catch {
    return undefined
  }
}

/** Orca's per-assertion record of the live replay (see liveRegressionReplay). */
export function regressionEvidence(root: string, changeDir: string): { red: AssertionRecord[]; green: AssertionRecord[] } | undefined {
  return liveRegressionReplay(root, changeDir)?.regression
}

/** Seal's evidence.red_green from the live replay (see liveRegressionReplay). */
export function redGreenEvidence(root: string, changeDir: string): RedGreenRecord | undefined {
  return liveRegressionReplay(root, changeDir)?.red_green
}

/**
 * Whether the installed Seal reads evidence.red_green and accepts this record. A Seal without the
 * contract would ignore the record and keep TW203 on its own heuristics, so the gate says so
 * instead of counting the replay as delivered. The answer never relaxes a verdict: B-prime still
 * requires the live replay, and a refused record leaves Seal's TW203 in place.
 */
export async function sealRedGreenSupport(
  record: RedGreenRecord,
  load: () => Promise<unknown> = () => import('seal-gate/dist/detectors/regression-evidence.js'),
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let mod: unknown
  try {
    mod = await load()
  } catch {
    return { ok: false, reason: 'the installed Seal has no evidence.red_green contract (its regression-evidence detector is missing)' }
  }
  const assess = (mod as { assessRegressionEvidence?: unknown } | null)?.assessRegressionEvidence
  if (typeof assess !== 'function') {
    return { ok: false, reason: 'the installed Seal has no evidence.red_green contract (assessRegressionEvidence is not exported)' }
  }
  const assessment = (assess as (log: string, rg: unknown) => unknown)('', record) as { satisfied?: unknown; missing?: unknown }
  if (assessment?.satisfied === true) return { ok: true }
  const missing = Array.isArray(assessment?.missing) ? assessment.missing.filter(m => typeof m === 'string').join('; ') : ''
  return { ok: false, reason: `the installed Seal refuses the live replay record${missing ? `: ${missing}` : ''}` }
}

export async function runGateCode(opts: {
  changeDir: string
  /** Repo root that plan.json task.files/task.test paths are relative to. Defaults to
   *  process.cwd() — matches PlanGuard's own projectRoot convention (plan-guard.ts),
   *  not a fixed '..' walk from changeDir, which breaks for any changeDir deeper than
   *  one level under the project root (e.g. openspec/changes/<name>/ or
   *  orca/changes/<name>/ — both real, both two levels deep, not one). */
  projectRoot?: string
  skipStateCheck?: boolean
  sealReviewFn?: (input: unknown) => Promise<unknown>
  llmProvider?: string
  selfCheckPath?: string
  /** Nested task review does not authorize the overall phase exit. */
  taskId?: string
  /** Byte ceiling for the reviewed git diff (default MAX_REVIEWED_DIFF_BYTES, 64 MiB). A larger
   *  diff makes the gate fail with diff_collection_failed; it is never truncated. */
  diffMaxBytes?: number
  /** Test seam for the Level 2b mutation probe (defaults to seal-gate's). */
  probeDeps?: ProbePlanTasksDeps
  /** Hybrid gdp-wired formal check mode (`off` | `auto` | `required`, default `auto`). */
  formal?: FormalGateMode
  /** Test seam for formal verification I/O. */
  formalIO?: import('seal-gate/dist/formal/index.js').VerifierIO
}): Promise<GateCodeResult> {
  const readLightweight = () => {
    const path = join(opts.changeDir, 'intent.md')
    return existsSync(path) ? readApprovedSpecSource(opts.changeDir, readFileSync(path, 'utf8')) : undefined
  }
  const lightweight = readLightweight()
  if (lightweight && opts.taskId) throw new Error('Lightweight code review does not accept a Standard plan task')
  if (!lightweight) new TransitionGuard(opts.changeDir).canEnter(opts.taskId ? 'apply' : 'gate-code', opts.skipStateCheck)
  if (opts.taskId) {
    const task = readPlanJson(opts.changeDir).tasks.find(t => t.id === opts.taskId)
    const root = opts.projectRoot ?? process.cwd()
    if (task?.status !== 'complete' || !task.green || !validateExecutionReceipt(root, task.green) ||
        JSON.stringify(task.green.source) !== JSON.stringify(sourceBinding(root))) throw new Error('Fresh completed task required for nested gate')
    const fresh = executeTests(root, task.green.selection)
    if (fresh.outcome !== 'green' || JSON.stringify(fresh.tests) !== JSON.stringify(task.green.tests) ||
        fresh.runner.sha256 !== task.green.runner.sha256) throw new Error('Nested task gate GREEN changed')
  }

  const selfCheckPath = opts.selfCheckPath ?? join(opts.changeDir, 'self-check.md')
  if (!existsSync(selfCheckPath)) {
    throw new Error('self-check.md required before gate-code — run orca self-check first')
  }

  const selfCheckText = readFileSync(selfCheckPath, 'utf-8')

  const specContent = lightweight ? `## Acceptance Criteria\n${lightweight.criteria}` : findSpecContent(opts.changeDir)

  // Capture current diff — binds this verdict to exact code state
  // A collection failure (oversized diff, git error, git missing) throws DiffCollectionError
  // here, before anything is reviewed or recorded: never fall back to an empty diff or the claims.
  const diffOpts = { maxBytes: opts.diffMaxBytes, lightweight: Boolean(lightweight) }
  const reviewedHead = lightweight ? reviewedCodeHead(opts.changeDir) : undefined
  const diffOutput = reviewedCodeDiff(opts.changeDir, diffOpts)
  if (lightweight && !diffOutput) {
    throw new Error('Lightweight code review requires a non-empty change against Git HEAD; run gate-code before committing')
  }
  const diffSha256 = sha256String(diffOutput)
  const reviewed_files = reviewedCodeFiles(opts.changeDir, diffOpts)
  if (reviewedCodeDiff(opts.changeDir, diffOpts) !== diffOutput ||
      (reviewedHead !== undefined && reviewedCodeHead(opts.changeDir) !== reviewedHead)) {
    throw new Error('Working tree or revision changed while gate-code read the reviewed diff')
  }

  let hasRegressionEvidence = false
  let selectedEvidence: TestEvidence | undefined
  const pendingPath = recheckPendingPath(opts.changeDir)
  const hadPriorVerdict =
    existsSync(join(opts.changeDir, '.harness', 'gate-verdicts')) ||
    existsSync(join(opts.changeDir, 'phase.json'))
  // One marker file per invocation: overlapping runs keep the change pending until all are done.
  const ownMarker = join(pendingPath, `${process.pid}-${randomUUID()}.json`)
  const markRecheckPending = () => {
    mkdirSync(pendingPath, { recursive: true })
    writeFileSync(ownMarker, JSON.stringify({
      pid: process.pid,
      bound_diff_sha256: diffSha256,
      started_at: new Date().toISOString(),
      ...(opts.taskId ? { task_id: opts.taskId } : {}),
    }, null, 2))
  }
  const clearRecheckPending = () => {
    rmSync(ownMarker, { force: true })
  }
  // After a fully committed publication, drop markers left by runs whose process no longer exists
  // (a crashed run never clears its own). A live process, a reused pid or an unreadable marker is kept.
  // A task-scoped publication only revalidates its own task, so it clears only dead markers of that same
  // task; a dead change-level marker stays blocking until a change-level publication supersedes it.
  const clearDeadMarkers = () => {
    let names: string[]
    try { names = readdirSync(pendingPath) } catch { return }
    for (const name of names) {
      const file = join(pendingPath, name)
      if (file === ownMarker) continue
      try {
        const marker = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown, task_id?: unknown }
        if (opts.taskId && marker.task_id !== opts.taskId) continue
        const pid = marker.pid
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue
        try { process.kill(pid, 0); continue } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') continue }
        rmSync(file, { force: true })
      } catch { /* keep a marker we cannot read: fail closed */ }
    }
  }

  const recordFailClosedBlock = (reason: string, issue: FailClosedIssue = SEAL_ADAPTER_ISSUE) => {
    // Supersede any prior PASS for the same diff without deleting or editing historical verdict files.
    // Nested task failures write a task-scoped BLOCK receipt so readLatestVerdicts, finish, and
    // gate-pipeline all block, while leaving phase.json owned by change-level gates.
    // The pending recheck marker remains on disk if either receipt or phase publication fails.
    const verdictDir = join(opts.changeDir, '.harness', 'gate-verdicts')
    mkdirSync(verdictDir, { recursive: true })
    const blockEntry: VerdictEntry = {
      verdict: 'BLOCK',
      bound_diff_sha256: diffSha256,
      evidence_bound: selectedEvidence ? {
        test_log_sha256: selectedEvidence.sha256,
        ...(selectedEvidence.records.length ? { test_records: selectedEvidence.records } : {}),
        build_log_sha256: null,
      } : { test_log_sha256: null, build_log_sha256: null },
    }
    writeFileSync(join(verdictDir, `${nextVerdictTimestamp(verdictDir)}.json`), JSON.stringify({
      ...blockEntry,
      trust_score: 0,
      blocking_issues: [{
        type: issue.type,
        severity: issue.severity,
        rule_id: issue.rule_id,
        evidence: reason,
      }],
      next_action: issue.next_action,
      reviewed_files,
      regression_evidence: hasRegressionEvidence,
      ...(opts.taskId ? { task_id: opts.taskId } : {}),
    }, null, 2))
    if (!opts.taskId && existsSync(join(opts.changeDir, 'phase.json'))) {
      recordGateVerdict(opts.changeDir, blockEntry)
    }
    clearRecheckPending()
  }

  /**
   * Ends a run that publishes no verdict of its own and rethrows `err`. With a prior verdict on
   * record the run has already invalidated it, so a superseding BLOCK receipt states why and the
   * run's own marker is cleared: the change stays blocked for a stated reason until a later run
   * publishes, and no orphaned marker outlives the run (a live-pid marker is never cleaned up by
   * a later run in the same process). Without a prior verdict there is nothing to supersede and
   * only the marker is cleared. If the receipt cannot be written the marker stays (fail closed)
   * and the write error is attached to `err`.
   */
  const failWithoutVerdict = (err: unknown, reason: string, issue: FailClosedIssue): never => {
    try {
      if (hadPriorVerdict) recordFailClosedBlock(reason, issue)
      else clearRecheckPending()
    } catch (writeErr) {
      throw withFailClosedWriteError(err, writeErr)
    }
    throw err
  }

  // Invalidate any prior effective verdict BEFORE any work that can fail, self-check parsing included.
  markRecheckPending()

  // All test-command records, in canonical order, bounded; see selectTestEvidence. Malformed
  // self-check evidence refuses before any review; a prior verdict is superseded by a BLOCK first.
  const { selfCheck, testEvidence } = (() => {
    try {
      const parsed = parseSelfCheck(selfCheckText)
      selectedEvidence = selectTestEvidence(parsed.evidence)
      return { selfCheck: parsed, testEvidence: selectedEvidence }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return failWithoutVerdict(err, `Self-check evidence rejected: ${message}`, SELF_CHECK_ISSUE)
    }
  })()
  const references = selfCheck.evidence
    .filter(e => e.type === 'command')
    .map(e => ({ type: 'command' as const, command: e.command ?? '', exit_code: e.exit_code ?? 0, output: e.output ?? '' }))

  // Structural fail-closed boundary: once gate-code has bound this diff and validated
  // self-check inputs, any failure loading/verifying/initializing/calling the SEAL
  // adapter, enforcing TW203, persisting trust memory, or running probePlanTasks
  // records a superseding BLOCK before rethrowing.
  const trustMemoryPath = join(opts.changeDir, '.harness', 'trust-memory.json')
  let trustMemory: { toJSON(): unknown } | null = null
  let llmHint: string | undefined
  let regression: { red: AssertionRecord[]; green: AssertionRecord[] } | undefined
  let redGreen: RedGreenRecord | undefined
  let redGreenNote: string | undefined
  let sealResult: SealReviewPayload
  let originalSealVerdict: GateVerdict | undefined
  let formalGateResult: FormalGateResult | undefined
  let resultWithProbe: Awaited<ReturnType<typeof probePlanTasks<SealReviewPayload>>>
  const sealOutput = diffOutput || selfCheck.claims.join('\n')

  const persistTrustMemory = () => {
    if (!trustMemory) return
    mkdirSync(join(opts.changeDir, '.harness'), { recursive: true })
    writeFileSync(trustMemoryPath, JSON.stringify(trustMemory.toJSON(), null, 2))
  }

  type GateStage = 'seal-input' | 'seal-load' | 'regression-replay' | 'seal-review' | 'tw203' | 'mutation-probe' | 'formal-gate'
  let stage: GateStage = 'seal-input'

  try {
    if (decideGateCodeInputAction(diffOutput.trim().length > 0 ? 1 : 0, selfCheck.claims.length > 0 ? 1 : 0) === 1) {
      const claimsDetail = hasProseClaims(selfCheckText)
        ? 'prose under "## Claims" but no bullet ("- ...") items'
        : 'no bullet ("- ...") claims under "## Claims"'
      throw new Error(
        `review output is empty (git diff HEAD is empty and self-check.md has ${claimsDetail}; stage changes before committing or add bullet claims) (stage=seal-input)`,
      )
    }

    stage = 'seal-load'
    const sealGate = await import('seal-gate')
    const { Seal } = sealGate
    const mandatoryProperties = parseSpec(specContent ?? '').requirements.some(req =>
      (req.strength === 'MUST' || req.strength === 'SHALL') && (req.properties?.length ?? 0) > 0)
    if (mandatoryProperties && typeof (sealGate as Record<string, unknown>).evaluatePropertyEvidence !== 'function') {
      throw new Error('Seal Property enforcement API unavailable; install the reviewed Seal candidate before gating mandatory Properties')
    }
    const propertyBridge = mandatoryProperties
      ? createPropertySealBridge(opts.projectRoot ?? process.cwd(), opts.changeDir, basename(opts.changeDir)) : undefined
    const TrustMemory = (sealGate as Record<string, unknown>).TrustMemory as
      | { fromJSON(data: Record<string, unknown[]>): { toJSON(): unknown }; new(): { toJSON(): unknown } }
      | undefined
    if (TrustMemory) {
      trustMemory = existsSync(trustMemoryPath)
        ? TrustMemory.fromJSON(JSON.parse(readFileSync(trustMemoryPath, 'utf-8')))
        : new TrustMemory()
      Seal.withTrustMemory(trustMemory as never)
    }

    // Wire LLM reviewer if --llm was passed
    if (opts.llmProvider !== undefined) {
      try {
        const { createReviewer, Seal: SealModule } = await import('seal-gate')
        if (typeof createReviewer === 'function') {
          const provider = opts.llmProvider || undefined  // empty string -> auto-detect
          SealModule.withLLM(createReviewer({ provider }) as never)
        }
      } catch {
        // seal-gate < 0.4.0 doesn't export createReviewer -- skip silently
      }
    }

    stage = 'regression-replay'
    const replay = liveRegressionReplay(opts.projectRoot ?? process.cwd(), opts.changeDir)
    regression = replay?.regression
    hasRegressionEvidence = Boolean(regression)
    if (replay) {
      const support = await sealRedGreenSupport(replay.red_green)
      if (support.ok) redGreen = replay.red_green
      else redGreenNote = `Live replay not delivered to Seal TW203: ${support.reason}`
    }

    stage = 'seal-review'
    // Mandatory Property policy cannot be bypassed by a custom ordinary-review hook.
    if (!opts.sealReviewFn && typeof Seal?.review !== 'function') {
      throw new Error('Seal adapter contract unavailable: Seal.review is not a function')
    }
    const reviewFn = propertyBridge
      ? ((input: unknown) => (Seal.review as unknown as (input: unknown, options: unknown) => Promise<unknown>)(input,
        { propertyEvidenceVerifier: propertyBridge.verify }))
      : opts.sealReviewFn ?? ((input: unknown) => Seal.review(input as Parameters<typeof Seal.review>[0]))

    const rawSealResult = await reviewFn({
      artifact_type: 'code_diff',
      spec: specContent,
      output: sealOutput,
      evidence: {
        diff: diffOutput,
        test_log: testEvidence.testLog,
        build_log: '',
        references,
        ...(regression ? { regression } : {}),
        ...(redGreen ? { red_green: redGreen } : {}),
      },
      context: { agent_id: 'orca-agent', agent_role: 'developer',
        ...(propertyBridge ? { property_contracts: propertyBridge.contracts } : {}) },
    })

    const validated = validateSealReviewPayload(rawSealResult)
    if (decideGateCodeResponseAction(isEmptySealResponse(rawSealResult) ? 1 : 0, validated.ok ? 1 : 0) !== 0) {
      throw new Error(`Unverifiable Seal adapter contract response: ${validated.ok ? 'invalid response' : validated.reason}`)
    }
    if (!validated.ok) {
      throw new Error(`Unverifiable Seal adapter contract response: ${validated.reason}`)
    }

    stage = 'tw203'
    const enforced = enforceMonotonicTw203(validated.value, diffOutput, testEvidence.testLog, Boolean(regression))
    sealResult = redGreenNote
      ? { ...enforced.result, advisory_notes: [...(enforced.result.advisory_notes ?? []), redGreenNote] }
      : enforced.result
    originalSealVerdict = enforced.originalSealVerdict

    // Preserve Standard's review history even when later checks abort the gate.
    if (!lightweight) persistTrustMemory()

    stage = 'mutation-probe'
    // Level 2b -- mutation-probe each plan task's test to confirm it pins its behavior.
    // Unpinned tests (mutation survived) fold a SPEC_UNTESTED advisory + trust drop into the result.
    resultWithProbe = await probePlanTasks(sealResult, opts.changeDir, {
      content: specContent,
      testLog: testEvidence.testLog,
      diffOutput,
    }, opts.probeDeps ?? {}, opts.projectRoot ?? process.cwd())

    stage = 'formal-gate'
    // Level 2c -- hybrid gdp-wired formal check on annotated stateful source files.
    formalGateResult = await runFormalGate({
      mode: opts.formal ?? 'auto',
      projectRoot: opts.projectRoot ?? process.cwd(),
      files: reviewed_files,
      revision: reviewedHead,
      io: opts.formalIO,
    })
    if (formalGateResult.blocking_issues.length > 0 || formalGateResult.advisory_notes.length > 0 || formalGateResult.verdict_floor) {
      const mergedBlocking = [...resultWithProbe.result.blocking_issues, ...formalGateResult.blocking_issues]
      const mergedNotes = [...(resultWithProbe.result.advisory_notes ?? []), ...formalGateResult.advisory_notes]
      let nextVerdict = normalizeGateVerdict(resultWithProbe.result.verdict)
      if (formalGateResult.verdict_floor === 'BLOCK') nextVerdict = 'BLOCK'
      else if (formalGateResult.verdict_floor === 'REQUEST_REVIEWERS' && nextVerdict !== 'BLOCK') {
        nextVerdict = 'REQUEST_REVIEWERS'
      }
      resultWithProbe = {
        ...resultWithProbe,
        result: {
          ...resultWithProbe.result,
          verdict: nextVerdict,
          blocking_issues: mergedBlocking,
          advisory_notes: mergedNotes,
          ...(formalGateResult.verdict_floor
            ? { next_action: 'Resolve gdp-wired formal verification findings and rerun gate-code' }
            : {}),
        },
      }
    }
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err)
    const safeMessage = sanitizeDiagnostic(rawMessage)
    const stageTag = `(stage=${stage})`
    const detail = safeMessage.endsWith(stageTag)
      ? safeMessage
      : `${safeMessage || 'empty error output'} ${stageTag}`
    const wrapped = new Error(detail)
    try {
      recordFailClosedBlock(`Seal adapter failure: ${detail}`)
    } catch (writeErr) {
      // Keep the SEAL error as the reported cause; the pending marker keeps the change blocked.
      throw withFailClosedWriteError(wrapped, writeErr)
    }
    throw wrapped
  }

  // Replay and review run tests and tools; a tracked file they wrote would leave this verdict
  // bound to a diff that no longer exists, so stop instead of recording it.
  // Final revalidation. An aborted run publishes no verdict of its own; a prior one is superseded by a
  // stated BLOCK. A read that throws here (diff collection, the approved spec source, the revision)
  // aborts the same way and keeps its own error as the reported cause.
  const recorded = hadPriorVerdict ? 'the prior verdict is superseded by BLOCK' : 'no verdict recorded'
  let abort: { err: unknown; reason: string } | undefined
  try {
    if (reviewedCodeDiff(opts.changeDir, diffOpts) !== diffOutput) {
      const reason = 'Reviewed diff changed during gate-code (a test or tool modified tracked files)'
      abort = { err: new Error(`${reason}; ${recorded} -- rerun the gate`), reason }
    } else if (lightweight) {
      const fresh = readLightweight()
      if (fresh?.source !== lightweight.source || fresh.sha256 !== lightweight.sha256) {
        const reason = 'Approved Lightweight spec binding changed during gate-code'
        abort = { err: new Error(`${reason}; ${recorded}`), reason }
      } else if (reviewedCodeHead(opts.changeDir) !== reviewedHead) {
        const reason = 'Reviewed revision changed during gate-code'
        abort = { err: new Error(`${reason}; ${recorded}`), reason }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    abort = { err, reason: `Final revalidation failed during gate-code: ${message}` }
  }
  if (abort) failWithoutVerdict(abort.err, abort.reason, ABORTED_RUN_ISSUE)

  // Build verdict entry for phase.json using the final effective verdict
  const verdictEntry: VerdictEntry = {
    verdict: normalizeGateVerdict(resultWithProbe.result.verdict),
    bound_diff_sha256: diffSha256,
    evidence_bound: {
      test_log_sha256: testEvidence.sha256,
      ...(testEvidence.records.length ? { test_records: testEvidence.records } : {}),
      build_log_sha256: null,
    },
  }

  // The commit the reviewed working-tree change was based on; with the diff hash it ties a review to
  // the exact change. A repository with no commit yet has no base to name.
  const base = reviewedHead ?? (() => { try { return reviewedCodeHead(opts.changeDir) } catch { return undefined } })()
  const appliesTo = { base: base ?? 'unknown', diff_sha256: diffSha256 }
  const reviewRequest = verdictEntry.verdict === 'REQUEST_REVIEWERS' ? buildReviewRecord({
    base,
    diffSha256,
    blockingIssues: resultWithProbe.result.blocking_issues,
    advisoryNotes: resultWithProbe.result.advisory_notes,
    assumptions: (resultWithProbe.result as Record<string, unknown>).assumptions_detected as string[] | undefined,
    knownLimitations: selfCheck.known_limitations,
    unresolvedAssumptions: selfCheck.unresolved_assumptions,
    testRecords: testEvidence.records,
    nextAction: REQUEST_REVIEWERS_NEXT_ACTION,
    fullTextIn: 'this verdict file (blocking_issues, advisory_notes, assumptions_detected) or self-check.md',
  }) : undefined

  // Commit all required state before clearing the pending recheck marker (and before exposing
  // a new PASS receipt): Lightweight trust memory -> phase.json -> verdict receipt -> clear marker.
  // If any write fails, the pending marker remains on disk (keeping finish and gate-pipeline blocked)
  // and the write error is rethrown without swallowing it.
  try {
    if (lightweight) {
      // Lightweight observations must be based on the final validated binding.
      persistTrustMemory()
    }
    if (!opts.taskId && existsSync(join(opts.changeDir, 'phase.json'))) {
      recordGateVerdict(opts.changeDir, verdictEntry)
    }
    const verdictDir = join(opts.changeDir, '.harness', 'gate-verdicts')
    mkdirSync(verdictDir, { recursive: true })
    writeFileSync(join(verdictDir, `${nextVerdictTimestamp(verdictDir)}.json`), JSON.stringify({ ...resultWithProbe.result, ...verdictEntry,
      reviewed_files, regression_evidence: Boolean(regression), red_green_evidence: Boolean(redGreen), applies_to: appliesTo,
      ...(reviewRequest ? { review_request: reviewRequest } : {}),
      ...(originalSealVerdict ? { original_seal_verdict: originalSealVerdict } : {}),
      ...(lightweight ? {
        spec_source: { source: lightweight.source, sha256: lightweight.sha256 },
        bound_head_sha: reviewedHead,
      } : {}),
      ...(opts.taskId ? { task_id: opts.taskId } : {}) }, null, 2))
    clearRecheckPending()
    clearDeadMarkers()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    try {
      recordFailClosedBlock(`Verdict publication failure: ${message}`)
    } catch (writeErr) {
      // Pending recheck marker remains on disk so finish and gate-pipeline stay blocked.
      throw withFailClosedWriteError(err, writeErr)
    }
    throw err
  }

  // Detect LLM hint from assumptions
  if (opts.llmProvider !== undefined) {
    const assumptions = (sealResult as Record<string, unknown>).assumptions_detected as string[] | undefined
    if (assumptions?.some(a => typeof a === 'string' && a.includes('L2') && (a.includes('not reviewed') || a.includes('error')))) {
      llmHint = '💡 Tip: Set an API key env var (MINIMAX_PLAN_KEY, FIREWORKS_API_KEY, GEMINI_API_KEY, etc.) to enable LLM review.'
    }
  }

  return {
    verdict: normalizeGateVerdict(resultWithProbe.result.verdict),
    trust_score: resultWithProbe.result.trust_score,
    bound_diff_sha256: diffSha256,
    blocking_issues: resultWithProbe.result.blocking_issues,
    next_action: resultWithProbe.result.next_action,
    advisory_notes: resultWithProbe.result.advisory_notes,
    ...(originalSealVerdict ? { original_seal_verdict: originalSealVerdict } : {}),
    llm_hint: llmHint,
    reviewed_files,
  }
}

type ProbeOutcome =
  | { pinned: true; survivors: string[] }
  | { pinned: false; survivors: string[] }
  | { skipped: true; reason: string }

type ProbeOpt = {
  criterion: string
  test_file: string
  run_command: [string, string[]]
  workdir: string
  cap?: number
  /** How a failing run proves an assertion failed; see probeRunner. */
  assertion_evidence?: 'bun' | 'output-text'
  failure_pattern?: RegExp
  timeout_ms?: number
}

export type CheckTestPinsBehaviorFn = (opts: ProbeOpt) => Promise<ProbeOutcome>

export type ValidateWithProbeFn = (
  spec: string | null,
  testLog: string,
  diff: string,
  probeOpts: ProbeOpt[],
) => Promise<{
  issues: Array<{ type: string; evidence: string; trust_deduction?: number }>
  coverage: Array<{ criterion: string; pinned?: boolean }>
}>

export interface ProbePlanTasksDeps {
  validateWithProbe?: ValidateWithProbeFn
  checkTestPinsBehavior?: CheckTestPinsBehaviorFn
}

/**
 * Level 2b mutation-probe integration. Reads plan.json (if present), and for each task that
 * carries a `test`, confirms the test actually pins its behavior.
 *
 * Primary path: routes through `SpecCoverageValidator.validateWithProbe`, matching each task's
 * `acceptance` text against the Level-1 spec-coverage criteria `Seal.review()` already found in
 * spec.md — this reuses seal-gate's own per-criterion, capped trust-deduction policy
 * (`min(8, 20 - already_deducted)`) instead of a second, separately-invented one.
 *
 * Fallback path: `task.acceptance`'s wording won't always substring-match spec.md's criterion
 * text (they're two independently-written documents). A task whose criterion never matched any
 * Level-1-covered entry would otherwise be silently skipped by `validateWithProbe` — worse than
 * before this integration existed (no probe, no warning). Any such task is mutation-probed
 * directly via `checkTestPinsBehavior` instead, with a flat trust deduction, so a text-matching
 * miss never means silent no-op.
 */
export async function probePlanTasks<T extends { advisory_notes?: string[]; trust_score: number }>(
  result: T,
  changeDir: string,
  spec: { content: string | null; testLog: string; diffOutput: string },
  deps: ProbePlanTasksDeps = {},
  projectRoot: string = process.cwd(),
): Promise<{ result: T; probed: boolean }> {
  const planPath = join(changeDir, 'plan.json')
  if (!existsSync(planPath)) {
    return { result, probed: false }
  }

  let plan: ReturnType<typeof readPlanJson>
  try {
    plan = readPlanJson(changeDir)
  } catch {
    return { result, probed: false }
  }

  const testTasks = plan.tasks.filter(t => t.test && (t.status === 'complete' || t.status === 'in_progress'))
  if (testTasks.length === 0) {
    return { result, probed: false }
  }

  let validateWithProbe = deps.validateWithProbe
  let checkTestPinsBehavior = deps.checkTestPinsBehavior
  if (!validateWithProbe || !checkTestPinsBehavior) {
    try {
      const mod = (await import('seal-gate')) as {
        SpecCoverageValidator?: { validateWithProbe: ValidateWithProbeFn }
        checkTestPinsBehavior?: CheckTestPinsBehaviorFn
      }
      validateWithProbe ??= mod.SpecCoverageValidator?.validateWithProbe
      checkTestPinsBehavior ??= mod.checkTestPinsBehavior
    } catch {
      return { result, probed: false } // seal-gate <0.5 lacks it
    }
  }
  if (!validateWithProbe || !checkTestPinsBehavior) return { result, probed: false }

  const advisory = [...(result.advisory_notes ?? [])]
  let trustDrop = 0

  const probeOpts: Array<{ taskId: string; opt: ProbeOpt }> = []
  // What each probe made outside the project (a build or cache folder) goes once every mutation has run.
  const cleanups: Array<() => void> = []
  // Runs whose evidence could not be read are reported apart from kills and survivors, per task, before cleanup.
  const invalids: Array<{ taskId: string; read: () => string[] }> = []
  try {
    for (const task of testTasks) {
      const testFile = resolve(join(projectRoot, task.test))
      if (!existsSync(testFile)) {
        advisory.push(`mutation-probe: ${task.id} — test file not found: ${task.test}`)
        continue
      }
      // The probe runs the project's own configured test runner, not one fixed tool.
      const runner = probeRunner(projectRoot, testFile)
      if ('skip' in runner) {
        advisory.push(`mutation-probe: ${task.id} — not probed: ${runner.skip}`)
        continue
      }
      const { cleanup, invalid, ...run } = runner
      if (cleanup) cleanups.push(cleanup)
      if (invalid) invalids.push({ taskId: task.id, read: invalid })
      probeOpts.push({
        taskId: task.id,
        opt: {
          criterion: task.acceptance,
          test_file: testFile,
          workdir: projectRoot,
          cap: 1, // pinned/unpinned is binary — one survivor is already proof, stop probing
          ...run,
        },
      })
    }
    if (probeOpts.length === 0) {
      return advisory.length === (result.advisory_notes?.length ?? 0)
        ? { result, probed: false }
        : { result: { ...result, advisory_notes: advisory }, probed: true }
    }

    const matchedTaskIds = new Set<string>()
    try {
      const probeResult = await validateWithProbe(spec.content, spec.testLog, spec.diffOutput, probeOpts.map(p => p.opt))
      for (const issue of probeResult.issues) {
        if (issue.type !== 'SPEC_UNTESTED') continue // Level-1 issues already counted by Seal.review() itself
        advisory.push(`mutation-probe: ${issue.evidence}`)
        trustDrop += issue.trust_deduction ?? 0
      }
      for (const { taskId, opt } of probeOpts) {
        const entry = probeResult.coverage.find(
          c => c.pinned !== undefined && c.criterion.includes(opt.criterion.slice(0, 100)),
        )
        if (entry) matchedTaskIds.add(taskId)
      }
    } catch {
      // validateWithProbe itself failed — every task falls through to the direct fallback below.
    }

    // Fallback: any task whose criterion text never matched a Level-1 coverage entry (including
    // every task, if validateWithProbe threw) is probed directly rather than silently dropped.
    for (const { taskId, opt } of probeOpts) {
      if (matchedTaskIds.has(taskId)) continue
      let outcome: ProbeOutcome
      try {
        outcome = await checkTestPinsBehavior(opt)
      } catch {
        continue
      }
      if ('skipped' in outcome && outcome.skipped) continue
      if ('pinned' in outcome && outcome.pinned === false) {
        advisory.push(
          `mutation-probe (fallback — criterion unmatched in spec.md): ${taskId} — test does NOT pin its behavior (SPEC_UNTESTED); ${outcome.survivors.length} survivor(s)`,
        )
        trustDrop += 3
      }
    }

  } finally {
    for (const { taskId, read } of invalids) {
      let runs: string[] = []
      try { runs = read() } catch { /* an unreadable log adds no note */ }
      if (runs.length) {
        // One line per run; the count is of runs, the listed reasons are distinct.
        advisory.push(`mutation-probe: ${taskId} — ${runs.length} probe run(s) had invalid Maven evidence and counted as neither kill nor survivor: ${[...new Set(runs)].join('; ')}`)
      }
    }
    for (const cleanup of cleanups) {
      try { cleanup() } catch { /* a folder that cannot be removed does not change the verdict */ }
    }
  }

  if (advisory.length === (result.advisory_notes?.length ?? 0) && trustDrop === 0) return { result, probed: true }

  return {
    result: {
      ...result,
      advisory_notes: advisory,
      trust_score: Math.max(0, result.trust_score - trustDrop),
    },
    probed: true,
  }
}

function findSpecContent(changeDir: string): string | null {
  const specsDir = join(changeDir, 'specs')
  if (!existsSync(specsDir)) return null
  try {
    const subdirs = readdirSync(specsDir)
    for (const sub of subdirs) {
      const specFile = join(specsDir, sub, 'spec.md')
      if (existsSync(specFile)) return readFileSync(specFile, 'utf-8')
    }
  } catch { /* */ }
  return null
}
