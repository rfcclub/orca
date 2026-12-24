import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Seal } from 'seal-gate'
import type { SealVerdict } from 'seal-gate/dist/types.js'
import { GhCliPort } from '../issue/gh-cli.js'
import { criteriaSectionAt, MALFORMED_CRITERION, scanCriteria } from '../verify/spec-source.js'
import { boundDiagnostic, DiffCollectionError, MAX_REVIEWED_DIFF_BYTES } from './code-diff.js'
import { runFormalGate, type FormalGateMode, type FormalGateResult } from './formal-gate.js'
import {
  checkColonyActor,
  detectWorkspaceIsolation,
  resolveOrcaDynamicProfile,
  type ColonyActorReport,
  type OrcaDynamicProfileSummary,
  type OrcaProfileMode,
  type WorkspaceIsolationReport,
} from './colony-workflow.js'
import {
  GATE_VERDICTS,
  normalizeGateVerdict,
  type GateVerdict,
} from './types.js'
import type { GdpWiredOptions, VerifierIO } from 'seal-gate/dist/formal/index.js'

export type IssueCheckDecision = 'SHIP' | 'HOLD' | 'REQUEST_REVIEWERS'

export interface CommandExecutionSummary {
  command: string
  exit_code: number
  passed: boolean
  output: string
  duration_ms: number
}

export interface IssueCheckOptions {
  projectRoot?: string
  /** Git base ref when reviewing committed branch changes; defaults to HEAD for dirty trees or upstream/origin/master. */
  base?: string
  /** Optional GitHub issue (owner/repo#number) carrying ## Acceptance Criteria. */
  issue?: string
  /** Optional local spec/issue Markdown file carrying ## Acceptance Criteria. */
  specFile?: string
  /** Shell command to execute tests locally and capture stdout/stderr + exit code. */
  testCmd?: string
  /** Pre-collected test output file (e.g. from CI step); validated fail-closed for empty/0-pass/failure markers. */
  testLogPath?: string
  /** Optional typecheck / build / lint command to run locally. */
  buildCmd?: string
  /** Formal verification mode for annotated stateful files (`off` | `auto` | `required`, default resolved by `--profile`). */
  formal?: FormalGateMode
  /** Dynamic rigor profile (`auto` | `helium` | `neon` | `carbon`, default `auto`). */
  profile?: OrcaProfileMode
  /** Require recognized Colony family actor (from openspec/actors.yaml, .orca/sisters.json, or sisters roster). */
  sistersOnly?: boolean
  /** Override actor identity (defaults to ORCA_ACTOR / AGENT_ID / configured ORCA_ACTOR_ENV / git user.name). */
  actor?: string
  /** Block if workspace is not isolated (shared master/main or legacy ovnfs checkout). */
  requireIsolation?: boolean
  gdpWired?: Partial<GdpWiredOptions>
  formalIO?: VerifierIO
  /** Allow an empty diff (default false). */
  allowEmptyDiff?: boolean
  /** Optional output path for the SHA-bound receipt JSON. */
  receiptPath?: string
  /** Max diff size in bytes (default MAX_REVIEWED_DIFF_BYTES). */
  diffMaxBytes?: number
  /** Inject issue text in tests without hitting GitHub CLI. */
  readIssueBody?: (issueRef: string) => string
  /** Inject Seal review function in tests. */
  sealReviewFn?: (input: unknown) => Promise<SealVerdict>
  /** Inject command runner in tests. */
  execCommand?: (cmd: string, cwd: string) => CommandExecutionSummary
}

export interface IssueCheckReceipt {
  schema: 'orca.issue-check/1'
  workflow: 'issue-pr'
  decision: IssueCheckDecision
  head_sha: string
  base_ref: string
  diff_sha256: string
  reviewed_files: string[]
  spec_source?: {
    source: string
    sha256: string
    criteria_ids: string[]
  }
  test_run?: CommandExecutionSummary
  build_run?: CommandExecutionSummary
  formal_gate: Pick<FormalGateResult, 'mode' | 'status' | 'laws_checked' | 'proven' | 'refuted' | 'unverified' | 'files' | 'proven_files' | 'skipped_files'>
  profile_resolved: OrcaDynamicProfileSummary
  workspace_isolation: WorkspaceIsolationReport
  colony_actor: ColonyActorReport
  seal_verdict: GateVerdict
  seal_profile_honored?: boolean
  trust_score: number
  blocking_issues: Array<{ type: string; severity: string; rule_id?: string; evidence: string }>
  advisory_notes: string[]
  checked_at: string
}

const ISSUE_REF = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/
const ZERO_TEST_PATTERN = /\b(?:0\s+tests?\s+ran|ran\s+0\s+tests?|no\s+tests?\s+(?:found|run|executed|matched)|collected\s+0\s+items|0\s+passing|(?<!\d)0\s+pass(?:ed)?|0\s+(?:tests?|specs?|examples?)\s+pass(?:ed)?)\b|^\s*1\.\.0(?:\s|#|$)|^\s*#\s*pass\s+0\b/im
const CARGO_ANY_FAILURE_LINE = /^\s*test result:\s*(?:FAILED\b|ok\.\s*\d+\s+passed;\s*[1-9]\d*\s+failed\b)/im
const CARGO_TEST_SUMMARY_LINE = /^\s*test result:\s*ok\.\s*(\d+)\s+passed;\s*(\d+)\s+failed(?:\s*;\s*(\d+)\s+ignored;\s*(\d+)\s+measured;\s*(\d+)\s+filtered out(?:\s*;\s*finished in\s+\d+(?:\.\d+)?s)?)?\s*$/i
const CARGO_BENIGN_ZERO_SUMMARY_LINE = /^\s*test result:\s*ok\.\s*0\s+passed;\s*0\s+failed(?:\s*;\s*0\s+ignored;\s*0\s+measured;\s*0\s+filtered out(?:\s*;\s*finished in\s+\d+(?:\.\d+)?s)?)?\s*$/i
const FILTERED_CMD_PATTERN = /(?:--grep(?:=|\b)|--test-name-pattern(?:=|\b)|--testNamePattern(?:=|\b)|--filter(?:=|\b)|(?:^|[\s"'=])(?:-t|-k)(?:=|\s|$))/i

/**
 * Strips canonical empty Cargo summaries (0 passed, 0 failed, 0 ignored/measured/filtered out)
 * only when the same log contains at least one positive Cargo summary, zero failures, and zero
 * filtered-out counts anywhere (mirrors rfcclub/seal#101).
 */
export function stripBenignCargoZeroSummaries(log: string): string {
  if (CARGO_ANY_FAILURE_LINE.test(log)) return log
  const lines = log.split(/\r?\n/)
  let hasPositiveCargo = false
  let hasFilteredOut = false
  for (const line of lines) {
    const m = CARGO_TEST_SUMMARY_LINE.exec(line)
    if (!m) continue
    const passed = Number(m[1])
    const failed = Number(m[2])
    const filteredOut = m[5] !== undefined ? Number(m[5]) : 0
    if (failed > 0) return log
    if (filteredOut > 0) hasFilteredOut = true
    if (passed > 0) hasPositiveCargo = true
  }
  if (!hasPositiveCargo || hasFilteredOut) return log
  return lines.filter((line) => !CARGO_BENIGN_ZERO_SUMMARY_LINE.test(line)).join('\n')
}

const PNPM_GLOBAL_BOOL_FLAGS = new Set([
  '-r', '--recursive', '-w', '--workspace-root',
  '--if-present', '--stream', '--parallel', '--aggregate-output',
  '--no-bail', '--bail', '--silent', '--reverse', '--sort', '--no-sort',
])
const PNPM_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '--dir', '--reporter', '--workspace-concurrency',
  '--config', '--store-dir',
])
const PNPM_GLOBAL_VALUE_EQ_RE = /^--(?:dir|reporter|workspace-concurrency|config|store-dir)=.+$/

/**
 * Refuses test-name filters while allowing pnpm workspace package selection (`pnpm --filter <pkg> test`)
 * strictly before the first command, implicit script name, `--`, or unknown flag.
 * Any filter after the command/script (including implicit script invocations such as `pnpm --filter web verify --filter quota`)
 * or from another tool remains refused (fail-closed).
 */
export function isFilteredTestCommand(command: string): boolean {
  const segments = command.split(/(?:&&|\|\||[;|\n])/)
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let idx = 0
    // Skip leading VAR=value env assignments
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++
    const cmd = tokens[idx]
    const remaining: string[] = []
    if (cmd && /(?:^|\/)pnpm$/.test(cmd)) {
      remaining.push(cmd)
      let i = idx + 1
      let beforeSubcommand = true
      while (i < tokens.length) {
        const tok = tokens[i]!
        if (beforeSubcommand) {
          if (tok === '--filter' || tok === '--filter-prod') {
            const next = tokens[i + 1]
            if (next && !next.startsWith('-')) {
              i += 2
              continue
            }
            beforeSubcommand = false
          } else if (tok.startsWith('--filter=') || tok.startsWith('--filter-prod=')) {
            const eq = tok.indexOf('=')
            const pkg = tok.slice(eq + 1)
            if (pkg && !pkg.startsWith('-')) {
              i++
              continue
            }
            beforeSubcommand = false
          } else if (PNPM_GLOBAL_BOOL_FLAGS.has(tok) || PNPM_GLOBAL_VALUE_EQ_RE.test(tok)) {
            remaining.push(tok)
            i++
            continue
          } else if (PNPM_GLOBAL_VALUE_FLAGS.has(tok)) {
            const next = tokens[i + 1]
            if (next && !next.startsWith('-')) {
              remaining.push(tok, next)
              i += 2
              continue
            }
            beforeSubcommand = false
          } else {
            // First command, implicit package script name, `--`, or unknown option ends workspace-option parsing (fail closed).
            beforeSubcommand = false
          }
        }
        remaining.push(tok)
        i++
      }
      if (FILTERED_CMD_PATTERN.test(remaining.join(' '))) return true
    } else if (FILTERED_CMD_PATTERN.test(segment)) {
      return true
    }
  }
  return false
}
const ONLY_TEST_CALL_PATTERN = /(?:^|\W)(?:it|test|describe|context|suite)\.only\s*\(|\b(?:fdescribe|fit)\s*\(/
const TEST_FILE_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec)\/|(?:\.test|\.spec)\.[^./]+$/i
const ZERO_FAIL_OK_PATTERN = /\b(?:0\s+fail(?:ed|ures?|ing)?|fail(?:ed|ures?)?\s*[:=]\s*0)\b/gi
const PASSING_TEST_LINE_RE = /^\s*(?:✓|✔|\(pass\)|PASS\s+(?=\S)|ok\s+[1-9]\d*\s+-(?![^\n]*#\s*(?:SKIP|TODO)\b)).*$/gm
const FAIL_LOG_PATTERN = /\b(?:command\s+not\s+found|exit\s+(?:code\s+)?[1-9]\d*|ERR!|[1-9]\d*\s+fail(?:ed|ures?|ing)?|fail(?:ed|ures?)?\s*[:=]\s*[1-9]\d*|Tests?:\s+[^\n]*[1-9]\d*\s+failed)\b|^\s*(?:not\s+ok\b|(?:#\s*)?fail(?:ed)?\s+[1-9]\d*\b|\(fail\)|---\s*FAIL\b|FAIL[:\s]|✗\s|×\s|FAILED\b)/im

function tokenizeCodeLine(
  codeLine: string,
  inBlockComment: boolean,
): { cleaned: string; inBlockComment: boolean } {
  let out = ''
  let i = 0
  while (i < codeLine.length) {
    if (inBlockComment) {
      const end = codeLine.indexOf('*/', i)
      if (end < 0) return { cleaned: out, inBlockComment: true }
      inBlockComment = false
      i = end + 2
      continue
    }
    const ch = codeLine[i]!
    const next = codeLine[i + 1]
    if (ch === '/' && next === '/') {
      break
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      i++
      while (i < codeLine.length) {
        if (codeLine[i] === '\\') {
          i += 2
          continue
        }
        if (codeLine[i] === quote) {
          i++
          break
        }
        i++
      }
      out += '""'
      continue
    }
    out += ch
    i++
  }
  return { cleaned: out, inBlockComment: false }
}

function hasAddedOnlyInTestFiles(diffOutput: string): boolean {
  let currentFile = ''
  let inBlockComment = false
  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(line)
      currentFile = m ? m[1]! : ''
      inBlockComment = false
      continue
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    if (!currentFile || !TEST_FILE_PATH_RE.test(currentFile)) continue
    const tokenized = tokenizeCodeLine(line.slice(1), inBlockComment)
    inBlockComment = tokenized.inBlockComment
    if (/^\s*\*/.test(tokenized.cleaned)) continue
    if (ONLY_TEST_CALL_PATTERN.test(tokenized.cleaned)) return true
  }
  return false
}

const sha256Text = (s: string) => createHash('sha256').update(s).digest('hex')

function runGit(args: string[], cwd: string, maxBytes: number): { status: number; stdout: string; stderr: string; error?: NodeJS.ErrnoException } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: maxBytes, stdio: ['ignore', 'pipe', 'pipe'] })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error as NodeJS.ErrnoException | undefined,
  }
}

function defaultExecShell(command: string, cwd: string): CommandExecutionSummary {
  const start = Date.now()
  const res = spawnSync('/bin/sh', ['-lc', command], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = `${res.stdout ?? ''}${res.stderr ? (res.stdout ? '\n' : '') + res.stderr : ''}`.trim()
  const exit_code = res.error ? 127 : (res.status ?? 1)
  return {
    command,
    exit_code,
    passed: exit_code === 0,
    output: output.slice(0, 64_000),
    duration_ms: Date.now() - start,
  }
}

function collectBranchOrTreeDiff(root: string, explicitBase: string | undefined, maxBytes: number): {
  baseRef: string
  headSha: string
  diffOutput: string
  reviewedFiles: string[]
  statusOutput: string
  untrackedFiles: string[]
} {
  const headRes = runGit(['rev-parse', '--verify', 'HEAD'], root, maxBytes)
  if (headRes.status !== 0) {
    throw new DiffCollectionError('git_failed', `git rev-parse HEAD failed: ${boundDiagnostic(headRes.stderr)}`, {
      command: 'git rev-parse HEAD',
      status: headRes.status,
      signal: null,
      errorCode: headRes.error?.code ?? null,
      stderr: boundDiagnostic(headRes.stderr),
      partialBytes: 0,
      maxBytes,
    })
  }
  const headSha = headRes.stdout.trim()

  const pickRef = (): string => {
    if (explicitBase) return explicitBase
    // Diff from merge-base against upstream so both committed branch edits and
    // uncommitted working-tree/staged edits remain included together.
    for (const candidate of ['origin/master', 'origin/main', 'master', 'main']) {
      if (runGit(['rev-parse', '--verify', candidate], root, maxBytes).status !== 0) continue
      const mbRes = runGit(['merge-base', candidate, 'HEAD'], root, maxBytes)
      const mb = mbRes.stdout.trim()
      if (mbRes.status === 0 && mb && mb !== headSha) {
        return mb
      }
      break
    }
    return 'HEAD'
  }

  const baseRef = pickRef()
  const args = ['diff', baseRef]

  const diffRes = runGit(args, root, maxBytes)
  if (diffRes.error?.code === 'ENOBUFS') {
    throw new DiffCollectionError('diff_too_large', `git diff exceeded ${maxBytes} bytes`, {
      command: `git ${args.join(' ')}`,
      status: diffRes.status,
      signal: null,
      errorCode: 'ENOBUFS',
      stderr: boundDiagnostic(diffRes.stderr),
      partialBytes: Buffer.byteLength(diffRes.stdout),
      maxBytes,
    })
  }
  if (diffRes.status !== 0) {
    throw new DiffCollectionError('git_failed', `git diff ${baseRef} failed: ${boundDiagnostic(diffRes.stderr)}`, {
      command: `git ${args.join(' ')}`,
      status: diffRes.status,
      signal: null,
      errorCode: diffRes.error?.code ?? null,
      stderr: boundDiagnostic(diffRes.stderr),
      partialBytes: Buffer.byteLength(diffRes.stdout),
      maxBytes,
    })
  }

  const filesRes = runGit([...args, '--name-only', '-z'], root, maxBytes)
  if (filesRes.status !== 0) {
    throw new DiffCollectionError('git_failed', `git diff --name-only failed: ${boundDiagnostic(filesRes.stderr)}`, {
      command: `git ${args.join(' ')} --name-only`,
      status: filesRes.status,
      signal: null,
      errorCode: filesRes.error?.code ?? null,
      stderr: boundDiagnostic(filesRes.stderr),
      partialBytes: 0,
      maxBytes,
    })
  }

  const statusRes = runGit(['status', '--porcelain'], root, maxBytes)
  if (statusRes.status !== 0) {
    throw new DiffCollectionError('git_failed', `git status --porcelain failed: ${boundDiagnostic(statusRes.stderr)}`, {
      command: 'git status --porcelain',
      status: statusRes.status,
      signal: null,
      errorCode: statusRes.error?.code ?? null,
      stderr: boundDiagnostic(statusRes.stderr),
      partialBytes: 0,
      maxBytes,
    })
  }

  const untrackedRes = runGit(['ls-files', '--others', '--exclude-standard', '-z'], root, maxBytes)
  if (untrackedRes.error?.code === 'ENOBUFS') {
    throw new DiffCollectionError('diff_too_large', `git ls-files --others exceeded ${maxBytes} bytes`, {
      command: 'git ls-files --others --exclude-standard -z',
      status: untrackedRes.status,
      signal: null,
      errorCode: 'ENOBUFS',
      stderr: boundDiagnostic(untrackedRes.stderr),
      partialBytes: Buffer.byteLength(untrackedRes.stdout),
      maxBytes,
    })
  }
  if (untrackedRes.error || untrackedRes.status !== 0) {
    throw new DiffCollectionError('git_failed', `git ls-files --others failed: ${boundDiagnostic(untrackedRes.stderr || untrackedRes.error?.message || '')}`, {
      command: 'git ls-files --others --exclude-standard -z',
      status: untrackedRes.status,
      signal: null,
      errorCode: untrackedRes.error?.code ?? null,
      stderr: boundDiagnostic(untrackedRes.stderr),
      partialBytes: Buffer.byteLength(untrackedRes.stdout),
      maxBytes,
    })
  }
  const untrackedFiles = untrackedRes.stdout.split('\0').filter(Boolean).sort()

  return {
    baseRef,
    headSha,
    diffOutput: diffRes.stdout,
    reviewedFiles: filesRes.stdout.split('\0').filter(Boolean),
    statusOutput: statusRes.stdout,
    untrackedFiles,
  }
}

function readCriteriaSpec(opts: IssueCheckOptions, root: string): {
  source: string
  sha256: string
  criteria: string
  ids: string[]
} | undefined {
  let source = ''
  let text = ''
  if (opts.issue) {
    source = `github:${opts.issue.replace(/^github:/, '')}`
    if (opts.readIssueBody) {
      text = opts.readIssueBody(source)
    } else {
      const m = ISSUE_REF.exec(source.replace(/^github:/, ''))
      if (!m) throw new Error(`Invalid --issue "${opts.issue}" (expected owner/repo#number)`)
      text = new GhCliPort(m[1]!).getIssueBodySync(Number(m[2]))
    }
  } else if (opts.specFile) {
    const abs = resolve(root, opts.specFile)
    if (!existsSync(abs)) throw new Error(`Spec file not found: ${abs}`)
    source = `file:${opts.specFile}`
    text = readFileSync(abs, 'utf8')
  } else {
    return undefined
  }

  const { section } = criteriaSectionAt(text)
  const scanned = scanCriteria(section)
  const bad = scanned.find(l => l.problem)
  if (bad?.problem === 'malformed') throw new Error(MALFORMED_CRITERION)
  if (bad?.problem === 'duplicate') throw new Error(`Duplicate criterion id: ${bad.id}`)
  const ids = scanned.map(l => l.id!)
  if (ids.length === 0) throw new Error('Spec source has no acceptance criteria')
  return { source, sha256: sha256Text(section), criteria: section, ids }
}

export async function runIssueCheck(opts: IssueCheckOptions = {}): Promise<IssueCheckReceipt> {
  const root = resolve(opts.projectRoot ?? process.cwd())
  const maxBytes = opts.diffMaxBytes ?? MAX_REVIEWED_DIFF_BYTES
  const execFn = opts.execCommand ?? defaultExecShell

  const initialDiff = collectBranchOrTreeDiff(root, opts.base, maxBytes)
  if (!opts.allowEmptyDiff && !initialDiff.diffOutput.trim() && initialDiff.untrackedFiles.length === 0) {
    throw new Error(`No changes found against ${initialDiff.baseRef}; stage/commit branch changes or pass --base`)
  }
  const diffSha = sha256Text(initialDiff.diffOutput)
  const spec = readCriteriaSpec(opts, root)

  const blocking: IssueCheckReceipt['blocking_issues'] = []
  const advisory_notes: string[] = []

  const workspaceIsolation = detectWorkspaceIsolation(root)
  const colonyActor = checkColonyActor(root, {
    actor: opts.actor,
    sistersOnly: opts.sistersOnly === true,
  })
  const profileSummary = resolveOrcaDynamicProfile({
    profile: opts.profile ?? 'auto',
    reviewedFiles: initialDiff.reviewedFiles,
    diffOutput: initialDiff.diffOutput,
    explicitFormal: opts.formal,
  })

  if (opts.sistersOnly && !colonyActor.allowed) {
    blocking.push({
      type: 'SECURITY_RISK',
      severity: 'CRITICAL',
      rule_id: 'COLONY-ACTOR-REJECTED',
      evidence: `--sisters-only refused identity "${colonyActor.actor || '(empty)'}" (${colonyActor.source}; set ORCA_ACTOR, AGENT_ID, or a variable listed in ORCA_ACTOR_ENV and point ORCA_TRUSTED_ROSTER_PATH to a host-owned roster YAML outside the checkout)`,
    })
  }

  if (!workspaceIsolation.isolated) {
    if (opts.requireIsolation) {
      blocking.push({
        type: 'MISSING_EVIDENCE',
        severity: 'CRITICAL',
        rule_id: 'ISSUE-NO-ISOLATION',
        evidence: `${workspaceIsolation.detail} (--require-isolation active)`,
      })
    } else if (workspaceIsolation.kind === 'ovnfs-legacy' || workspaceIsolation.kind === 'shared-main') {
      advisory_notes.push(`Workspace advisory (${workspaceIsolation.kind}): ${workspaceIsolation.detail}`)
    }
  }

  if (initialDiff.untrackedFiles.length > 0) {
    const shown = initialDiff.untrackedFiles.slice(0, 10).join(', ')
    const more = initialDiff.untrackedFiles.length > 10
      ? ` (+${initialDiff.untrackedFiles.length - 10} more)`
      : ''
    blocking.push({
      type: 'MISSING_EVIDENCE',
      severity: 'HIGH',
      rule_id: 'ISSUE-UNTRACKED-FILES',
      evidence: `Untracked files are outside the reviewed diff (git add or remove them): ${shown}${more}`,
    })
  }

  if (hasAddedOnlyInTestFiles(initialDiff.diffOutput)) {
    blocking.push({
      type: 'TEST_GAP',
      severity: 'CRITICAL',
      rule_id: 'TW206',
      evidence: 'Diff adds focused test modifier (.only / fit / fdescribe) in a test file; full suite cannot pass cleanly',
    })
  }

  let testRun: CommandExecutionSummary | undefined
  let testLog = ''
  if (opts.testCmd) {
    if (isFilteredTestCommand(opts.testCmd)) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'HIGH',
        rule_id: 'TW206',
        evidence: `Filtered test command refused: "${opts.testCmd}"`,
      })
    }
    testRun = execFn(opts.testCmd, root)
    testLog = testRun.output
    if (!testRun.passed) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'CRITICAL',
        rule_id: 'ISSUE-TEST-FAIL',
        evidence: `Test command failed (exit ${testRun.exit_code}): ${opts.testCmd}`,
      })
    } else if (!testLog.trim()) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'CRITICAL',
        rule_id: 'E001',
        evidence: `Test command exited 0 with empty output: ${opts.testCmd}`,
      })
    } else if (CARGO_ANY_FAILURE_LINE.test(testLog)) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'CRITICAL',
        rule_id: 'ISSUE-TEST-FAIL',
        evidence: `Test command output reported Cargo test failure despite exit 0: ${opts.testCmd}`,
      })
    } else if (ZERO_TEST_PATTERN.test(stripBenignCargoZeroSummaries(testLog))) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'CRITICAL',
        rule_id: 'TW206',
        evidence: `Test command passed with zero executed/passing tests: ${opts.testCmd}`,
      })
    }
  } else if (opts.testLogPath) {
    const absLog = resolve(root, opts.testLogPath)
    if (!existsSync(absLog)) throw new Error(`--test-log file not found: ${absLog}`)
    testLog = readFileSync(absLog, 'utf8')
    const withoutPassingTitles = testLog.replace(PASSING_TEST_LINE_RE, '')
    const withoutZeroFail = withoutPassingTitles.replace(ZERO_FAIL_OK_PATTERN, '')
    if (!testLog.trim() || CARGO_ANY_FAILURE_LINE.test(testLog) || ZERO_TEST_PATTERN.test(stripBenignCargoZeroSummaries(testLog)) || FAIL_LOG_PATTERN.test(withoutZeroFail)) {
      blocking.push({
        type: 'TEST_GAP',
        severity: 'CRITICAL',
        rule_id: 'E001',
        evidence: 'Provided --test-log contains failures, zero executed tests, or is empty',
      })
    }
  } else {
    blocking.push({
      type: 'MISSING_EVIDENCE',
      severity: 'HIGH',
      rule_id: 'ISSUE-NO-TESTS',
      evidence: 'issue-pr workflow requires executed test proof (--test-cmd or verified --test-log)',
    })
  }

  let buildRun: CommandExecutionSummary | undefined
  let buildLog = ''
  if (opts.buildCmd) {
    buildRun = execFn(opts.buildCmd, root)
    buildLog = buildRun.output
    if (!buildRun.passed) {
      blocking.push({
        type: 'COMPATIBILITY_RISK',
        severity: 'CRITICAL',
        rule_id: 'ISSUE-BUILD-FAIL',
        evidence: `Build/typecheck command failed (exit ${buildRun.exit_code}): ${opts.buildCmd}`,
      })
    }
  }

  const formalGate = await runFormalGate({
    mode: profileSummary.formal_mode,
    projectRoot: root,
    files: initialDiff.reviewedFiles,
    revision: initialDiff.headSha,
    gdpWired: opts.gdpWired,
    io: opts.formalIO,
  })
  blocking.push(...formalGate.blocking_issues)
  advisory_notes.push(...formalGate.advisory_notes)

  const skippedSealForEmptyDiff = !initialDiff.diffOutput.trim() && !opts.sealReviewFn
  let sealRes: Pick<SealVerdict, 'verdict' | 'trust_score' | 'blocking_issues' | 'advisory_notes'>
  if (skippedSealForEmptyDiff) {
    if (initialDiff.untrackedFiles.length === 0) {
      blocking.push({
        type: 'MISSING_EVIDENCE',
        severity: 'HIGH',
        rule_id: 'ISSUE-EMPTY-DIFF',
        evidence: 'No tracked diff content is available for Seal review; failing closed with HOLD',
      })
    }
    sealRes = {
      verdict: 'BLOCK',
      trust_score: 0,
      blocking_issues: [],
      advisory_notes: [
        initialDiff.untrackedFiles.length > 0
          ? 'Skipped Seal diff review because there are no tracked diff hunks (untracked files only); failing closed with HOLD'
          : 'Skipped Seal diff review because the diff is empty; failing closed with HOLD',
      ],
    }
  } else {
    const reviewFn = opts.sealReviewFn ?? (async (input: unknown) => {
      return (Seal.review as unknown as (input: unknown, options?: unknown) => Promise<SealVerdict>)(
        input,
        { profile: profileSummary.seal_profile },
      )
    })
    sealRes = await reviewFn({
      artifact_type: 'code_diff',
      spec: spec ? `## Acceptance Criteria\n${spec.criteria}` : null,
      output: initialDiff.diffOutput,
      evidence: {
        diff: initialDiff.diffOutput,
        test_log: testLog,
        build_log: buildLog,
        references: [
          ...(testRun ? [{ type: 'command' as const, command: testRun.command, exit_code: testRun.exit_code, output: testRun.output }] : []),
          ...(buildRun ? [{ type: 'command' as const, command: buildRun.command, exit_code: buildRun.exit_code, output: buildRun.output }] : []),
        ],
      },
      context: {
        agent_id: 'orca-issue-check',
        agent_role: 'developer',
        scope_files: initialDiff.reviewedFiles,
      },
    })
  }

  const resolvedDynProfile = (sealRes as unknown as { dynamic_profile?: { resolved?: string } }).dynamic_profile
  const sealProfileHonored = Boolean(
    resolvedDynProfile && resolvedDynProfile.resolved === profileSummary.resolved,
  )
  const profileWasExplicit = opts.profile !== undefined && opts.profile !== 'auto'
  if (resolvedDynProfile && resolvedDynProfile.resolved && resolvedDynProfile.resolved !== profileSummary.resolved) {
    blocking.push({
      type: 'COMPATIBILITY_RISK',
      severity: 'HIGH',
      rule_id: 'ISSUE-PROFILE-MISMATCH',
      evidence: `Seal reviewer resolved profile '${resolvedDynProfile.resolved}' which disagrees with Orca profile '${profileSummary.resolved}'`,
    })
  } else if (!sealProfileHonored && !opts.sealReviewFn && !skippedSealForEmptyDiff) {
    if (profileWasExplicit) {
      blocking.push({
        type: 'COMPATIBILITY_RISK',
        severity: 'HIGH',
        rule_id: 'ISSUE-PROFILE-UNSUPPORTED',
        evidence: `Explicitly requested profile '${profileSummary.resolved}' was not confirmed by installed seal-gate (upgrade seal-gate to honor dynamic_profile)`,
      })
    } else {
      advisory_notes.push(
        `Installed seal-gate did not report dynamic_profile; profile '${profileSummary.resolved}' enforced by orca check formal/isolation controls`,
      )
    }
  }

  for (const bi of sealRes.blocking_issues ?? []) {
    blocking.push({
      type: bi.type,
      severity: bi.severity,
      ...(bi.rule_id ? { rule_id: bi.rule_id } : {}),
      evidence: bi.evidence,
    })
  }
  advisory_notes.push(...(sealRes.advisory_notes ?? []))

  // Re-verify HEAD, diff, and working-tree status did not drift while tests/tools executed.
  const finalDiff = collectBranchOrTreeDiff(root, initialDiff.baseRef, maxBytes)
  if (
    finalDiff.headSha !== initialDiff.headSha ||
    finalDiff.diffOutput !== initialDiff.diffOutput ||
    finalDiff.statusOutput !== initialDiff.statusOutput ||
    finalDiff.untrackedFiles.join('\0') !== initialDiff.untrackedFiles.join('\0')
  ) {
    throw new Error('Repository HEAD, reviewed diff, or working tree status changed while orca check was running; rerun cleanly')
  }

  const normalizedSealVerdict = normalizeGateVerdict(String(sealRes.verdict ?? ''))
  let effectiveVerdict: GateVerdict
  if ((GATE_VERDICTS as readonly string[]).includes(normalizedSealVerdict)) {
    effectiveVerdict = normalizedSealVerdict as GateVerdict
  } else {
    blocking.push({
      type: 'OTHER',
      severity: 'CRITICAL',
      rule_id: 'ISSUE-UNKNOWN-VERDICT',
      evidence: `Unrecognized Seal verdict "${String(sealRes.verdict)}" fails closed`,
    })
    effectiveVerdict = 'BLOCK'
  }

  if (formalGate.verdict_floor === 'BLOCK') effectiveVerdict = 'BLOCK'
  else if (formalGate.verdict_floor === 'REQUEST_REVIEWERS' && effectiveVerdict !== 'BLOCK') {
    effectiveVerdict = 'REQUEST_REVIEWERS'
  }

  let decision: IssueCheckDecision = 'HOLD'
  const hasUntracked = blocking.some(b => b.rule_id === 'ISSUE-UNTRACKED-FILES')
  if (blocking.length === 0 && (effectiveVerdict === 'PASS' || effectiveVerdict === 'PASS_WITH_WARNINGS')) {
    decision = 'SHIP'
  } else if (effectiveVerdict === 'REQUEST_REVIEWERS' && !hasUntracked && !blocking.some(b => b.severity === 'CRITICAL')) {
    decision = 'REQUEST_REVIEWERS'
  }

  const receipt: IssueCheckReceipt = {
    schema: 'orca.issue-check/1',
    workflow: 'issue-pr',
    decision,
    head_sha: initialDiff.headSha,
    base_ref: initialDiff.baseRef,
    diff_sha256: diffSha,
    reviewed_files: initialDiff.reviewedFiles,
    ...(spec ? { spec_source: { source: spec.source, sha256: spec.sha256, criteria_ids: spec.ids } } : {}),
    ...(testRun ? { test_run: testRun } : {}),
    ...(buildRun ? { build_run: buildRun } : {}),
    formal_gate: {
      mode: formalGate.mode,
      status: formalGate.status,
      laws_checked: formalGate.laws_checked,
      proven: formalGate.proven,
      refuted: formalGate.refuted,
      unverified: formalGate.unverified,
      files: formalGate.files,
      ...(formalGate.proven_files ? { proven_files: formalGate.proven_files } : {}),
      ...(formalGate.skipped_files ? { skipped_files: formalGate.skipped_files } : {}),
    },
    profile_resolved: profileSummary,
    workspace_isolation: workspaceIsolation,
    colony_actor: colonyActor,
    seal_verdict: effectiveVerdict,
    seal_profile_honored: sealProfileHonored,
    trust_score: sealRes.trust_score,
    blocking_issues: blocking,
    advisory_notes,
    checked_at: new Date().toISOString(),
  }

  if (opts.receiptPath) {
    const outPath = resolve(root, opts.receiptPath)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(receipt, null, 2) + '\n')
  }

  return receipt
}
