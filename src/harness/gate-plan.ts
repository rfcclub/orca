import { createHash } from 'crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { sha256String } from './phase-json.js'
import { GATE_VERDICTS, normalizeGateVerdict, type GateVerdict, type PlanJson } from './types.js'
import { decideForgeGateVerdict } from './forge-gate-decision.js'
import { validatePlanGraph } from './plan-graph.js'
import { readApprovedSpecSource, type SpecSourceBinding } from '../verify/spec-source.js'
import { BUG_APPROVAL_EXEMPT_STATUS, BUG_INTENT_PREAMBLE } from '../issue/folder.js'

export class GatePlanError extends Error {}
export class GatePlanInputError extends Error {}

export interface ForgeGatePlanResult {
  verdict: GateVerdict
  plan_format: 'forge'
  seal_plan_version: number | null
  bound_artifact_sha256: string
  bound_parent_sha256?: string
  missing_fields: string[]
  blocking_issues: Array<{ type: string; severity: string; evidence: string; rule_id?: string; criterion_ref?: string }>
  non_blocking_issues: Array<{ type: string; severity: string; evidence: string; rule_id?: string; criterion_ref?: string }>
  deterministic_findings: Array<{ type: string; severity: string; evidence: string; rule_id?: string; criterion_ref?: string }>
  advisory_notes: string[]
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Identifies which sealPlanVersion: 1 adapter fields are absent from a Forge plan payload. */
export function detectMissingForgeAdapterFields(plan: unknown, parent?: unknown): string[] {
  const missing: string[] = []
  const p = asObject(plan)
  const root = asObject(parent)
  if (p?.sealPlanVersion !== 1) missing.push('sealPlanVersion: 1 (plan)')
  if (root && root.sealPlanVersion !== 1) missing.push('sealPlanVersion: 1 (parent)')
  if (root && !Array.isArray(p?.effects)) missing.push('effects (part plan)')
  if (root && Array.isArray(p?.claims)) {
    const outcomes = (p.claims as unknown[]).map(asObject).filter(c => c && (c.section === 'VERIFY' || c.section === 'FAILS'))
    if (outcomes.length > 0 && outcomes.every(c => !Array.isArray(c!.covers))) {
      missing.push('covers (child VERIFY/FAILS claims)')
    }
  }
  if (root && Array.isArray(root.claims)) {
    const preserves = (root.claims as unknown[]).map(asObject).filter(c => c && c.section === 'PRESERVE')
    if (preserves.some(c => !asObject(c!.constraint))) {
      missing.push('constraint (parent PRESERVE claims)')
    }
  }
  return missing
}

const CODE_TO_GATE_VERDICT: readonly GateVerdict[] = ['PASS', 'PASS_WITH_WARNINGS', 'REVISE', 'REQUEST_REVIEWERS', 'BLOCK']
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

/** Maps a normalized GateVerdict to its integer code; unknown names return -1 (fails closed to BLOCK). */
export function forgeVerdictToCode(verdict: string): number {
  return CODE_TO_GATE_VERDICT.indexOf(verdict as GateVerdict)
}

function readJsonFile(path: string, label: string): { sha256: string; parsed: unknown } {
  if (!existsSync(path)) throw new GatePlanInputError(`${label} not found: ${path}`)
  const bytes = readFileSync(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let text: string
  try {
    text = STRICT_UTF8.decode(bytes)
  } catch (err) {
    throw new GatePlanInputError(`Invalid UTF-8 in ${label} (${path}): ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    return { sha256, parsed: JSON.parse(text) }
  } catch (err) {
    throw new GatePlanInputError(`Invalid JSON in ${label} (${path}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Evaluates a Forge plan JSON (and optional parent goal JSON) via Seal's structured Forge plan review. */
export async function runForgeGatePlan(input: { planPath: string; parentPlanPath?: string }): Promise<ForgeGatePlanResult> {
  const planFile = readJsonFile(input.planPath, 'plan')
  const parentFile = input.parentPlanPath ? readJsonFile(input.parentPlanPath, 'parent plan') : undefined
  const { reviewForgePlan } = await import('seal-gate')
  let sealed: ReturnType<typeof reviewForgePlan>
  try {
    sealed = reviewForgePlan(planFile.parsed, parentFile?.parsed)
  } catch (err) {
    if (err instanceof TypeError) throw new GatePlanInputError(err.message)
    throw err
  }
  const missingFields = detectMissingForgeAdapterFields(planFile.parsed, parentFile?.parsed)
  const planObj = asObject(planFile.parsed)
  const parentObj = asObject(parentFile?.parsed)
  const hasV1 = planObj?.sealPlanVersion === 1 && (!parentFile || parentObj?.sealPlanVersion === 1)
  const normalizedVerdict = normalizeGateVerdict(sealed.verdict)
  const sealCode = forgeVerdictToCode(normalizedVerdict)
  // Proven in forge-gate-decision.ts: unknown -> BLOCK (4); missing v1 escalates PASS/PASS_WITH_WARNINGS -> REQUEST_REVIEWERS (3).
  const finalCode = decideForgeGateVerdict(sealCode, hasV1 ? 1 : 0)
  const verdict: GateVerdict = CODE_TO_GATE_VERDICT[finalCode] ?? 'BLOCK'
  const blocking = [...sealed.blocking_issues]
  if (!hasV1 && (sealCode === 0 || sealCode === 1)) {
    blocking.push({
      type: 'AMBIGUITY',
      severity: 'HIGH',
      rule_id: 'FP008',
      evidence: `Forge native JSON is missing version 1 Seal adapter fields: ${missingFields.join(', ')}.`,
      is_blocking: true,
      layer: 'L1',
      source: 'core',
    })
  }
  const advisoryNotes: string[] = []
  if (!hasV1 || missingFields.length > 0) {
    advisoryNotes.push(
      `Missing sealPlanVersion: 1 adapter fields (${missingFields.join(', ')}). ` +
      'Forge native PlanSpec does not emit these fields yet or include them in its signed digest (tracked in rfcclub/forge#468).',
    )
  }
  return {
    verdict,
    plan_format: 'forge',
    seal_plan_version: typeof planObj?.sealPlanVersion === 'number' ? planObj.sealPlanVersion : null,
    bound_artifact_sha256: planFile.sha256,
    ...(parentFile ? { bound_parent_sha256: parentFile.sha256 } : {}),
    missing_fields: missingFields,
    blocking_issues: blocking,
    non_blocking_issues: sealed.non_blocking_issues,
    deterministic_findings: sealed.deterministic_findings,
    advisory_notes: advisoryNotes,
  }
}

export interface LockedCriterion {
  id: string
  text: string
  source_file: string
  source_line: number
}

export interface GatePlanResult {
  verdict: GateVerdict
  trust_score: number
  artifact: 'plan.json' | 'tasks.md'
  bound_artifact_sha256: string
  criteria_count: number
  blocking_issues: Array<{ type: string; severity: string; evidence: string; rule_id?: string }>
  next_action: string
  advisory_notes?: string[]
  /** How the intent was admitted: a recorded approval, or the generated approval-exempt bug marker. */
  intent_approval?: 'approved' | 'bug-exempt'
}

/** True only when intent.md carries the `## Intent Approval` record with `Status: APPROVED`. */
export function hasApprovalRecord(intentText: string): boolean {
  const section = [...intentText.matchAll(/^##\s+Intent Approval\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/gm)].at(-1)
  return section !== undefined && /^Status:\s*APPROVED\s*$/m.test(section[1])
}

/**
 * True only for an intent generated from a bug issue that needs no approval (the PR approval is
 * the gate): the layout written by the issue folder code must be intact. That is the title line,
 * the `Issue: owner/repo#N` line, the generated bug preamble, and a final `## Intent Approval`
 * section holding exactly the exempt status line and the date. Any other prose, a missing or
 * changed marker, or anything after the section is not an exemption. This is never true for an
 * intent that hasApprovalRecord already accepts, and it grants no approval: it only admits
 * gate-plan's plan review.
 */
export function isApprovalExemptBugIntent(intentText: string): boolean {
  const lines = intentText.replace(/\r\n/g, '\n').split('\n')
  if (!/^# Intent: \S/.test(lines[0] ?? '')) return false
  if (!/^Issue: [^\s#]+\/[^\s#]+#\d+$/.test(lines[2] ?? '')) return false
  if (lines[4] !== BUG_INTENT_PREAMBLE) return false
  const headings = lines.reduce<number[]>((acc, l, i) => (/^##\s+Intent Approval\s*$/.test(l) ? [...acc, i] : acc), [])
  const last = headings.at(-1)
  if (last === undefined) return false
  const section = lines.slice(last + 1)
  if (section.some(l => /^##\s/.test(l))) return false
  const body = section.map(l => l.trimEnd()).filter(Boolean)
  return body.length === 2 && body[0] === BUG_APPROVAL_EXEMPT_STATUS && /^Date: \d{4}-\d{2}-\d{2}$/.test(body[1]!)
}

/** Locked criteria = the bullets under `## Success Criteria`, one per bullet, in order. */
export function extractLockedCriteria(intentText: string, sourceFile: string): LockedCriterion[] {
  const lines = intentText.split('\n')
  const start = lines.findIndex(l => /^##\s+Success criteria\s*$/i.test(l))
  if (start === -1) return []
  const criteria: LockedCriterion[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break
    const bullet = /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(lines[i])
    if (bullet) {
      criteria.push({ id: `SC-${criteria.length + 1}`, text: bullet[1], source_file: sourceFile, source_line: i + 1 })
    }
  }
  return criteria
}

async function defaultWireLlm(provider: string | undefined): Promise<void> {
  try {
    const { createReviewer, Seal } = await import('seal-gate')
    if (typeof createReviewer === 'function') {
      Seal.withLLM(createReviewer({ provider: provider || undefined }) as never)
    }
  } catch {
    // seal-gate < 0.4.0 has no createReviewer — run without an LLM reviewer
  }
}

export async function runGatePlan(opts: {
  changeDir: string
  /** Given only with `--llm`; an empty string means auto-detect. Absent means no LLM reviewer. */
  llmProvider?: string
  sealReviewFn?: (input: unknown) => Promise<unknown>
  wireLlm?: (provider: string | undefined) => Promise<void>
}): Promise<GatePlanResult | { verdict: 'NOT_APPLICABLE'; spec_source: SpecSourceBinding; criteria_count: number }> {
  const intentPath = join(opts.changeDir, 'intent.md')
  const intentText = existsSync(intentPath) ? readFileSync(intentPath, 'utf-8') : ''
  const lightweight = readApprovedSpecSource(opts.changeDir, intentText)
  if (lightweight) return {
    verdict: 'NOT_APPLICABLE',
    spec_source: { source: lightweight.source, sha256: lightweight.sha256 },
    criteria_count: lightweight.ids.length,
  }
  const approved = hasApprovalRecord(intentText)
  const exemptBug = !approved && isApprovalExemptBugIntent(intentText)
  if (!approved && !exemptBug) {
    throw new GatePlanError('intent has no approval record — gate-plan runs only for an approved intent or an approval-exempt bug intent generated by orca issue open')
  }

  const criteria = extractLockedCriteria(intentText, 'intent.md')
  if (criteria.length === 0) {
    throw new GatePlanError('success criteria cannot be locked — the intent has no bullets under "## Success Criteria"' +
      (exemptBug ? ' (add a "## Success Criteria" section with bullets to the issue body, or in intent.md above the "## Intent Approval" section)' : ''))
  }

  const artifact = existsSync(join(opts.changeDir, 'plan.json'))
    ? 'plan.json'
    : existsSync(join(opts.changeDir, 'tasks.md')) ? 'tasks.md' : null
  if (artifact === null) {
    throw new GatePlanError('plan artifact missing — the change needs plan.json or tasks.md')
  }
  const artifactText = readFileSync(join(opts.changeDir, artifact), 'utf-8')
  if (artifact === 'plan.json') {
    // A broken task graph never reaches the reviewer (#17): IDs, edges, cycles and file scope.
    let parsed: unknown
    try { parsed = JSON.parse(artifactText) } catch { parsed = undefined }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as PlanJson).tasks)) {
      const graphErrors = validatePlanGraph(parsed as PlanJson)
      if (graphErrors.length) throw new GatePlanError(`plan.json task graph is invalid: ${graphErrors.join('; ')}`)
    }
  }

  // Always regenerated from the approved intent; never read back as input.
  const harnessDir = join(opts.changeDir, '.harness')
  mkdirSync(harnessDir, { recursive: true })
  writeFileSync(join(harnessDir, 'locked-criteria.json'), JSON.stringify(criteria, null, 2) + '\n')

  let reviewFn = opts.sealReviewFn
  if (opts.llmProvider !== undefined) await (opts.wireLlm ?? defaultWireLlm)(opts.llmProvider)
  if (!reviewFn) {
    const { Seal } = await import('seal-gate')
    reviewFn = (input: unknown) => Seal.review(input as Parameters<typeof Seal.review>[0])
  }

  const sealResult = await reviewFn({
    artifact_type: 'plan_review',
    spec: intentText,
    output: artifactText,
    evidence: { diff: '', test_log: '', build_log: '', references: [] },
    context: { agent_id: 'orca-agent', agent_role: 'planner', locked_criteria: criteria },
  }) as {
    verdict: GateVerdict
    trust_score: number
    blocking_issues?: GatePlanResult['blocking_issues']
    next_action?: string
    advisory_notes?: string[]
  }

  const result: GatePlanResult = {
    verdict: normalizeGateVerdict(sealResult.verdict),
    trust_score: sealResult.trust_score,
    artifact,
    bound_artifact_sha256: sha256String(artifactText),
    criteria_count: criteria.length,
    blocking_issues: sealResult.blocking_issues ?? [],
    next_action: sealResult.next_action ?? '',
    advisory_notes: sealResult.advisory_notes,
    intent_approval: approved ? 'approved' : 'bug-exempt',
  }

  const verdictDir = join(harnessDir, 'gate-verdicts')
  mkdirSync(verdictDir, { recursive: true })
  writeFileSync(join(verdictDir, `${Date.now()}-plan.json`), JSON.stringify({ kind: 'plan', ...result }, null, 2))
  return result
}

export interface LatestVerdicts {
  code?: { verdict: GateVerdict; trust_score?: number; bound_diff_sha256?: string; bound_head_sha?: string; spec_source?: SpecSourceBinding; invalid_receipt?: boolean; raw_verdict?: unknown; harness_unwritable?: boolean }
  plan?: { verdict: GateVerdict; trust_score?: number }
}

export const KNOWN_GATE_VERDICTS: ReadonlySet<string> = new Set(GATE_VERDICTS)

/**
 * Directory of per-invocation pending-recheck markers. Each gate-code run writes its own file here
 * and removes only that file, so one finished run can never clear the signal of an overlapping run.
 */
export function recheckPendingPath(changeDir: string): string {
  return join(changeDir, '.harness', '.gate-code-recheck-pending')
}

/**
 * True while any recheck is in flight or has crashed without finishing. A legacy single-file marker,
 * a non-empty marker directory, or a path that cannot be inspected all count as pending (fail closed).
 */
export function hasPendingRecheck(changeDir: string): boolean {
  const path = recheckPendingPath(changeDir)
  if (!existsSync(path)) return false
  try {
    return statSync(path).isDirectory() ? readdirSync(path).length > 0 : true
  } catch {
    return true
  }
}

/**
 * True when the change's `.harness` directory or the pending-marker directory inside it exists but
 * cannot be written. gate-code invalidates a prior verdict by writing its pending marker there before
 * any review; when it cannot, a rerun dies
 * before it can supersede anything, so no recorded verdict may be treated as current (fail closed).
 */
export function harnessUnwritable(changeDir: string): boolean {
  // The marker's own directory is checked too: it can exist (empty) and refuse writes while
  // `.harness` itself stays writable, and then no marker can be created there either.
  for (const dir of [join(changeDir, '.harness'), recheckPendingPath(changeDir)]) {
    if (!existsSync(dir)) continue
    try {
      accessSync(dir, constants.W_OK | constants.X_OK)
    } catch {
      return true
    }
  }
  return false
}

/** Numeric-prefix ordering so timestamp filenames sort chronologically across digit-width boundaries. */
function compareVerdictFiles(a: string, b: string): number {
  const ma = /^(\d+)/.exec(a)
  const mb = /^(\d+)/.exec(b)
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1])
    if (diff !== 0) return diff
  }
  return a.localeCompare(b)
}

/**
 * Verdict severity order derived directly from pipeline-gate.ts decision precedence:
 * PASS (0) < PASS_WITH_WARNINGS (1) < REVISE (2, HOLD; escalates at >=3) < REQUEST_REVIEWERS (3, immediate escalate) < BLOCK (4, immediate HOLD).
 * Unknown verdicts default to 4 (HOLD) so they are never silently dropped.
 */
const VERDICT_SEVERITY: Readonly<Record<string, number>> = {
  PASS: 0,
  PASS_WITH_WARNINGS: 1,
  REVISE: 2,
  REQUEST_REVIEWERS: 3,
  BLOCK: 4,
}

function verdictSeverity(verdict: string | undefined): number {
  return verdict === undefined ? -1 : (VERDICT_SEVERITY[verdict] ?? 4)
}

/**
 * Latest code verdict and latest plan verdict of a change; plan records carry `kind: "plan"`.
 * Distinguishes missing history (returns `{}`) from present-but-invalid history (unrecognized
 * verdict or corrupt JSON receipt is normalized to an explicit BLOCK state). An in-progress
 * recheck marker (`.harness/.gate-code-recheck-pending`) always resolves `latest.code` to BLOCK, and so
 * does a recorded code verdict whose `.harness` directory cannot be written (see harnessUnwritable).
 */
export function readLatestVerdicts(changeDir: string): LatestVerdicts {
  const verdictDir = join(changeDir, '.harness', 'gate-verdicts')
  const latest: LatestVerdicts = {}
  if (existsSync(verdictDir)) {
    let hasChangeLevel = false
    let names: string[]
    try {
      names = readdirSync(verdictDir)
    } catch {
      // A verdict history that exists but cannot be listed is present-but-invalid: fail closed.
      names = []
      latest.code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true }
    }
    for (const file of names.filter(f => f.endsWith('.json')).sort(compareVerdictFiles)) {
      let raw: unknown
      try {
        raw = JSON.parse(readFileSync(join(verdictDir, file), 'utf-8'))
      } catch {
        latest.code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true }
        continue
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        latest.code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true }
        continue
      }
      const record = raw as Record<string, unknown>
      if (record.kind === 'plan') {
        if (typeof record.verdict === 'string') record.verdict = normalizeGateVerdict(record.verdict)
        latest.plan = record as LatestVerdicts['plan']
        continue
      }

      const rawVerdict = record.verdict
      const normalized = typeof rawVerdict === 'string' ? normalizeGateVerdict(rawVerdict) : undefined
      const isKnown = normalized !== undefined && KNOWN_GATE_VERDICTS.has(normalized)
      const effective: NonNullable<LatestVerdicts['code']> = isKnown
        ? ({ ...record, verdict: normalized } as NonNullable<LatestVerdicts['code']>)
        : ({ ...record, verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, raw_verdict: rawVerdict } as NonNullable<LatestVerdicts['code']>)

      const failing = effective.verdict !== 'PASS' && effective.verdict !== 'PASS_WITH_WARNINGS'
      if (!record.task_id) {
        // A change-level review covers the whole diff, so a newer one supersedes earlier receipts.
        hasChangeLevel = true
        latest.code = effective
      } else if ((failing || hasChangeLevel) &&
                 verdictSeverity(effective.verdict) > verdictSeverity(latest.code?.verdict)) {
        // A failing task receipt (REVISE, REQUEST_REVIEWERS, BLOCK, invalid) raises the verdict the
        // same way whether or not a change-level receipt came before it. A passing task receipt never
        // stands in for a missing change-level verdict and never lowers one.
        latest.code = effective
      }
    }
  }
  if (hasPendingRecheck(changeDir)) {
    latest.code = { verdict: 'BLOCK', trust_score: 0 }
  }
  if (latest.code && harnessUnwritable(changeDir)) {
    latest.code = { verdict: 'BLOCK', trust_score: 0, harness_unwritable: true }
  }
  return latest
}
