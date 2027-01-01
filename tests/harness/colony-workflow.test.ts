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
  execSync(`git init -q -b ${branch} && git config user.email 123456+fixture@users.noreply.github.com && git config user.name "${author}" && git add . && git commit -qm base`, { cwd: realRoot })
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
    initGit(apfsDir, { 'a.ts': 'export const a = 1\n' }, 'aura/cow-task')
    // Without a trusted host checkout record, fresh git init inside /apfs-checkouts/ is unverified on all OSes
    expect(detectWorkspaceIsolation(apfsDir)).toMatchObject({ kind: 'unverified-hint', isolated: false, verified_cow: false })
    const trustedRes = detectWorkspaceIsolation(apfsDir, {
      trustedCowRecord: { checkout_path: apfsDir, branch: 'aura/cow-task' },
    })
    if (process.platform === 'darwin') {
      expect(trustedRes).toMatchObject({ kind: 'apfs-cow', isolated: true, verified_cow: true })
    } else {
      expect(trustedRes).toMatchObject({ kind: 'unverified-hint', isolated: false, verified_cow: false })
    }

    // A repository in an apfs-checkouts directory on shared main must fail closed even with a record
    const fakeApfsDir = join(parent, 'apfs-checkouts', 'fake-on-main')
    mkdirSync(fakeApfsDir, { recursive: true })
    initGit(fakeApfsDir, { 'a.ts': 'export const a = 1\n' }, 'main')
    expect(detectWorkspaceIsolation(fakeApfsDir, {
      trustedCowRecord: { checkout_path: fakeApfsDir, branch: 'main' },
    })).toMatchObject({ kind: 'unverified-hint', isolated: false, verified_cow: false })

    const ovnfsDir = join(parent, 'checkouts', 'legacy-task')
    mkdirSync(ovnfsDir, { recursive: true })
    initGit(ovnfsDir, { 'a.ts': 'export const a = 1\n' }, 'aura/old')
    expect(detectWorkspaceIsolation(ovnfsDir)).toMatchObject({ kind: 'ovnfs-legacy', isolated: false })
  })

  it('validates actors under --sisters-only strictly from configured host env and roster without built-in identities', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-sisters-')))
    dirs.push(root)
    initGit(root, {
      'openspec/actors.yaml': 'reviewers:\n  - login: aria\n    kind: agent\nagents:\n  - custom-sister\n',
      '.orca/sisters.json': JSON.stringify({ sisters: ['external-stranger'] }),
    }, 'aura/feat', 'external-stranger')

    const rosterDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-roster-')))
    dirs.push(rosterDir)
    const rosterPath = join(rosterDir, 'actors.yaml')
    writeFileSync(rosterPath, 'agents:\n  - aura\n  - custom-sister\nreviewers:\n  - login: aria\n    kind: agent\n')

    // Advisory mode uses candidate rosters & --actor hint
    expect(checkColonyActor(root, { actor: 'custom-sister', sistersOnly: false })).toMatchObject({ allowed: true, source: 'actors.yaml' })
    expect(checkColonyActor(root, { actor: 'external-stranger', sistersOnly: false })).toMatchObject({ allowed: true, source: 'sisters.json' })

    const saved = {
      ORCA_ACTOR: process.env.ORCA_ACTOR,
      AGENT_ID: process.env.AGENT_ID,
      ORCA_ACTOR_ENV: process.env.ORCA_ACTOR_ENV,
      ORCA_TRUSTED_ROSTER_PATH: process.env.ORCA_TRUSTED_ROSTER_PATH,
      ANIMA_AGENT: process.env.ANIMA_AGENT,
      CUSTOM_ACTOR_VAR: process.env.CUSTOM_ACTOR_VAR,
    }
    delete process.env.ORCA_ACTOR
    delete process.env.AGENT_ID
    delete process.env.ORCA_ACTOR_ENV
    delete process.env.ORCA_TRUSTED_ROSTER_PATH
    delete process.env.ANIMA_AGENT
    delete process.env.CUSTOM_ACTOR_VAR
    try {
      // Negative control: repo-local git config user.name = aura MUST fail closed when host env is unset
      const sisterGitOnly = realpathSync(mkdtempSync(join(tmpdir(), 'orca-sister-gitonly-')))
      dirs.push(sisterGitOnly)
      initGit(sisterGitOnly, { 'a.ts': 'export const a = 1\n' }, 'aura/feat', 'aura')
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ allowed: false, source: 'missing' })
      expect(checkColonyActor(sisterGitOnly, { actor: 'aura', sistersOnly: true })).toMatchObject({ allowed: false, source: 'missing' })

      // ANIMA_AGENT is not a built-in fallback unless explicitly listed in ORCA_ACTOR_ENV.
      process.env.ANIMA_AGENT = 'aura'
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ allowed: false, source: 'missing' })
      delete process.env.ANIMA_AGENT

      // With no configured roster, NO built-in deployment name is trusted.
      for (const name of ['aura', 'aria', 'chatgpt-thoor', 'agora-colony-bot', 'anima-bot', 'aura-gotako[bot]']) {
        process.env.ORCA_ACTOR = name
        expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ allowed: false, source: 'unrecognized' })
      }

      // With a configured host roster, listed identities pass and unlisted/mismatched identities refuse.
      process.env.ORCA_TRUSTED_ROSTER_PATH = rosterPath
      process.env.ORCA_ACTOR = 'aura'
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ allowed: true, source: 'trusted-roster' })
      expect(checkColonyActor(sisterGitOnly, { actor: 'aura', sistersOnly: true })).toMatchObject({ allowed: true, source: 'trusted-roster' })
      expect(checkColonyActor(sisterGitOnly, { actor: 'coda', sistersOnly: true })).toMatchObject({ allowed: false, source: 'mismatched' })
      process.env.ORCA_ACTOR = 'unlisted-bot'
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ allowed: false, source: 'unrecognized' })

      // Configured fallback env variable via ORCA_ACTOR_ENV works when ORCA_ACTOR and AGENT_ID are unset.
      delete process.env.ORCA_ACTOR
      process.env.ORCA_ACTOR_ENV = 'CUSTOM_ACTOR_VAR'
      process.env.CUSTOM_ACTOR_VAR = 'aria'
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ actor: 'aria', allowed: true, source: 'trusted-roster' })

      // Built-in AGENT_ID still works without ORCA_ACTOR_ENV.
      delete process.env.ORCA_ACTOR_ENV
      delete process.env.CUSTOM_ACTOR_VAR
      process.env.AGENT_ID = 'custom-sister'
      expect(checkColonyActor(sisterGitOnly, { sistersOnly: true })).toMatchObject({ actor: 'custom-sister', allowed: true, source: 'trusted-roster' })
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v
        else delete process.env[k]
      }
    }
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

    const rosterDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-cli-roster-')))
    dirs.push(rosterDir)
    const rosterPath = join(rosterDir, 'actors.yaml')
    writeFileSync(rosterPath, 'agents:\n  - aura\n')

    const logs: string[] = []
    const origLog = console.log
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    const prevActor = process.env.ORCA_ACTOR
    const prevRoster = process.env.ORCA_TRUSTED_ROSTER_PATH
    process.env.ORCA_ACTOR = 'aura'
    process.env.ORCA_TRUSTED_ROSTER_PATH = rosterPath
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

      // Mixed committed branch changes + uncommitted working-tree edit must keep committed stateful file under formal=required
      const mixedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'orca-mixed-diff-')))
      dirs.push(mixedRoot)
      initGit(mixedRoot, { 'README.md': '# init\n', 'quota.ts': 'export const ok = true\n' }, 'master', 'aura')
      execSync('git checkout -qb aura/mixed', { cwd: mixedRoot })
      writeFileSync(join(mixedRoot, 'quota.ts'), 'export function spendQuota(balance: number, amt: number) { return balance - amt }\n')
      execSync('git add quota.ts && git commit -qm "add quota without law"', { cwd: mixedRoot })
      // Edit an unrelated tracked file without committing
      writeFileSync(join(mixedRoot, 'README.md'), '# init\n\nuncommitted note\n')
      const mixedReceipt = await runIssueCheck({
        projectRoot: mixedRoot,
        formal: 'required',
        testCmd: 'echo "1 pass, 0 fail"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
      })
      expect(mixedReceipt.reviewed_files).toContain('quota.ts')
      expect(mixedReceipt.reviewed_files).toContain('README.md')
      expect(mixedReceipt.decision).not.toBe('SHIP')
      expect(mixedReceipt.blocking_issues.some(b => b.rule_id === 'FM-005')).toBe(true)

      // Unknown / legacy escalation verdicts never turn into SHIP
      const escReceipt = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'echo "1 pass, 0 fail"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
        sealReviewFn: async () => ({
          verdict: 'ESCALATE_TO_REVIEWER' as unknown as 'PASS',
          trust_score: 85,
          blocking_issues: [],
          next_action: 'request reviewers',
        }),
      })
      expect(escReceipt.decision).toBe('REQUEST_REVIEWERS')
      expect(escReceipt.seal_verdict).toBe('REQUEST_REVIEWERS')

      const unknownVerdictReceipt = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'echo "1 pass, 0 fail"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
        sealReviewFn: async () => ({
          verdict: 'WEIRD_CUSTOM_VERDICT' as unknown as 'PASS',
          trust_score: 99,
          blocking_issues: [],
          next_action: 'none',
        }),
      })
      expect(unknownVerdictReceipt.decision).toBe('HOLD')
      expect(unknownVerdictReceipt.seal_verdict).toBe('BLOCK')

      // Empty --test-cmd output holds with E001
      const emptyTestCmd = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'true',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '', duration_ms: 1 }),
      })
      expect(emptyTestCmd.decision).toBe('HOLD')
      expect(emptyTestCmd.blocking_issues.some(b => b.rule_id === 'E001')).toBe(true)

      // --test-log with a passing test name containing lowercase "fail" is allowed cleanly
      const logDir = mkdtempSync(join(tmpdir(), 'orca-ok-log-'))
      dirs.push(logDir)
      const okLogPath = join(logDir, 'ok.log')
      writeFileSync(okLogPath, '✓ should fail on bad input\n2 pass, 0 fail\n')
      const logWithFailWord = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testLogPath: okLogPath,
      })
      expect(logWithFailWord.decision).toBe('SHIP')

      // Docs/prose strings containing ".only(" do not trigger TW206; test drift mutated by --test-cmd throws
      writeFileSync(join(root, 'guide.md'), 'Never use `it.only("x", () => {})` in tests.\n')
      execSync('git add guide.md', { cwd: root })
      const docsOnlyOk = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'echo "1 pass, 0 fail"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
      })
      expect(docsOnlyOk.decision).toBe('SHIP')

      await expect(runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'mutate-tracked',
        execCommand: (command) => {
          writeFileSync(join(root, 'README.md'), '# Mutated during test!\n')
          return { command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }
        },
      })).rejects.toThrow(/changed while orca check was running/i)
    } finally {
      console.log = origLog
      if (prevActor !== undefined) process.env.ORCA_ACTOR = prevActor
      else delete process.env.ORCA_ACTOR
      if (prevRoster !== undefined) process.env.ORCA_TRUSTED_ROSTER_PATH = prevRoster
      else delete process.env.ORCA_TRUSTED_ROSTER_PATH
    }

    // Filtered commands (-t / --testNamePattern across npm/pnpm/jest) all fail TW206
    for (const filteredCmd of [
      'npm test -- -t "quota"',
      'pnpm test -t quota',
      'jest -t=quota',
      'npm test -- --testNamePattern=quota',
    ]) {
      const filteredRes = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: filteredCmd,
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 passed', duration_ms: 1 }),
      })
      expect(filteredRes.decision).toBe('HOLD')
      expect(filteredRes.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
    }

    // Non-executable .only() in test file comments or strings must NOT trigger TW206,
    // while executable it.only/test.only AFTER a URL string literal on the same line MUST trigger TW206!
    writeFileSync(join(root, 'safe.test.ts'), [
      '// it.only("x", () => {})',
      'const s = "it.only("',
      'expect(s).toContain("only")',
    ].join('\n'))
    execSync('git add safe.test.ts', { cwd: root })
    const commentOnlyOk = await runIssueCheck({
      projectRoot: root,
      formal: 'off',
      testCmd: 'echo "1 pass, 0 fail"',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
    })
    expect(commentOnlyOk.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(false)

    for (const urlThenOnly of [
      "const url = 'https://example.org'; it.only('a', () => {})",
      "expect(p).toBe('http://x/y'); test.only('covers it', () => {})",
    ]) {
      writeFileSync(join(root, 'url-only.test.ts'), `${urlThenOnly}\n`)
      execSync('git add url-only.test.ts', { cwd: root })
      const urlOnlyBlocked = await runIssueCheck({
        projectRoot: root,
        formal: 'off',
        testCmd: 'echo "1 pass, 0 fail"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
      })
      expect(urlOnlyBlocked.decision).toBe('HOLD')
      expect(urlOnlyBlocked.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
    }
    execSync('git rm -qf url-only.test.ts', { cwd: root })

    // Installed seal-gate 0.6.1+ confirms dynamic_profile for explicit profiles; mismatch still holds.
    const confirmedProfile = await runIssueCheck({
      projectRoot: root,
      formal: 'off',
      profile: 'carbon',
      testCmd: 'echo "1 pass, 0 fail"',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
    })
    expect(confirmedProfile.decision).toBe('SHIP')
    expect(confirmedProfile.seal_profile_honored).toBe(true)
    expect(confirmedProfile.blocking_issues.some(b => b.rule_id === 'ISSUE-PROFILE-UNSUPPORTED')).toBe(false)

    const mismatchProfile = await runIssueCheck({
      projectRoot: root,
      formal: 'off',
      profile: 'carbon',
      testCmd: 'echo "1 pass, 0 fail"',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
      sealReviewFn: async () => ({
        verdict: 'PASS',
        trust_score: 100,
        blocking_issues: [],
        next_action: 'none',
        dynamic_profile: { resolved: 'neon' },
      } as unknown as { verdict: 'PASS'; trust_score: number; blocking_issues: []; next_action: string }),
    })
    expect(mismatchProfile.decision).toBe('HOLD')
    expect(mismatchProfile.blocking_issues.some(b => b.rule_id === 'ISSUE-PROFILE-MISMATCH')).toBe(true)
  })
})
