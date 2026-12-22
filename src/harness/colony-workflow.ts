import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { parseActors } from '../issue/approval.js'
import type { FormalGateMode } from './formal-gate.js'

export type OrcaProfileMode = 'auto' | 'helium' | 'neon' | 'carbon'
export type OrcaResolvedProfile = 'helium' | 'neon' | 'carbon'
export type WorkspaceIsolationKind =
  | 'apfs-cow'
  | 'worktree'
  | 'isolated-branch'
  | 'ovnfs-legacy'
  | 'shared-main'
  | 'unknown'

export interface WorkspaceIsolationReport {
  kind: WorkspaceIsolationKind
  isolated: boolean
  branch?: string
  dirty: boolean
  detail: string
}

export interface ColonyActorReport {
  actor: string
  allowed: boolean
  sisters_only: boolean
  source: 'roster' | 'actors.yaml' | 'sisters.json' | 'unrecognized' | 'missing'
}

export interface OrcaDynamicProfileSummary {
  requested: OrcaProfileMode
  resolved: OrcaResolvedProfile
  docs_only: boolean
  stateful_detected: boolean
  high_risk_detected: boolean
  formal_mode: FormalGateMode
  seal_profile: OrcaResolvedProfile
}

export const CORE_COLONY_SISTERS = [
  'aura',
  'aria',
  'coda',
  'lyra',
  'vesta',
  'samus',
  'lumina',
  'eve',
  'iris',
  'lila',
  'maria',
  'luna',
  'carin',
  'miriam',
  'erza',
  'europa',
  'rina',
  'thoor',
  'mira',
] as const

const EXTRA_KNOWN_IDENTITIES = new Set([
  'chatgpt-thoor',
  'aura-gotako[bot]',
  'agora-colony-bot',
  'anima-bot',
])

const HARNESS_SUFFIXES = new Set([
  'agy',
  'anima',
  'claude',
  'codex',
  'gemini',
  'bot',
  'opus',
  'sonnet',
  'gpt',
  'gotako',
])

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc'])
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|spec)\/|(?:\.test|\.spec)\.[^./]+$/i
const STATEFUL_RE = /\b(?:budget|quota|cap|rateLimit|rate_limit|allowance|stateMachine|transition|entitlement|permission|cooldown|balance|maxAttempts)\b/i
const HIGH_RISK_RE = /\b(?:auth|jwt|token|password|secret|apikey|api_key|oauth|rbac|migration|ALTER\s+TABLE|DROP\s+TABLE|execSync)\b/i

function runGitShort(args: string[], cwd: string): { ok: boolean; out: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return { ok: (res.status ?? 1) === 0, out: (res.stdout ?? '').trim() }
}

export function detectWorkspaceIsolation(projectRoot: string): WorkspaceIsolationReport {
  const absRoot = resolve(projectRoot)
  const gitDirRes = runGitShort(['rev-parse', '--git-dir'], absRoot)
  const commonDirRes = runGitShort(['rev-parse', '--git-common-dir'], absRoot)
  if (!gitDirRes.ok || !commonDirRes.ok) {
    return {
      kind: 'unknown',
      isolated: false,
      dirty: false,
      detail: 'Not inside a git working tree',
    }
  }

  const absGitDir = resolve(absRoot, gitDirRes.out)
  const absCommonDir = resolve(absRoot, commonDirRes.out)
  const branchRes = runGitShort(['rev-parse', '--abbrev-ref', 'HEAD'], absRoot)
  const branch = branchRes.ok ? branchRes.out : undefined
  const statusRes = runGitShort(['status', '--porcelain'], absRoot)
  const dirty = statusRes.ok && statusRes.out.length > 0

  if (absRoot.includes('/checkouts/') || absRoot.includes('/ovnfs') || absRoot.endsWith('/checkouts')) {
    return {
      kind: 'ovnfs-legacy',
      isolated: false,
      ...(branch ? { branch } : {}),
      dirty,
      detail: 'Legacy ovnfs checkout path detected; prefer /Users/thoor/scripts/apfs-checkout APFS CoW clones',
    }
  }

  if (absRoot.includes('/apfs-checkouts/')) {
    return {
      kind: 'apfs-cow',
      isolated: true,
      ...(branch ? { branch } : {}),
      dirty,
      detail: `APFS CoW clone isolation verified (${basename(absRoot)})`,
    }
  }

  if (absGitDir !== absCommonDir) {
    return {
      kind: 'worktree',
      isolated: true,
      ...(branch ? { branch } : {}),
      dirty,
      detail: `Git worktree isolation verified (${branch ?? 'detached'})`,
    }
  }

  if (branch && branch !== 'master' && branch !== 'main') {
    return {
      kind: 'isolated-branch',
      isolated: true,
      branch,
      dirty,
      detail: branch === 'HEAD'
        ? 'Isolated detached HEAD checkout'
        : `Isolated branch checkout (${branch})`,
    }
  }

  return {
    kind: 'shared-main',
    isolated: false,
    ...(branch ? { branch } : {}),
    dirty,
    detail: `Running directly on shared ${branch ?? 'main'} checkout; create an APFS CoW clone (/Users/thoor/scripts/apfs-checkout) or feature branch`,
  }
}

function isDocFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/')
  if (norm === '/dev/null') return true
  if (norm.startsWith('docs/') || norm.includes('/docs/')) return true
  return DOC_EXTENSIONS.has(extname(norm).toLowerCase())
}

function stripBotSuffix(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/, '')
}

function matchesSisterIdentity(actor: string): boolean {
  const norm = actor.trim().toLowerCase()
  if (!norm) return false
  if (EXTRA_KNOWN_IDENTITIES.has(norm)) return true
  const bare = stripBotSuffix(norm)
  if ((CORE_COLONY_SISTERS as readonly string[]).includes(bare)) return true
  const dash = bare.indexOf('-')
  if (dash > 0) {
    const prefix = bare.slice(0, dash)
    const suffix = bare.slice(dash + 1)
    if ((CORE_COLONY_SISTERS as readonly string[]).includes(prefix) && HARNESS_SUFFIXES.has(suffix)) {
      return true
    }
  }
  return false
}

export function checkColonyActor(
  projectRoot: string,
  options: { actor?: string; sistersOnly?: boolean } = {},
): ColonyActorReport {
  const sistersOnly = options.sistersOnly === true
  const gitAuthor = runGitShort(['config', 'user.name'], projectRoot)
  const rawActor = (
    options.actor?.trim() ||
    process.env.ORCA_ACTOR?.trim() ||
    process.env.ANIMA_AGENT?.trim() ||
    process.env.AGENT_ID?.trim() ||
    (gitAuthor.ok ? gitAuthor.out : '')
  ).trim()

  if (!rawActor) {
    return {
      actor: '',
      allowed: !sistersOnly,
      sisters_only: sistersOnly,
      source: 'missing',
    }
  }

  const normalized = rawActor.toLowerCase()
  if (matchesSisterIdentity(normalized)) {
    return { actor: rawActor, allowed: true, sisters_only: sistersOnly, source: 'roster' }
  }

  const actorsPath = join(projectRoot, 'openspec', 'actors.yaml')
  if (existsSync(actorsPath)) {
    try {
      const parsed = parseActors(readFileSync(actorsPath, 'utf8'))
      const known = [
        ...parsed.agents.map(a => a.toLowerCase()),
        ...parsed.reviewers.map(r => r.login.toLowerCase()),
      ]
      if (known.includes(normalized) || known.includes(stripBotSuffix(normalized))) {
        return { actor: rawActor, allowed: true, sisters_only: sistersOnly, source: 'actors.yaml' }
      }
    } catch {
      // Ignore malformed optional actors.yaml here; issue/workflow commands validate it explicitly.
    }
  }

  const customSistersPath = join(projectRoot, '.orca', 'sisters.json')
  if (existsSync(customSistersPath)) {
    try {
      const raw = JSON.parse(readFileSync(customSistersPath, 'utf8')) as unknown
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { sisters?: unknown }).sisters)
          ? (raw as { sisters: unknown[] }).sisters
          : []
      const normalizedSet = new Set(
        list.filter((x): x is string => typeof x === 'string').map(x => x.trim().toLowerCase()),
      )
      if (normalizedSet.has(normalized)) {
        return { actor: rawActor, allowed: true, sisters_only: sistersOnly, source: 'sisters.json' }
      }
    } catch {
      // Fail closed if custom sisters.json is invalid
    }
  }

  return {
    actor: rawActor,
    allowed: !sistersOnly,
    sisters_only: sistersOnly,
    source: 'unrecognized',
  }
}

export function resolveOrcaDynamicProfile(params: {
  profile?: OrcaProfileMode
  reviewedFiles: string[]
  diffOutput: string
  explicitFormal?: FormalGateMode
}): OrcaDynamicProfileSummary {
  const requested: OrcaProfileMode = params.profile ?? 'auto'
  const docsOnly = params.reviewedFiles.length > 0 && params.reviewedFiles.every(isDocFile)

  let currentFile = ''
  let statefulDetected = false
  let highRiskDetected = false
  for (const line of params.diffOutput.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(line)
      currentFile = m ? m[1]! : ''
      continue
    }
    if (!line.startsWith('+') && !line.startsWith('-')) continue
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (currentFile && (isDocFile(currentFile) || TEST_FILE_RE.test(currentFile))) continue
    const code = line.slice(1)
    if (STATEFUL_RE.test(code)) statefulDetected = true
    if (HIGH_RISK_RE.test(code)) highRiskDetected = true
  }

  const resolved: OrcaResolvedProfile =
    requested === 'auto'
      ? statefulDetected || highRiskDetected
        ? 'helium'
        : docsOnly
          ? 'carbon'
          : 'neon'
      : requested

  const formalMode: FormalGateMode = params.explicitFormal
    ? params.explicitFormal
    : resolved === 'helium' && statefulDetected
      ? 'required'
      : resolved === 'carbon' && docsOnly
        ? 'off'
        : 'auto'

  return {
    requested,
    resolved,
    docs_only: docsOnly,
    stateful_detected: statefulDetected,
    high_risk_detected: highRiskDetected,
    formal_mode: formalMode,
    seal_profile: resolved,
  }
}
