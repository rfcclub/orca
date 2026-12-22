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
import type { GateVerdict } from './types.js'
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
  /** Override actor identity (defaults to ORCA_ACTOR / ANIMA_AGENT / AGENT_ID / git user.name). */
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
  formal_gate: Pick<FormalGateResult, 'mode' | 'status' | 'laws_checked' | 'proven' | 'refuted' | 'unverified' | 'files'>
  profile_resolved: OrcaDynamicProfileSummary
  workspace_isolation: WorkspaceIsolationReport
  colony_actor: ColonyActorReport
  seal_verdict: GateVerdict
  trust_score: number
  blocking_issues: Array<{ type: string; severity: string; rule_id?: string; evidence: string }>
  advisory_notes: string[]
  checked_at: string
}

const ISSUE_REF = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/
const ZERO_TEST_PATTERN = /\b(?:0\s+tests?\s+ran|ran\s+0\s+tests?|no\s+tests?\s+(?:found|run|executed|matched)|collected\s+0\s+items|0\s+passing|(?<!\d)0\s+pass(?:ed)?)\b/i
const FILTERED_CMD_PATTERN = /(?:--grep\b|--test-name-pattern\b|--filter\b|(?:vitest|jest|pytest|bun\s+test)\b[^\n]*\s(?:-t|-k)\s)/i
const ONLY_TEST_DIFF_PATTERN = /^\+.*\.(?:only)\s*\(|^\+.*\b(?:fdescribe|fit)\s*\(/m
const FAIL_LOG_PATTERN = /\b(?:command\s+not\s+found|exit\s+code\s+[1-9]\d*|ERR!|FAILED|FAILURE)\b|(?:^|[\s:✓✗×-])FAIL\b/i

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
    const wt = runGit(['diff', '--quiet', 'HEAD'], root, maxBytes)
    const cached = runGit(['diff', '--cached', '--quiet', 'HEAD'], root, maxBytes)
    if (wt.status !== 0 || cached.status !== 0) return 'HEAD'
    for (const candidate of ['origin/master', 'origin/main', 'master', 'main']) {
      if (runGit(['rev-parse', '--verify', candidate], root, maxBytes).status === 0) {
        return `${candidate}...HEAD`
      }
    }
    return 'HEAD'
  }

  const baseRef = pickRef()
  const args = baseRef.includes('...')
    ? ['diff', baseRef]
    : ['diff', baseRef]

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

  return {
    baseRef,
    headSha,
    diffOutput: diffRes.stdout,
    reviewedFiles: filesRes.stdout.split('\0').filter(Boolean),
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
  if (!opts.allowEmptyDiff && !initialDiff.diffOutput.trim()) {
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
      evidence: `--sisters-only refused unrecognized actor "${colonyActor.actor || '(empty)'}" (add to openspec/actors.yaml or .orca/sisters.json)`,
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

  if (ONLY_TEST_DIFF_PATTERN.test(initialDiff.diffOutput)) {
    blocking.push({
      type: 'TEST_GAP',
      severity: 'CRITICAL',
      rule_id: 'TW206',
      evidence: 'Diff adds focused test modifier (.only / fit / fdescribe); full suite cannot pass cleanly',
    })
  }

  let testRun: CommandExecutionSummary | undefined
  let testLog = ''
  if (opts.testCmd) {
    if (FILTERED_CMD_PATTERN.test(opts.testCmd)) {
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
    } else if (ZERO_TEST_PATTERN.test(testLog)) {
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
    const withoutZeroFail = testLog.replace(/\b0\s+fail(?:ed|ures?)?\b/gi, '')
    if (!testLog.trim() || ZERO_TEST_PATTERN.test(testLog) || FAIL_LOG_PATTERN.test(withoutZeroFail)) {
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

  const reviewFn = opts.sealReviewFn ?? (async (input: unknown) => {
    return (Seal.review as unknown as (input: unknown, options?: unknown) => Promise<SealVerdict>)(
      input,
      { profile: profileSummary.seal_profile },
    )
  })
  const sealRes = await reviewFn({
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

  for (const bi of sealRes.blocking_issues ?? []) {
    blocking.push({
      type: bi.type,
      severity: bi.severity,
      ...(bi.rule_id ? { rule_id: bi.rule_id } : {}),
      evidence: bi.evidence,
    })
  }
  advisory_notes.push(...(sealRes.advisory_notes ?? []))

  // Re-verify tree/HEAD did not drift while tests/tools executed.
  const finalDiff = collectBranchOrTreeDiff(root, initialDiff.baseRef, maxBytes)
  if (finalDiff.headSha !== initialDiff.headSha || finalDiff.diffOutput !== initialDiff.diffOutput) {
    throw new Error('Repository HEAD or reviewed diff changed while orca check was running; rerun cleanly')
  }

  let effectiveVerdict: GateVerdict = sealRes.verdict as GateVerdict
  if (formalGate.verdict_floor === 'BLOCK') effectiveVerdict = 'BLOCK'
  else if (formalGate.verdict_floor === 'REQUEST_REVIEWERS' && effectiveVerdict !== 'BLOCK') {
    effectiveVerdict = 'REQUEST_REVIEWERS'
  }

  let decision: IssueCheckDecision = 'SHIP'
  if (blocking.length > 0 || effectiveVerdict === 'BLOCK' || effectiveVerdict === 'REVISE') {
    decision = effectiveVerdict === 'REQUEST_REVIEWERS' && !blocking.some(b => b.severity === 'CRITICAL')
      ? 'REQUEST_REVIEWERS'
      : 'HOLD'
  } else if (effectiveVerdict === 'REQUEST_REVIEWERS') {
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
    },
    profile_resolved: profileSummary,
    workspace_isolation: workspaceIsolation,
    colony_actor: colonyActor,
    seal_verdict: effectiveVerdict,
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
