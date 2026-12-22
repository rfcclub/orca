import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import type {
  CheckerAttestation,
  FormalReport,
  FormalVerificationEvidence,
  GdpWiredOptions,
  ReplayAttestation,
  VerifierIO,
} from 'seal-gate/dist/formal/index.js'
import type { GateVerdict } from './types.js'

export type FormalGateMode = 'off' | 'auto' | 'required'

export interface FormalGateIssue {
  type: string
  severity: string
  rule_id: string
  evidence: string
}

export interface FormalGateResult {
  mode: FormalGateMode
  status: 'SKIPPED' | 'NO_LAWS' | 'PARTIAL' | 'PROVEN_CHECKED' | 'FAILED' | 'UNAVAILABLE'
  verdict_floor?: GateVerdict
  laws_checked: number
  proven: number
  refuted: number
  unverified: number
  files: string[]
  proven_files?: string[]
  skipped_files?: string[]
  blocking_issues: FormalGateIssue[]
  advisory_notes: string[]
  evidence?: FormalVerificationEvidence[]
  reports?: FormalReport[]
}

export interface FormalGateOptions {
  mode?: FormalGateMode
  projectRoot: string
  files: string[]
  revision?: string
  gdpWired?: Partial<GdpWiredOptions>
  requireStatefulLaws?: boolean
  timeoutMs?: number
  io?: VerifierIO
}

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.py': 'python',
  '.rb': 'ruby',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.go': 'go',
  '.rs': 'rust',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
}

const GDP_LAW_LINE = /^\s*(?:\/\/|\/\*+|#|--)\s*gdp:\s*(?:law|step|two runs|leads to)\s+([^:\n]+?)\s*:/gim
const TEST_OR_DOC_PATH = /(?:^|\/)(?:tests?|__tests__|specs?|docs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.md$/i
const STATEFUL_RULE_PATTERN = /\b(?:budget|quota|cap|rateLimit|rate_limit|allowance|stateMachine|transition|entitlement|permission|cooldown|balance|maxAttempts)\b/i

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .filter(k => obj[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`
}

const shaJson = (v: unknown): string => createHash('sha256').update(canonicalJson(v)).digest('hex')
const shaBytes = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export function extractGdpLawNames(source: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  const re = new RegExp(GDP_LAW_LINE.source, GDP_LAW_LINE.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const name = m[1]!.trim()
    if (name && !seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/**
 * Adapts gdp-wired-check@0.73+ array reports (`[{ file, report }]`) so Seal 0.6.0-beta.3's
 * `gdpWiredAdapter` (expecting `{ accepted, claims }`) reads live 0.73+ output seamlessly.
 */
export function withGdp073CompatIO(base: VerifierIO): VerifierIO {
  return {
    ...base,
    exec: async (command, args, opts) => {
      const res = await base.exec(command, args, opts)
      if (!res.error && !res.timed_out && command.includes('gdp-wired-check') && args.includes('--json')) {
        try {
          const parsed = JSON.parse(res.stdout) as unknown
          if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object' && 'report' in parsed[0]) {
            const certArg = args[args.length - 1]
            const match = (parsed as Array<{ file?: string; report: unknown }>).find(
              e => typeof e.file === 'string' && certArg && resolve(e.file) === resolve(certArg),
            ) ?? (parsed.length === 1 ? (parsed[0] as { report: unknown }) : undefined)
            if (match?.report) {
              return { ...res, stdout: JSON.stringify(match.report) }
            }
          }
        } catch {
          // Preserve raw stdout so adapter reports TOOL_ERROR honestly.
        }
      }
      return res
    },
  }
}

function resolveInsideRoot(root: string, filePath: string): string | null {
  try {
    const absRoot = realpathSync(resolve(root))
    const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath)
    if (!existsSync(candidate)) return null
    const st = lstatSync(candidate)
    if (st.isSymbolicLink() || !st.isFile()) return null
    const realFile = realpathSync(candidate)
    const rel = relative(absRoot, realFile)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
    return realFile
  } catch {
    return null
  }
}

export async function runFormalGate(opts: FormalGateOptions): Promise<FormalGateResult> {
  const mode: FormalGateMode = opts.mode ?? 'auto'
  const resultBase = (over: Partial<FormalGateResult> = {}): FormalGateResult => ({
    mode,
    status: 'SKIPPED',
    laws_checked: 0,
    proven: 0,
    refuted: 0,
    unverified: 0,
    files: [],
    blocking_issues: [],
    advisory_notes: [],
    ...over,
  })
  if (mode === 'off') return resultBase({ status: 'SKIPPED' })

  const groups = new Map<string, Array<{ relPath: string; absPath: string; sha256: string; laws: string[] }>>()
  const readableSourceFiles: string[] = []
  const unreadableSourceFiles: string[] = []
  const unannotatedStatefulFiles: string[] = []
  let hasStateful = false

  for (const relPath of opts.files) {
    if (!relPath || TEST_OR_DOC_PATH.test(relPath)) continue
    const ext = extname(relPath).toLowerCase()
    const lang = EXT_TO_LANG[ext]
    if (!lang) continue
    const absPath = resolveInsideRoot(opts.projectRoot, relPath)
    if (!absPath) {
      unreadableSourceFiles.push(relPath)
      continue
    }
    const bytes = readFileSync(absPath)
    const content = bytes.toString('utf8')
    const fileStateful = STATEFUL_RULE_PATTERN.test(content)
    if (fileStateful) hasStateful = true
    readableSourceFiles.push(relPath)
    const laws = extractGdpLawNames(content)
    if (laws.length === 0) {
      if (fileStateful) unannotatedStatefulFiles.push(relPath)
      continue
    }
    const list = groups.get(lang) ?? []
    list.push({ relPath, absPath, sha256: shaBytes(bytes), laws })
    groups.set(lang, list)
  }

  const blocking_issues: FormalGateIssue[] = []
  const advisory_notes: string[] = []
  let unverified = 0
  let verdict_floor: GateVerdict | undefined
  const raiseFloor = (candidate: GateVerdict) => {
    if (!verdict_floor) verdict_floor = candidate
    else if (candidate === 'BLOCK') verdict_floor = 'BLOCK'
  }

  if (unreadableSourceFiles.length > 0) {
    if (mode === 'required') {
      unverified += unreadableSourceFiles.length
      blocking_issues.push({
        type: 'MISSING_EVIDENCE',
        severity: 'HIGH',
        rule_id: 'FM-006',
        evidence: `Required formal verification could not read candidate file(s): ${unreadableSourceFiles.join(', ')}`,
      })
      raiseFloor('BLOCK')
    } else {
      advisory_notes.push(`Formal verification skipped unreadable file(s): ${unreadableSourceFiles.join(', ')}`)
    }
  }

  if (unannotatedStatefulFiles.length > 0) {
    if (mode === 'required' && opts.requireStatefulLaws !== false) {
      unverified += unannotatedStatefulFiles.length
      blocking_issues.push({
        type: 'TEST_GAP',
        severity: 'HIGH',
        rule_id: 'FM-005',
        evidence: `Stateful rule patterns in ${unannotatedStatefulFiles.join(', ')} have no // gdp: law invariants`,
      })
      raiseFloor('REQUEST_REVIEWERS')
    } else {
      advisory_notes.push(
        `Stateful rule changes (${unannotatedStatefulFiles.join(', ')}) carry no gdp: law invariants; gdp-wired proof skipped`,
      )
    }
  }

  if (groups.size === 0) {
    return resultBase({
      status: blocking_issues.length > 0 ? 'FAILED' : 'NO_LAWS',
      verdict_floor,
      unverified,
      files: readableSourceFiles,
      ...(unreadableSourceFiles.length > 0 || unannotatedStatefulFiles.length > 0
        ? { skipped_files: [...unreadableSourceFiles, ...unannotatedStatefulFiles] }
        : {}),
      blocking_issues,
      advisory_notes,
    })
  }

  const {
    checkerVerifierFromAttestations,
    evaluateFormalEvidence,
    gdpWiredAdapter,
    nodeVerifierIO,
    replayVerifierFromAttestations,
    runVerifier,
  } = await import('seal-gate/dist/formal/index.js')

  const version = opts.gdpWired?.version ?? '0.73.0'
  const adapter = gdpWiredAdapter({ version, ...(opts.gdpWired ?? {}) })
  const io = withGdp073CompatIO(opts.io ?? nodeVerifierIO())
  const evidenceList: FormalVerificationEvidence[] = []
  const reports: FormalReport[] = []
  const checkedFiles: string[] = []
  const provenFiles: string[] = []
  const skippedFiles: string[] = [...unreadableSourceFiles, ...unannotatedStatefulFiles]
  let laws_checked = 0
  let proven = 0
  let refuted = 0
  let unavailable = false

  for (const [language, group] of groups.entries()) {
    const properties = [...new Set(group.flatMap(g => g.laws))]
    const files = group.map(g => ({ path: g.absPath, sha256: g.sha256 }))
    const targetSha = shaJson(files)
    const contractId = `orca:gdp-wired:${group.map(g => g.relPath).join(',')}`
    const contractSha = shaJson({ properties, targetSha })
    checkedFiles.push(...group.map(g => g.relPath))

    const runResult = await runVerifier(
      adapter,
      {
        contract: { id: contractId, sha256: contractSha },
        target: { revision: opts.revision ?? 'working-tree', language, files },
        properties,
        limits: { timeout_ms: opts.timeoutMs ?? 30_000 },
        cwd: opts.projectRoot,
      },
      io,
      { allow_uncontained: true },
    )

    if (runResult.status === 'skipped') {
      unavailable = true
      unverified += properties.length
      skippedFiles.push(...group.map(g => g.relPath))
      if (mode === 'required') {
        blocking_issues.push({
          type: 'MISSING_EVIDENCE',
          severity: 'CRITICAL',
          rule_id: 'FM-001',
          evidence: `gdp: law annotations present (${group.map(g => g.relPath).join(', ')}) but gdp-wired is unavailable: ${runResult.reason}`,
        })
        raiseFloor('BLOCK')
      } else {
        advisory_notes.push(`gdp: law annotations detected (${group.map(g => g.relPath).join(', ')}), but gdp-wired is unavailable: ${runResult.reason}`)
      }
      continue
    }

    if (runResult.status === 'error') {
      unverified += properties.length
      skippedFiles.push(...group.map(g => g.relPath))
      blocking_issues.push({
        type: 'COMPATIBILITY_RISK',
        severity: 'CRITICAL',
        rule_id: 'FM-004',
        evidence: `Formal verification job error: ${runResult.reason}`,
      })
      raiseFloor(mode === 'required' ? 'BLOCK' : 'REQUEST_REVIEWERS')
      continue
    }

    const ev = runResult.evidence
    evidenceList.push(ev)
    const evSha = shaJson(ev)

    const checkerAtts: CheckerAttestation[] = ev.results
      .filter(r => r.status === 'PROVEN_CHECKED' && r.checker?.accepted && r.checker.certificate_sha256)
      .map(r => ({
        property_id: r.property_id,
        contract_sha256: ev.contract.sha256,
        target_sha256: ev.target.sha256,
        evidence_sha256: evSha,
        certificate_sha256: r.checker!.certificate_sha256!,
        checker: { name: r.checker!.name, version: r.checker!.version },
      }))
    const replayAtts: ReplayAttestation[] = ev.results
      .filter(r => r.status === 'COUNTEREXAMPLE_CONFIRMED' && r.counterexample?.replayed)
      .map(r => ({
        property_id: r.property_id,
        contract_sha256: ev.contract.sha256,
        target_sha256: ev.target.sha256,
        evidence_sha256: evSha,
        counterexample_sha256: r.counterexample!.sha256,
        replayed: true as const,
      }))

    const report = evaluateFormalEvidence(
      [ev],
      {
        required: properties.map(property_id => ({
          property_id,
          contract_id: ev.contract.id,
          contract_sha256: ev.contract.sha256,
          requires: 'model_proof',
        })),
        source_sha256: ev.target.sha256,
        model_sha256: ev.target.sha256,
      },
      {
        verifyChecker: checkerVerifierFromAttestations(checkerAtts),
        verifyReplay: replayVerifierFromAttestations(replayAtts),
      },
    )
    reports.push(report)

    let groupIssueCount = 0
    for (const r of ev.results) {
      laws_checked++
      const verifiedInReport = report.properties.some(
        pv => pv.property_id === r.property_id && pv.outcome === 'proven' && pv.status === 'PROVEN_CHECKED',
      )
      if (r.status === 'PROVEN_CHECKED' && r.checker?.accepted === true && verifiedInReport) {
        proven++
      } else if (r.status === 'COUNTEREXAMPLE_CONFIRMED') {
        refuted++
        groupIssueCount++
        blocking_issues.push({
          type: 'LOGIC_BUG',
          severity: 'CRITICAL',
          rule_id: 'FM-002',
          evidence: `gdp-wired broke law "${r.property_id}"${r.detail ? `: ${r.detail}` : ''}`,
        })
        raiseFloor('BLOCK')
      } else if (r.status === 'INVALID_EVIDENCE' || r.status === 'PROVEN_CHECKED') {
        unverified++
        groupIssueCount++
        blocking_issues.push({
          type: 'COMPATIBILITY_RISK',
          severity: 'CRITICAL',
          rule_id: 'FM-003',
          evidence: `gdp-wired-check rejected or did not attest certificate for law "${r.property_id}"${r.detail ? `: ${r.detail}` : ''}`,
        })
        raiseFloor('BLOCK')
      } else {
        unverified++
        groupIssueCount++
        blocking_issues.push({
          type: 'COMPATIBILITY_RISK',
          severity: 'HIGH',
          rule_id: 'FM-004',
          evidence: `gdp-wired did not prove law "${r.property_id}" (${r.status}${r.detail ? `: ${r.detail}` : ''})`,
        })
        raiseFloor(mode === 'required' ? 'BLOCK' : 'REQUEST_REVIEWERS')
      }
    }

    if (report.verdict !== 'PASS' && groupIssueCount === 0) {
      const reasons = [
        ...report.properties.flatMap(p => p.reasons),
        ...report.rejected_evidence.map(e => e.reason),
      ].filter(Boolean)
      unverified += Math.max(1, properties.length - proven)
      blocking_issues.push({
        type: 'COMPATIBILITY_RISK',
        severity: 'HIGH',
        rule_id: 'FM-004',
        evidence: `gdp-wired formal evaluation did not pass (${report.verdict}${reasons.length ? `: ${reasons.join('; ')}` : ''})`,
      })
      raiseFloor(mode === 'required' ? 'BLOCK' : 'REQUEST_REVIEWERS')
    }

    if (groupIssueCount === 0 && report.verdict === 'PASS') {
      provenFiles.push(...group.map(g => g.relPath))
    } else {
      skippedFiles.push(...group.map(g => g.relPath))
    }
  }

  if (proven > 0 && refuted === 0 && unverified === 0 && blocking_issues.length === 0) {
    advisory_notes.push(`gdp-wired (${version}) proved and kernel-checked ${proven} law(s) across ${provenFiles.join(', ')}`)
  } else if (proven > 0 && unverified > 0) {
    advisory_notes.push(`Partial formal verification: proved ${proven} law(s) (${provenFiles.join(', ')}), ${unverified} unverified/skipped (${skippedFiles.join(', ')})`)
  }

  if (blocking_issues.length === 0 && !unavailable && checkedFiles.length > 0 && proven === 0) {
    blocking_issues.push({
      type: 'COMPATIBILITY_RISK',
      severity: 'HIGH',
      rule_id: 'FM-004',
      evidence: `gdp-wired produced zero verified proofs across ${checkedFiles.join(', ')}`,
    })
    raiseFloor(mode === 'required' ? 'BLOCK' : 'REQUEST_REVIEWERS')
  }

  const status: FormalGateResult['status'] =
    blocking_issues.length > 0 ? 'FAILED' :
    unavailable && evidenceList.length === 0 ? 'UNAVAILABLE' :
    proven > 0 && unverified > 0 ? 'PARTIAL' :
    proven > 0 ? 'PROVEN_CHECKED' : 'FAILED'

  return resultBase({
    status,
    verdict_floor,
    laws_checked,
    proven,
    refuted,
    unverified,
    files: checkedFiles,
    ...(provenFiles.length > 0 ? { proven_files: provenFiles } : {}),
    ...(skippedFiles.length > 0 ? { skipped_files: skippedFiles } : {}),
    blocking_issues,
    advisory_notes,
    ...(evidenceList.length > 0 ? { evidence: evidenceList } : {}),
    ...(reports.length > 0 ? { reports } : {}),
  })
}
