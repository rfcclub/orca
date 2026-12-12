import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runGateCode } from '../../src/harness/gate-code.ts'
import { KNOWN_GATE_VERDICTS, readLatestVerdicts, recheckPendingPath } from '../../src/harness/gate-plan.ts'
import { TransitionGuard } from '../../src/harness/transition-guard.ts'
import { reviewedCodeDiff } from '../../src/harness/code-diff.ts'
import { sha256String } from '../../src/harness/phase-json.ts'
import { GATE_VERDICTS } from '../../src/harness/types.ts'

// Findings filed from the review of rfcclub/orca#33: #34, #35, #36, #37, #39 and #41.
const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url))
const roots: string[] = []
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
const PASS = async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' })

afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync('chmod', ['-R', 'u+rwx', root])
    rmSync(root, { recursive: true, force: true })
  }
})

const git = (root: string, ...args: string[]) => execFileSync('git',
  ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' })

function selfCheck(change: string, claims: string[], evidence: unknown[]) {
  writeFileSync(join(change, 'self-check.md'), '# Self-Check\n\n## Claims\n' + claims.map(c => `- ${c}`).join('\n') +
    '\n\n## Evidence\n```json\n' + JSON.stringify(evidence) + '\n```\n')
}

/** A committed project whose working tree has `head` as source.js (or no change when head is null). */
function project(head: string | null = 'export const v = 2;\n') {
  const root = mkdtempSync(join(tmpdir(), 'orca-review-findings-'))
  roots.push(root)
  const change = join(root, 'openspec/changes/findings')
  mkdirSync(change, { recursive: true })
  writeFileSync(join(root, 'source.js'), 'export const v = 1;\n')
  writeFileSync(join(change, 'spec.md'), '# Spec\n## Requirements\n### Requirement: V\nThe value MUST be two.\n')
  selfCheck(change, ['changed v'], [{ type: 'command', command: 'npm test', exit_code: 0, output: '1 pass, 0 fail' }])
  git(root, 'init', '-q')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'base')
  if (head !== null) writeFileSync(join(root, 'source.js'), head)
  return { root, change }
}

/** A PASS receipt bound to the current diff; degraded mode (no phase.json) so finish reads receipts only. */
function seedPass(change: string) {
  const verdictDir = join(change, '.harness/gate-verdicts')
  mkdirSync(verdictDir, { recursive: true })
  writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({
    verdict: 'PASS', trust_score: 100, bound_diff_sha256: sha256String(reviewedCodeDiff(change)),
  }))
  expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  expect(() => new TransitionGuard(change).canEnter('finish')).not.toThrow()
  return verdictDir
}

const latestReceipt = (verdictDir: string) => {
  const names = readdirSync(verdictDir).filter(n => /^\d+\.json$/.test(n)).sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)))
  return JSON.parse(readFileSync(join(verdictDir, names.at(-1)!), 'utf8'))
}
const markers = (change: string) => existsSync(recheckPendingPath(change)) ? readdirSync(recheckPendingPath(change)) : []

describe('#34 malformed self-check evidence on a rerun', () => {
  it('supersedes a prior PASS with a stated BLOCK before refusing, and leaves no marker', async () => {
    const { root, change } = project()
    const verdictDir = seedPass(change)
    selfCheck(change, ['changed v'], [{ type: 'command', command: 'npm test', exit_code: 0, output: 7 }])
    let reviewed = false
    await expect(runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => { reviewed = true; return PASS() } }))
      .rejects.toMatchObject({ code: 'test_evidence_invalid', reason: 'malformed' })
    expect(reviewed).toBe(false)
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(latestReceipt(verdictDir).blocking_issues[0].rule_id).toBe('SELF_CHECK_EVIDENCE')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/)
    expect(markers(change)).toEqual([])
  })

  it('records nothing when there was no prior verdict to supersede', async () => {
    const { root, change } = project()
    selfCheck(change, ['changed v'], [{ type: 'command', command: 'npm test', exit_code: 0, output: 7 }])
    await expect(runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS }))
      .rejects.toMatchObject({ code: 'test_evidence_invalid' })
    expect(existsSync(join(change, '.harness/gate-verdicts'))).toBe(false)
    expect(markers(change)).toEqual([])
    expect(readLatestVerdicts(change)).toEqual({})
  })
})

describe('#35 bug-fix classification', () => {
  it('does not apply TW203 to an empty diff whose self-check claim says "fix:"', async () => {
    const { root, change } = project(null)
    selfCheck(change, ['fix: tidy the value'], [{ type: 'command', command: 'npm test', exit_code: 0, output: '1 pass, 0 fail' }])
    git(root, 'commit', '-qam', 'self-check')
    expect(reviewedCodeDiff(change)).toBe('')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })
    expect(result.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(false)
    expect(result.verdict).toBe('PASS')
  })

  it('still applies TW203 when the reviewed diff itself is a bug fix without replay evidence', async () => {
    const { root, change } = project('// fix off-by-one bug\nexport const v = 2;\n')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })
    expect(result.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(true)
    expect(result.verdict).toBe('BLOCK')
  })
})

describe('#36 escalation from SEAL', () => {
  it('keeps one verdict list for reading and recording', () => {
    expect([...KNOWN_GATE_VERDICTS]).toEqual([...GATE_VERDICTS])
  })

  it('records a SEAL ESCALATE_TO_HUMAN as REQUEST_REVIEWERS and finish reports the escalation, not BLOCK', async () => {
    const { root, change } = project()
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'ESCALATE_TO_HUMAN', trust_score: 40, blocking_issues: [], next_action: 'ask' }) })
    expect(result.verdict).toBe('REQUEST_REVIEWERS')
    const latest = readLatestVerdicts(change).code
    expect(latest?.verdict).toBe('REQUEST_REVIEWERS')
    expect(latest?.invalid_receipt).toBeUndefined()
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/REQUEST_REVIEWERS/)
  })
})

describe('#13 review request record', () => {
  it('records base, diff, findings, what is not verified and the tests for a REQUEST_REVIEWERS verdict, without the diff', async () => {
    const { root, change } = project('export const v = 2; // SECRET_DIFF_MARKER\n')
    const long = 'x'.repeat(2000)
    await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'ESCALATE_TO_REVIEWER', trust_score: 40, next_action: 'ask',
        blocking_issues: [{ type: 'SCOPE_RISK', severity: 'MEDIUM', rule_id: 'AX501', evidence: long }],
        assumptions_detected: ['L2 review not run'] }) })
    const receipt = latestReceipt(join(change, '.harness/gate-verdicts'))
    const head = git(root, 'rev-parse', 'HEAD').trim()
    expect(receipt.applies_to).toEqual({ base: head, diff_sha256: receipt.bound_diff_sha256 })
    const r = receipt.review_request
    expect(r.applies_to).toEqual(receipt.applies_to)
    expect(r.reasons).toHaveLength(1)
    expect(r.reasons[0]).toMatchObject({ finding: 'SCOPE_RISK', rule_id: 'AX501', severity: 'MEDIUM' })
    expect(r.reasons[0].evidence.text.length).toBeLessThan(long.length)
    expect(r.reasons[0].evidence.truncated).toMatchObject({ original_chars: 2000 })
    expect(r.reasons[0].question).toMatch(/AX501/)
    expect(r.not_verified).toEqual([{ text: 'L2 review not run' }])
    expect(r.tests).toEqual([expect.objectContaining({ command: 'npm test', exit_code: 0 })])
    expect(r.build).toBe('unknown')
    expect(r.next_action).toMatch(/commit, push and open or update the pull request/)
    expect(JSON.stringify(r)).not.toContain('SECRET_DIFF_MARKER')
  })

  it('carries base and diff on every verdict, and a review request only on REQUEST_REVIEWERS', async () => {
    const { root, change } = project()
    await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })
    const receipt = latestReceipt(join(change, '.harness/gate-verdicts'))
    expect(receipt.applies_to.base).toMatch(/^[0-9a-f]{40}$/)
    expect(receipt.review_request).toBeUndefined()
  })
})

describe('#37 fail-closed write failure after a SEAL failure', () => {
  it('reports the original SEAL error with the write failure attached, and stays blocked', async () => {
    const { root, change } = project()
    seedPass(change)
    // The verdict directory is replaced by a file, so the fail-closed receipt cannot be written (root or not).
    rmSync(join(change, '.harness/gate-verdicts'), { recursive: true })
    writeFileSync(join(change, '.harness/gate-verdicts'), 'not a directory')
    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => { throw new Error('review API failed') } }).then(() => null, (e: Error) => e)
    expect(error?.message).toMatch(/^review API failed/)
    expect(error?.message).toMatch(/fail-closed BLOCK receipt could not be written/)
    expect(markers(change).length).toBe(1)
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
  })
})

describe('#39 unwritable .harness', () => {
  it.skipIf(isRoot)('blocks a recorded PASS at finish and in gate-pipeline when .harness cannot be written', async () => {
    const { root, change } = project()
    seedPass(change)
    chmodSync(join(change, '.harness'), 0o555)
    await expect(runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })).rejects.toThrow()
    const latest = readLatestVerdicts(change).code
    expect(latest?.verdict).toBe('BLOCK')
    expect(latest?.harness_unwritable).toBe(true)
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/\.harness is not writable/)
    const pipeline = spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' })
    expect(pipeline.status, pipeline.stdout + pipeline.stderr).not.toBe(0)
    chmodSync(join(change, '.harness'), 0o755)
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  })
})

describe('#39 unwritable pending-marker directory', () => {
  it.skipIf(isRoot)('blocks a recorded PASS when the marker directory refuses writes while .harness stays writable', async () => {
    const { root, change } = project()
    seedPass(change)
    mkdirSync(recheckPendingPath(change))
    chmodSync(recheckPendingPath(change), 0o555)
    await expect(runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })).rejects.toThrow()
    expect(markers(change)).toEqual([])
    const latest = readLatestVerdicts(change).code
    expect(latest?.verdict).toBe('BLOCK')
    expect(latest?.harness_unwritable).toBe(true)
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/pending-marker directory/)
    chmodSync(recheckPendingPath(change), 0o755)
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  })
})

describe('#41 aborted rerun with a prior verdict', () => {
  it('routes a final revalidation read that throws through the same abort, keeping its error', async () => {
    const { root, change } = project()
    const verdictDir = seedPass(change)
    const limit = Buffer.byteLength(reviewedCodeDiff(change)) + 64
    // The review grows the tracked diff past the byte ceiling, so the final diff collection throws.
    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, diffMaxBytes: limit,
      sealReviewFn: async () => { writeFileSync(join(root, 'source.js'), 'export const v = 2;\n' + '// pad\n'.repeat(200)); return PASS() } })
      .then(() => null, (e: Error & { code?: string }) => e)
    expect((error as { code?: string } | null)?.code).toBe('diff_collection_failed')
    expect(markers(change)).toEqual([])
    const receipt = latestReceipt(verdictDir)
    expect(receipt.blocking_issues[0].rule_id).toBe('GATE_RUN_ABORTED')
    expect(receipt.blocking_issues[0].evidence).toMatch(/Final revalidation failed/)
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')

    writeFileSync(join(root, 'source.js'), 'export const v = 2;\n')
    const rerun = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, diffMaxBytes: limit, sealReviewFn: PASS })
    expect(rerun.verdict).toBe('PASS')
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  })

  it('supersedes the prior verdict with a stated BLOCK, clears its own marker, and a later run in the same process publishes', async () => {
    const { root, change } = project()
    const verdictDir = seedPass(change)
    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => { writeFileSync(join(root, 'source.js'), 'export const v = 3;\n'); return PASS() } })
      .then(() => null, (e: Error) => e)
    expect(error?.message).toMatch(/Reviewed diff changed during gate-code.*superseded by BLOCK/)
    expect(markers(change)).toEqual([])
    expect(latestReceipt(verdictDir).blocking_issues[0].rule_id).toBe('GATE_RUN_ABORTED')
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/)

    const rerun = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn: PASS })
    expect(rerun.verdict).toBe('PASS')
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  })

  it('records nothing and clears its marker when there was no prior verdict', async () => {
    const { root, change } = project()
    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: async () => { writeFileSync(join(root, 'source.js'), 'export const v = 3;\n'); return PASS() } })
      .then(() => null, (e: Error) => e)
    expect(error?.message).toMatch(/no verdict recorded/)
    expect(markers(change)).toEqual([])
    expect(existsSync(join(change, '.harness/gate-verdicts'))).toBe(false)
  })
})
