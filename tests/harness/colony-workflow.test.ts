import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cmdCheck } from '../../src/cli/commands/check.js'
import {
  checkColonyActor,
  detectWorkspaceIsolation,
  resolveOrcaDynamicProfile,
} from '../../src/harness/colony-workflow.js'
import { runIssueCheck } from '../../src/harness/issue-check.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function initGit(root: string, files: Record<string, string>, branch = 'main', author = 'aura'): string {
  const realRoot = realpathSync(root)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(realRoot, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  execSync(`git init -q -b ${branch} && git config user.email t@e.com && git config user.name "${author}" && git add . && git commit -qm base`, { cwd: realRoot })
  return realRoot
}

describe('colony-workflow (APFS CoW + sisters-only + dynamic profiles)', () => {
  it('detects workspace isolation across shared-main, worktree, isolated-branch, apfs-cow, and ovnfs-legacy', () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'orca-iso-')))
    dirs.push(parent)

    const mainRepo = initGit(mkdirSync(join(parent, 'main-repo'), { recursive: true }) ? join(parent, 'main-repo') : join(parent, 'main-repo'), { 'a.ts': 'export const a = 1\n' }, 'main')
    expect(detectWorkspaceIsolation(mainRepo)).toMatchObject({ kind: 'shared-main', isolated: false })

    const featureRepo = initGit((mkdirSync(join(parent, 'feat-repo'), { recursive: true }), join(parent, 'feat-repo')), { 'a.ts': 'export const a = 1\n' }, 'aura/fix-1')
    expect(detectWorkspaceIsolation(featureRepo)).toMatchObject({ kind: 'isolated-branch', isolated: true })

    const wtDir = join(parent, 'wt-branch')
    execSync(`git worktree add -q -b aura/wt1 "${wtDir}"`, { cwd: mainRepo })
    expect(detectWorkspaceIsolation(wtDir)).toMatchObject({ kind: 'worktree', isolated: true })

    const apfsDir = join(parent, 'apfs-checkouts', 'aura-task')
    mkdirSync(apfsDir, { recursive: true })
    initGit(apfsDir, { 'a.ts': 'export const a = 1\n' }, 'main')
    expect(detectWorkspaceIsolation(apfsDir)).toMatchObject({ kind: 'apfs-cow', isolated: true })

    const ovnfsDir = join(parent, 'checkouts', 'legacy-task')
    mkdirSync(ovnfsDir, { recursive: true })
    initGit(ovnfsDir, { 'a.ts': 'export const a = 1\n' }, 'aura/old')
    expect(detectWorkspaceIsolation(ovnfsDir)).toMatchObject({ kind: 'ovnfs-legacy', isolated: false })
  })

  it('validates Colony sisters roster, actors.yaml, and .orca/sisters.json under --sisters-only', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-sisters-')))
    dirs.push(root)
    initGit(root, {
      'openspec/actors.yaml': 'reviewers:\n  - login: aria\n    kind: agent\nagents:\n  - custom-sister\n',
      '.orca/sisters.json': JSON.stringify({ sisters: ['helper-bot'] }),
    }, 'aura/feat', 'external-stranger')

    expect(checkColonyActor(root, { actor: 'aura', sistersOnly: true })).toMatchObject({ allowed: true, source: 'roster' })
    expect(checkColonyActor(root, { actor: 'aria-claude', sistersOnly: true })).toMatchObject({ allowed: true, source: 'roster' })
    expect(checkColonyActor(root, { actor: 'custom-sister', sistersOnly: true })).toMatchObject({ allowed: true, source: 'actors.yaml' })
    expect(checkColonyActor(root, { actor: 'helper-bot', sistersOnly: true })).toMatchObject({ allowed: true, source: 'sisters.json' })
    expect(checkColonyActor(root, { actor: 'outsider', sistersOnly: true })).toMatchObject({ allowed: false, source: 'unrecognized' })
    expect(checkColonyActor(root, { sistersOnly: false })).toMatchObject({ actor: 'external-stranger', allowed: true })
  })

  it('auto profile picks carbon (formal off) on docs-only diff and helium (formal required) on stateful diff', () => {
    const docsProfile = resolveOrcaDynamicProfile({
      profile: 'auto',
      reviewedFiles: ['docs/guide.md', 'README.md'],
      diffOutput: 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n+Updated docs.',
    })
    expect(docsProfile.resolved).toBe('carbon')
    expect(docsProfile.docs_only).toBe(true)
    expect(docsProfile.formal_mode).toBe('off')

    const statefulProfile = resolveOrcaDynamicProfile({
      profile: 'auto',
      reviewedFiles: ['src/quota.ts'],
      diffOutput: 'diff --git a/src/quota.ts b/src/quota.ts\n--- a/src/quota.ts\n+++ b/src/quota.ts\n+export const remainingQuota = cap - used',
    })
    expect(statefulProfile.resolved).toBe('helium')
    expect(statefulProfile.stateful_detected).toBe(true)
    expect(statefulProfile.formal_mode).toBe('required')
  })

  it('runIssueCheck enforces --sisters-only, --require-isolation, and dynamic formal escalation end-to-end', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-e2e-')))
    dirs.push(root)
    initGit(root, { 'quota.ts': 'export const ok = true\n' }, 'main', 'outsider')
    writeFileSync(join(root, 'quota.ts'), 'export function spendQuota(balance: number, amt: number) { return balance - amt }\n')

    const rejected = await runIssueCheck({
      projectRoot: root,
      profile: 'auto',
      sistersOnly: true,
      requireIsolation: true,
      testCmd: 'echo "1 pass, 0 fail"',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
    })

    expect(rejected.decision).toBe('HOLD')
    expect(rejected.profile_resolved.resolved).toBe('helium')
    expect(rejected.profile_resolved.formal_mode).toBe('required')
    expect(rejected.blocking_issues.some(b => b.rule_id === 'COLONY-ACTOR-REJECTED')).toBe(true)
    expect(rejected.blocking_issues.some(b => b.rule_id === 'ISSUE-NO-ISOLATION')).toBe(true)
    expect(rejected.blocking_issues.some(b => b.rule_id === 'FM-005')).toBe(true)
  })

  it('cmdCheck accepts --sisters-only --actor aura --profile carbon on isolated docs change', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-cli-docs-')))
    dirs.push(root)
    initGit(root, { 'README.md': '# Hello\n' }, 'aura/docs-only', 'aura')
    writeFileSync(join(root, 'README.md'), '# Hello\n\nUpdated Colony guide.\n')

    const logs: string[] = []
    const origLog = console.log
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    try {
      const code = await cmdCheck([
        '--profile', 'auto',
        '--sisters-only',
        '--actor', 'aura',
        '--require-isolation',
        '--test-cmd', 'printf "1 pass, 0 fail\\n"',
        '--json',
      ], { root })
      expect(code).toBe(0)
      const receipt = JSON.parse(logs[0]!)
      expect(receipt.decision).toBe('SHIP')
      expect(receipt.profile_resolved.resolved).toBe('carbon')
      expect(receipt.profile_resolved.formal_mode).toBe('off')
      expect(receipt.workspace_isolation.kind).toBe('isolated-branch')
      expect(receipt.colony_actor).toMatchObject({ actor: 'aura', allowed: true })
    } finally {
      console.log = origLog
    }
  })
})
