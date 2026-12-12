import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redGreenEvidence, regressionEvidence, runGateCode, sealRedGreenSupport } from '../../src/harness/gate-code.ts'
import { createPhaseJson, LIFECYCLE, readPhaseJson, recordGateVerdict, recordPhaseComplete, sha256String } from '../../src/harness/phase-json.ts'
import { TransitionGuard } from '../../src/harness/transition-guard.ts'
import { readLatestVerdicts, recheckPendingPath } from '../../src/harness/gate-plan.ts'
import { runPipelineGate } from '../../src/harness/pipeline-gate.ts'
import { reviewedCodeDiff } from '../../src/harness/code-diff.ts'
import { executeTests, hashBytes } from '../../src/verify/execution.ts'

/**
 * Change 1 (Option B-prime) contract tests against real bundled seal-gate@0.6.0-beta.2.
 * Scope note: most cases call runGateCode with skipStateCheck: true (or injected seams for
 * fault cases) and do not prove the full CLI/phase workflow except where explicitly invoked.
 */

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url))
const modules = fileURLToPath(new URL('../../node_modules', import.meta.url))
const roots: string[] = []
const assertionName = '[discount-correct] applies one-unit discount'

const NEUTRAL_LOG = '1 pass, 0 fail'
const KEYWORD_LOG = '1 pass, 0 fail (regression)'
const FORGED_RED_GREEN_LOG = [
  'RED (regression repro before fix):',
  `tests/discount.test.js (fail) ${assertionName}`,
  'AssertionError: expected 8 to be 9',
  '1 fail, 0 pass',
  'exit code 1',
  '',
  'GREEN (after fix):',
  `tests/discount.test.js (pass) ${assertionName}`,
  '1 pass, 0 fail',
  'exit code 0',
].join('\n')

const LOG_VARIANTS: Array<[string, string]> = [
  ['neutral-log', NEUTRAL_LOG],
  ['keyword-log', KEYWORD_LOG],
  ['forged-red-green-log', FORGED_RED_GREEN_LOG],
]

const git = (root: string, ...args: string[]) => execFileSync(
  'git',
  ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
  { cwd: root, encoding: 'utf8' },
)

interface FixtureOptions {
  baseSource?: string
  headSource?: string
  testSource?: string
  testLog?: string
  traceability?: string
}

function writeSelfCheckLog(change: string, testLog: string) {
  writeFileSync(
    join(change, 'self-check.md'),
    '# Self-Check\n\n## Claims\n- fix: discount subtracts one unit\n\n## Evidence\n```json\n' +
      JSON.stringify([{ type: 'command', command: 'npm test', exit_code: 0, output: testLog }]) +
      '\n```\n',
  )
}

function createRepoFixture(opts: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orca-seal-tw203-'))
  roots.push(root)
  const change = join(root, 'openspec/changes/discount-fix')
  mkdirSync(change, { recursive: true })
  mkdirSync(join(root, 'tests'), { recursive: true })

  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules\n')
  writeFileSync(join(root, 'source.js'), opts.baseSource ?? 'export const discount = (price) => price - 2;\n')
  writeFileSync(join(root, 'tests/discount.test.js'), opts.testSource ?? [
    "import { it, expect } from 'vitest';",
    "import { discount } from '../source.js';",
    `it('${assertionName}', () => { expect(discount(10)).toBe(9); });`,
    '',
  ].join('\n'))
  writeFileSync(join(change, 'spec.md'), [
    '# Discount Specification',
    '## Requirements',
    '### Requirement: Discount',
    'The discount function MUST subtract one unit from the input price.',
    '#### Scenario: Correct',
    '- **WHEN** discount is called with 10',
    '- **THEN** it returns 9',
    '',
  ].join('\n'))
  writeFileSync(
    join(change, '.traceability.yaml'),
    opts.traceability ?? 'scenarios:\n  - scenario: discount-correct\n    test: tests/discount.test.js\n',
  )
  writeSelfCheckLog(change, opts.testLog ?? NEUTRAL_LOG)

  git(root, 'init', '-q')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'base')
  symlinkSync(modules, join(root, 'node_modules'), 'dir')

  writeFileSync(join(root, 'source.js'), opts.headSource ?? '// fix the off-by-one bug in discount calculation\nexport const discount = (price) => price - 1;\n')
  return { root, change }
}

function seedBoundPass(change: string, priorFile = '1000.json') {
  createPhaseJson(change, 'discount-fix')
  for (const phase of LIFECYCLE.filter(p => p !== 'finish')) {
    recordPhaseComplete(change, phase, [], [], null)
  }
  const diffHash = sha256String(reviewedCodeDiff(change))
  recordGateVerdict(change, {
    verdict: 'PASS',
    bound_diff_sha256: diffHash,
    evidence_bound: { test_log_sha256: sha256String(NEUTRAL_LOG), build_log_sha256: null },
  })
  const verdictDir = join(change, '.harness/gate-verdicts')
  mkdirSync(verdictDir, { recursive: true })
  const priorPath = join(verdictDir, priorFile)
  const priorContent = JSON.stringify({ verdict: 'PASS', trust_score: 100, bound_diff_sha256: diffHash })
  writeFileSync(priorPath, priorContent)
  return { diffHash, verdictDir, priorPath, priorContent }
}

function assertBlockedEverywhere(
  change: string,
  result: { verdict: string; blocking_issues: Array<{ rule_id?: string }>; original_seal_verdict?: string },
  expectedVerdict: 'BLOCK' | 'REQUEST_REVIEWERS' = 'BLOCK',
) {
  expect(result.verdict).toBe(expectedVerdict)
  expect(result.original_seal_verdict).toBeDefined()
  expect(result.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(true)
  const latest = readLatestVerdicts(change)
  expect(latest.code?.verdict).toBe(expectedVerdict)
  if (existsSync(join(change, 'phase.json'))) {
    expect(readPhaseJson(change).gate_code_verdict?.verdict).toBe(expectedVerdict)
  }
  const pipeline = runPipelineGate([{
    change: 'discount-fix',
    verdict: latest.code!.verdict,
    trust_score: latest.code?.trust_score,
    plan: { verdict: 'PASS', required: true },
  }])
  expect(pipeline.decision).not.toBe('SHIP')
}

function assertStalePassBlocked(change: string, priorPath: string, priorContent: string, root?: string) {
  expect(existsSync(priorPath)).toBe(true)
  expect(readFileSync(priorPath, 'utf8')).toBe(priorContent)
  const latest = readLatestVerdicts(change)
  expect(latest.code?.verdict).toBe('BLOCK')
  expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
  expect(runPipelineGate([
    { change: 'discount-fix', verdict: latest.code!.verdict, trust_score: latest.code?.trust_score, plan: { verdict: 'PASS', required: true } },
  ]).decision).toBe('HOLD')
  if (root) {
    const cliAfter = spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' })
    expect(cliAfter.status, cliAfter.stdout + cliAfter.stderr).not.toBe(0)
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('gate-code Option B-prime monotonic TW203 enforcement against real bundled seal-gate', () => {
  it('valid-replay-clears-seal-tw203-through-red-green', async () => {
    const { root, change } = createRepoFixture()
    const testHash = hashBytes(readFileSync(join(root, 'tests/discount.test.js')))
    expect(regressionEvidence(root, change)).toEqual({
      red: [{ test: 'tests/discount.test.js', name: assertionName, status: 'failed', test_sha256: testHash }],
      green: [{ test: 'tests/discount.test.js', name: assertionName, status: 'passed', test_sha256: testHash }],
    })
    const record = redGreenEvidence(root, change)!
    expect(record.red).toMatchObject({ test: `tests/discount.test.js > ${assertionName}`, exit_code: 1 })
    expect(record.red.output).toBe('AssertionError at tests/discount.test.js:3')
    expect(record.green).toEqual({ test: record.red.test, exit_code: 0, output: '' })
    expect(await sealRedGreenSupport(record)).toEqual({ ok: true })

    // The same diff and log without the record: the bundled Seal treats the change as a bug fix and keeps TW203.
    const sealInputs: Array<{ evidence: Record<string, unknown> }> = []
    const { Seal } = await import('seal-gate')
    const withoutRecord = await runGateCode({
      changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: input => {
        const { red_green: _dropped, ...evidence } = (input as { evidence: Record<string, unknown> }).evidence
        sealInputs.push(input as { evidence: Record<string, unknown> })
        return Seal.review({ ...(input as object), evidence } as never)
      },
    })
    expect(sealInputs[0].evidence.red_green).toEqual(record)
    // The assertion message quotes the actual and expected values; none of it reaches Seal.
    expect(JSON.stringify(sealInputs[0])).not.toContain('expected 8 to be 9')
    expect(withoutRecord.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(true)
    expect(withoutRecord.verdict).toBe('REVISE')
    expect(withoutRecord.original_seal_verdict).toBeUndefined()

    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    expect(result.blocking_issues).toEqual([])
    expect(result.verdict).toBe('PASS')
    expect(result.original_seal_verdict).toBeUndefined()
    const verdicts = join(change, '.harness/gate-verdicts')
    const latest = JSON.parse(readFileSync(join(verdicts, readdirSync(verdicts).sort().at(-1)!), 'utf8'))
    expect(latest).toMatchObject({ regression_evidence: true, red_green_evidence: true, verdict: 'PASS' })
  }, 90000)

  it('seal-red-green-support-fails-closed-without-the-contract', async () => {
    const record = {
      red: { test: 'tests/a.test.js > [a] works', exit_code: 1, output: 'AssertionError: expected 8 to be 9' },
      green: { test: 'tests/a.test.js > [a] works', exit_code: 0, output: '' },
    }
    expect(await sealRedGreenSupport(record)).toEqual({ ok: true })
    const missing = await sealRedGreenSupport(record, () => Promise.reject(new Error('Cannot find module')))
    expect(missing).toMatchObject({ ok: false, reason: expect.stringContaining('no evidence.red_green contract') })
    const noExport = await sealRedGreenSupport(record, async () => ({}))
    expect(noExport).toMatchObject({ ok: false, reason: expect.stringContaining('assessRegressionEvidence is not exported') })
    const mismatched = await sealRedGreenSupport({ ...record, green: { ...record.green, test: 'tests/a.test.js > [b] other' } })
    expect(mismatched).toMatchObject({ ok: false, reason: expect.stringContaining('not for the same test') })
    const crash = await sealRedGreenSupport({ ...record, red: { ...record.red, output: 'SyntaxError: Unexpected token' } })
    expect(crash).toMatchObject({ ok: false, reason: expect.stringContaining('no assertion failure') })
    const exitZero = await sealRedGreenSupport({ ...record, red: { ...record.red, exit_code: 0 } })
    expect(exitZero).toMatchObject({ ok: false, reason: expect.stringContaining('exited 0') })
  })

  it('valid-replay-refused-by-seal-keeps-tw203-and-says-why', async () => {
    const { root, change } = createRepoFixture()
    const sealInputs: Array<{ evidence: Record<string, unknown> }> = []
    const { Seal } = await import('seal-gate')
    // A Seal that does not read evidence.red_green: the gate still sends the record (the bundled Seal
    // accepts it), but the reviewer ignores it, so TW203 stays.
    const result = await runGateCode({
      changeDir: change, projectRoot: root, skipStateCheck: true,
      sealReviewFn: input => {
        sealInputs.push(input as { evidence: Record<string, unknown> })
        const { red_green: _ignored, ...evidence } = (input as { evidence: Record<string, unknown> }).evidence
        return Seal.review({ ...(input as object), evidence } as never)
      },
    })
    expect(sealInputs[0].evidence.red_green).toBeDefined()
    expect(result.verdict).not.toBe('PASS')
    expect(result.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(true)
  }, 90000)

  it('valid-replay-with-independent-blocker-preserves-seal-verdict', async () => {
    const { root, change } = createRepoFixture({
      headSource: '// fix off-by-one bug in discount with admin auth check\nexport const discount = (price, adminAuthToken) => (adminAuthToken ? price - 1 : price - 1);\n',
    })
    expect(regressionEvidence(root, change)).toBeDefined()
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    expect(result.blocking_issues.some(i => i.rule_id === 'TW205')).toBe(true)
    expect(result.verdict).not.toBe('PASS')
  }, 90000)

  it('valid-replay-same-assertion-pair-passes-with-keyword-log', async () => {
    const { root, change } = createRepoFixture({ testLog: KEYWORD_LOG })
    const ev = regressionEvidence(root, change)
    expect(ev).toBeDefined()
    expect(ev!.red[0].name).toBe(ev!.green[0].name)
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    expect(result.verdict).toBe('PASS')
    expect(result.blocking_issues).toEqual([])
  }, 90000)

  it('scope-limit-bug-fix-without-diff-keyword-not-classified-by-tw203', async () => {
    const { root, change } = createRepoFixture({
      baseSource: 'export const discount = (price) => price - 1;\n',
      headSource: 'export const discount = (price) => (price - 1);\n',
    })
    expect(regressionEvidence(root, change)).toBeUndefined()
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    expect(result.blocking_issues.some(i => i.rule_id === 'TW203')).toBe(false)
    expect(result.verdict).toBe('PASS')
  }, 90000)

  const negativeCases: Array<[string, (testLog: string) => { root: string; change: string }]> = [
    ['missing-replay', testLog => createRepoFixture({
      baseSource: 'export const discount = (price) => price - 1;\n',
      headSource: '// fix bug in discount formatting\nexport const discount = (price) => (price - 1);\n',
      testLog,
    })],
    ['stale-after-real-replay', testLog => {
      const fx = createRepoFixture()
      expect(regressionEvidence(fx.root, fx.change)).toBeDefined()
      git(fx.root, 'add', 'source.js')
      git(fx.root, 'commit', '-qm', 'commit prior fix')
      writeFileSync(join(fx.root, 'source.js'), '// fix another bug in discount\nexport const discount = (price) => (price - 1);\n')
      writeFileSync(join(fx.change, '.orca-red.json'), JSON.stringify({
        version: 1,
        execution: { outcome: 'red', tests: { 'tests/discount.test.js': '0'.repeat(64) }, assertions: [{ id: 'discount-correct', test: 'tests/discount.test.js', name: assertionName, status: 'failed' }] },
      }))
      writeSelfCheckLog(fx.change, testLog)
      return fx
    }],
    ['base-setup-import-error', testLog => createRepoFixture({
      baseSource: "throw new Error('module setup failure');\nexport const discount = (price) => price - 2;\n",
      headSource: '// fix bug in discount module startup\nexport const discount = (price) => price - 1;\n',
      testLog,
    })],
    ['mismatched-assertion-mapping', testLog => createRepoFixture({
      testLog,
      traceability: 'scenarios:\n  - scenario: discount-correct\n    test: tests/discount.test.js\n    assertion: "[wrong-scenario] unrelated test"\n',
    })],
  ]

  const negativeMatrix = negativeCases.flatMap(([name, build]) =>
    LOG_VARIANTS.map(([logLabel, testLog]) => [name, logLabel, testLog, build] as const),
  )

  it.each(negativeMatrix)('%s blocks TW203 (%s)', async (_name, _logLabel, testLog, build) => {
    const { root, change } = build(testLog)
    expect(regressionEvidence(root, change)).toBeUndefined()
    expect(redGreenEvidence(root, change)).toBeUndefined()
    createPhaseJson(change, 'discount-fix')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    assertBlockedEverywhere(change, result)
  }, 90000)

  it('multi-assertion-without-mapped-red-blocks-tw203-under-keyword-log', async () => {
    const { root, change } = createRepoFixture({
      baseSource: 'export const discount = (price) => price - 1;\nexport const bonus = () => 5;\n',
      headSource: '// fix bug in discount helper\nexport const discount = (price) => (price - 1);\nexport const bonus = () => 5;\n',
      testSource: "import { it, expect } from 'vitest';\nimport { discount, bonus } from '../source.js';\nit('[unrelated-bonus] computes bonus', () => { expect(bonus()).toBe(5); });\n" +
        `it('${assertionName}', () => { expect(discount(10)).toBe(9); });\n`,
      testLog: KEYWORD_LOG,
    })
    expect(regressionEvidence(root, change)).toBeUndefined()
    createPhaseJson(change, 'discount-fix')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    assertBlockedEverywhere(change, result)
  }, 90000)

  it('conditional-mismatched-assertion-name-between-base-and-head-blocks-tw203', async () => {
    const { root, change } = createRepoFixture({
      testSource: "import { it, expect } from 'vitest';\nimport { discount } from '../source.js';\n" +
        "if (discount(10) === 8) { it('[discount-correct] base name', () => { expect(discount(10)).toBe(9); }); }\n" +
        "else { it('[discount-correct] head name', () => { expect(true).toBe(true); }); }\n",
      testLog: KEYWORD_LOG,
    })
    expect(regressionEvidence(root, change)).toBeUndefined()
    createPhaseJson(change, 'discount-fix')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    assertBlockedEverywhere(change, result)
  }, 90000)

  it('missing-replay-with-independent-tw205-preserves-escalate-and-blocks-pipeline', async () => {
    const { root, change } = createRepoFixture({
      baseSource: 'export const discount = (price) => price - 1;\n',
      headSource: '// fix bug in discount with admin auth check\nexport const discount = (price, adminAuthToken) => (adminAuthToken ? price - 1 : price - 1);\n',
      testLog: KEYWORD_LOG,
    })
    expect(regressionEvidence(root, change)).toBeUndefined()
    createPhaseJson(change, 'discount-fix')
    const result = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true })
    expect(result.blocking_issues.some(i => i.rule_id === 'TW205')).toBe(true)
    expect(result.original_seal_verdict).toBe('REQUEST_REVIEWERS')
    assertBlockedEverywhere(change, result, 'REQUEST_REVIEWERS')
  }, 90000)

  it.each([
    ['malformed-missing-blocking-issues', async () => ({ verdict: 'PASS', trust_score: 100 }), /blocking_issues|contract/i, '1000.json'],
    ['malformed-advisory-notes-42', async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none', advisory_notes: 42 }), /advisory_notes|contract/i, '1000.json'],
    ['review-api-throws-with-digit-boundary-999', async () => { throw new Error('review API failed') }, /review API failed/, '999.json'],
  ] as const)('adapter-failure %s blocks stale PASS across finish and CLI pipeline', async (_label, sealReviewFn, errRe, priorFile) => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change, priorFile)
    expect(() => new TransitionGuard(change).canEnter('finish')).not.toThrow()
    expect(spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' }).status).toBe(0)

    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true, sealReviewFn }).then(() => null, (e: Error) => e)
    expect(error).not.toBeNull()
    expect(String(error?.message)).toMatch(errRe)
    assertStalePassBlocked(change, priorPath, priorContent, root)
  }, 90000)

  it('probe-plan-tasks-throw-fails-closed-and-blocks-stale-pass', async () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change)
    writeFileSync(join(change, 'plan.json'), JSON.stringify({
      change_id: 'discount-fix',
      tasks: [{ id: 'T1', title: 'fix', files: ['source.js'], test: 'tests/discount.test.js', status: 'complete' }],
    }))
    const error = await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none', advisory_notes: [] }),
      probeDeps: {
        validateWithProbe: async () => { throw new Error('probe crashed') },
        checkTestPinsBehavior: async () => null as never,
      },
    }).then(() => null, (e: Error) => e)
    expect(error).not.toBeNull()
    assertStalePassBlocked(change, priorPath, priorContent)
  }, 90000)

  it('nested-task-adapter-failure-writes-task-scoped-block-and-blocks-finish-and-cli-pipeline', async () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change)
    const green = executeTests(root, [{ id: 'discount-correct', test: 'tests/discount.test.js' }])
    expect(green.outcome).toBe('green')
    writeFileSync(join(change, 'plan.json'), JSON.stringify({
      change_id: 'discount-fix',
      tasks: [{ id: 'T1', title: 'fix', files: ['source.js'], test: 'tests/discount.test.js', status: 'complete', green }],
    }))
    let called = false
    const error = await runGateCode({
      changeDir: change,
      projectRoot: root,
      taskId: 'T1',
      skipStateCheck: false,
      sealReviewFn: async () => { called = true; throw new Error('nested review failed') },
    }).then(() => null, (e: Error) => e)
    expect(called).toBe(true)
    expect(String(error?.message)).toContain('nested review failed')
    assertStalePassBlocked(change, priorPath, priorContent, root)
  }, 90000)

  it('finish-honors-latest-block-receipt-when-phase-json-write-fails-with-eacces', async () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change, '999.json')
    const phasePath = join(change, 'phase.json')
    chmodSync(phasePath, 0o444)
    try {
      const error = await runGateCode({
        changeDir: change,
        projectRoot: root,
        skipStateCheck: true,
        sealReviewFn: async () => { throw new Error('review API failed') },
      }).then(() => null, (e: Error) => e)
      expect(error).not.toBeNull()
      expect(readPhaseJson(change).gate_code_verdict?.verdict).toBe('PASS')
      assertStalePassBlocked(change, priorPath, priorContent)
    } finally {
      chmodSync(phasePath, 0o644)
    }
  }, 90000)

  it('corrupt-trust-memory-init-failure-blocks-stale-pass', async () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change)
    writeFileSync(join(change, '.harness/trust-memory.json'), '{not valid json')
    const error = await runGateCode({ changeDir: change, projectRoot: root, skipStateCheck: true }).then(() => null, (e: Error) => e)
    expect(error).not.toBeNull()
    assertStalePassBlocked(change, priorPath, priorContent)
  }, 90000)

  it('unloadable-seal-gate-module-blocks-stale-pass-real-node', () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change)
    const iso = mkdtempSync(join(tmpdir(), 'orca-missing-seal-'))
    roots.push(iso)
    writeFileSync(join(iso, 'package.json'), readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'))
    cpSync(fileURLToPath(new URL('../../dist', import.meta.url)), join(iso, 'dist'), { recursive: true })
    mkdirSync(join(iso, 'node_modules'), { recursive: true })
    for (const entry of readdirSync(modules)) {
      if (entry !== 'seal-gate') symlinkSync(join(modules, entry), join(iso, 'node_modules', entry))
    }
    const probe = join(iso, 'probe.mjs')
    writeFileSync(probe, [
      "import { runGateCode } from './dist/harness/gate-code.js';",
      `try { await runGateCode({ changeDir: ${JSON.stringify(change)}, projectRoot: ${JSON.stringify(root)}, skipStateCheck: true }); process.exit(2); }`,
      "catch (e) { console.log(e?.code || e?.message || String(e)); process.exit(0); }",
    ].join('\n'))
    const run = spawnSync(process.execPath, [probe], { cwd: iso, encoding: 'utf8' })
    expect(run.status, run.stdout + run.stderr).toBe(0)
    expect(run.stdout).toMatch(/ERR_MODULE_NOT_FOUND|seal-gate/)
    assertStalePassBlocked(change, priorPath, priorContent)
  }, 90000)

  it('degraded-mode-absent-phase-json-blocks-finish-on-latest-block-and-allows-without-block', async () => {
    const { root, change } = createRepoFixture()
    expect(existsSync(join(change, 'phase.json'))).toBe(false)
    expect(() => new TransitionGuard(change).canEnter('finish', false)).not.toThrow()
    const verdictDir = join(change, '.harness/gate-verdicts')
    mkdirSync(verdictDir, { recursive: true })
    const priorPath = join(verdictDir, '1000.json')
    const priorContent = JSON.stringify({ verdict: 'PASS', trust_score: 100 })
    writeFileSync(priorPath, priorContent)

    const error = await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: false,
      sealReviewFn: async () => { throw new Error('degraded review failed') },
    }).then(() => null, (e: Error) => e)
    expect(error).not.toBeNull()
    expect(readFileSync(priorPath, 'utf8')).toBe(priorContent)
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish', false)).toThrow(/BLOCK/i)
  }, 90000)

  const sequenceMatrix: Array<[
    string,
    Array<{ file: string; verdict: string; task_id?: string }>,
    string | undefined,
    string,
    boolean,
  ]> = [
    ['CHANGE BLOCK -> TASK PASS', [{ file: '1000.json', verdict: 'BLOCK' }, { file: '2000.json', verdict: 'PASS', task_id: 'T1' }], 'BLOCK', 'HOLD', true],
    ['CHANGE BLOCK -> TASK REVISE', [{ file: '1000.json', verdict: 'BLOCK' }, { file: '2000.json', verdict: 'REVISE', task_id: 'T2' }], 'BLOCK', 'HOLD', true],
    ['CHANGE PASS -> TASK BLOCK', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'BLOCK', task_id: 'T3' }], 'BLOCK', 'HOLD', true],
    ['CHANGE PASS -> TASK REQUEST_REVIEWERS', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'REQUEST_REVIEWERS', task_id: 'T4' }], 'REQUEST_REVIEWERS', 'REQUEST_REVIEWERS', true],
    ['CHANGE PASS -> TASK PASS_WITH_WARNINGS', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'PASS_WITH_WARNINGS', task_id: 'T5' }], 'PASS_WITH_WARNINGS', 'SHIP', false],
    ['CHANGE PASS -> TASK PASS', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'PASS', task_id: 'T6' }], 'PASS', 'SHIP', false],
    ['CHANGE REVISE -> TASK BLOCK', [{ file: '1000.json', verdict: 'REVISE' }, { file: '2000.json', verdict: 'BLOCK', task_id: 'T7' }], 'BLOCK', 'HOLD', true],
    ['CHANGE BLOCK -> later CHANGE PASS', [{ file: '1000.json', verdict: 'BLOCK' }, { file: '2000.json', verdict: 'PASS' }], 'PASS', 'SHIP', false],
    ['TASK-ONLY PASS', [{ file: '1000.json', verdict: 'PASS', task_id: 'T8' }], undefined, 'HOLD', false],
    ['TASK-ONLY PASS_WITH_WARNINGS', [{ file: '1000.json', verdict: 'PASS_WITH_WARNINGS', task_id: 'T9' }], undefined, 'HOLD', false],
    // #40: a failing task receipt counts the same with or without a change-level receipt before it.
    ['TASK-ONLY REVISE', [{ file: '1000.json', verdict: 'REVISE', task_id: 'T10' }], 'REVISE', 'HOLD', false],
    ['CHANGE PASS -> TASK REVISE', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'REVISE', task_id: 'T17' }], 'REVISE', 'HOLD', false],
    ['TASK-ONLY REQUEST_REVIEWERS', [{ file: '1000.json', verdict: 'REQUEST_REVIEWERS', task_id: 'T11' }], 'REQUEST_REVIEWERS', 'REQUEST_REVIEWERS', true],
    ['TASK-ONLY ESCALATE -> TASK BLOCK', [{ file: '1000.json', verdict: 'REQUEST_REVIEWERS', task_id: 'T12' }, { file: '2000.json', verdict: 'BLOCK', task_id: 'T13' }], 'BLOCK', 'HOLD', true],
    ['TASK-ONLY BLOCK', [{ file: '1000.json', verdict: 'BLOCK', task_id: 'T14' }], 'BLOCK', 'HOLD', true],
    ['CHANGE PASS -> TASK UNKNOWN (BOGUS)', [{ file: '1000.json', verdict: 'PASS' }, { file: '2000.json', verdict: 'BOGUS', task_id: 'T15' }], 'BLOCK', 'HOLD', true],
    ['TASK-ONLY UNKNOWN (BOGUS)', [{ file: '1000.json', verdict: 'BOGUS', task_id: 'T16' }], 'BLOCK', 'HOLD', true],
    ['CHANGE UNKNOWN (BOGUS)', [{ file: '1000.json', verdict: 'BOGUS' }], 'BLOCK', 'HOLD', true],
  ]

  it.each(sequenceMatrix)('verdict-order: %s', (_label, records, expectedLatest, expectedDecision, finishThrows) => {
    const { change } = createRepoFixture()
    const { diffHash, verdictDir } = seedBoundPass(change, '0000.json')
    rmSync(join(verdictDir, '0000.json'))
    for (const r of records) {
      writeFileSync(join(verdictDir, r.file), JSON.stringify({
        verdict: r.verdict,
        trust_score: r.verdict === 'BLOCK' ? 0 : 90,
        bound_diff_sha256: diffHash,
        ...(r.task_id ? { task_id: r.task_id } : {}),
      }))
    }
    const latest = readLatestVerdicts(change)
    expect(latest.code?.verdict).toBe(expectedLatest)
    const decision = runPipelineGate([{
      change: 'discount-fix',
      verdict: latest.code?.verdict as never,
      trust_score: latest.code?.trust_score,
      plan: { verdict: 'PASS', required: true },
    }]).decision
    expect(decision).toBe(expectedDecision)
    if (finishThrows) expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK|REQUEST_REVIEWERS/i)
    else expect(() => new TransitionGuard(change).canEnter('finish')).not.toThrow()
  })

  it('publication-failure-unwritable-verdict-dir-blocks-finish-and-cli-pipeline', async () => {
    const { root, change } = createRepoFixture()
    const { verdictDir, priorPath, priorContent } = seedBoundPass(change)
    chmodSync(verdictDir, 0o555)
    try {
      const error = await runGateCode({
        changeDir: change,
        projectRoot: root,
        skipStateCheck: true,
        sealReviewFn: async () => ({ verdict: 'BLOCK', trust_score: 0, blocking_issues: [{ type: 'TEST_GAP', severity: 'HIGH', evidence: 'blocked' }], next_action: 'fix' }),
      }).then(() => null, (e: Error) => e)
      expect(error).not.toBeNull()
      assertStalePassBlocked(change, priorPath, priorContent, root)
    } finally {
      chmodSync(verdictDir, 0o755)
    }
  }, 90000)

  it('publication-failure-readonly-phase-on-pass-does-not-expose-pass', async () => {
    const { root, change } = createRepoFixture()
    const { priorPath, priorContent } = seedBoundPass(change)
    const phasePath = join(change, 'phase.json')
    chmodSync(phasePath, 0o444)
    try {
      const error = await runGateCode({
        changeDir: change,
        projectRoot: root,
        skipStateCheck: true,
        sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
      }).then(() => null, (e: Error) => e)
      expect(error).not.toBeNull()
      assertStalePassBlocked(change, priorPath, priorContent, root)
    } finally {
      chmodSync(phasePath, 0o644)
    }
  }, 90000)

  it('lightweight-publication-failure-readonly-trust-memory-blocks-finish-and-cli-pipeline', async () => {
    const { root, change } = createRepoFixture({ testLog: KEYWORD_LOG })
    const { diffHash, verdictDir, priorPath, priorContent } = seedBoundPass(change)
    writeFileSync(join(change, 'intent.md'), [
      '# Intent: discount-fix',
      '## Success Criteria',
      '- [discount-correct] discount returns 9 for 10',
      '## Intent Approval',
      'Status: APPROVED',
      'Approved by: reviewer',
      'Date: 2026-12-08',
      'Spec source: intent.md',
      '',
    ].join('\n'))
    const tmPath = join(change, '.harness/trust-memory.json')
    writeFileSync(tmPath, '{}')
    chmodSync(tmPath, 0o444)
    try {
      const error = await runGateCode({
        changeDir: change,
        projectRoot: root,
        sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
      }).then(() => null, (e: Error) => e)
      expect(error).not.toBeNull()
      expect(readFileSync(priorPath, 'utf8')).toBe(priorContent)
      expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
      expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
      const cliAfter = spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' })
      expect(cliAfter.status, cliAfter.stdout + cliAfter.stderr).not.toBe(0)
      expect(diffHash).toBeTruthy()
      expect(existsSync(verdictDir)).toBe(true)
    } finally {
      chmodSync(tmPath, 0o644)
    }
  }, 90000)

  it('corrupt-json-receipt-normalizes-to-block-while-missing-history-stays-empty', () => {
    const { change } = createRepoFixture()
    expect(readLatestVerdicts(change)).toEqual({})
    const { verdictDir } = seedBoundPass(change)
    writeFileSync(join(verdictDir, '2000.json'), '{corrupt json')
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
    expect(runPipelineGate([{ change: 'discount-fix', verdict: readLatestVerdicts(change).code!.verdict, plan: { verdict: 'PASS', required: true } }]).decision).toBe('HOLD')
  })

  it('overlapping-rechecks-keep-pending-until-every-run-completes', async () => {
    const { root, change } = createRepoFixture()
    seedBoundPass(change)
    let releaseA!: () => void
    let aStarted!: () => void
    const aWaiting = new Promise<void>(resolve => { aStarted = resolve })
    const aGate = new Promise<void>(resolve => { releaseA = resolve })
    const runA = runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      sealReviewFn: async () => {
        aStarted()
        await aGate
        return { verdict: 'BLOCK', trust_score: 0, blocking_issues: [{ type: 'TEST_GAP', severity: 'HIGH', evidence: 'blocked' }], next_action: 'fix' }
      },
    })
    await aWaiting
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    // Recheck B for the same change finishes with PASS while A is still waiting on its review.
    await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
    })
    const during = readLatestVerdicts(change)
    expect(during.code?.verdict, 'A is still pending, so B must not expose PASS').toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
    expect(runPipelineGate([{ change: 'discount-fix', verdict: during.code!.verdict, plan: { verdict: 'PASS', required: true } }]).decision).toBe('HOLD')
    const cliDuring = spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' })
    expect(cliDuring.status, cliDuring.stdout + cliDuring.stderr).not.toBe(0)
    releaseA()
    await runA.catch(() => undefined)
    // After every overlapping run is done, no pending marker remains and A's BLOCK is the latest verdict.
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(existsSync(recheckPendingPath(change)) ? readdirSync(recheckPendingPath(change)).length : 0).toBe(0)
  }, 90000)

  it('crashed-recheck-marker-stays-blocking-until-a-later-successful-run-clears-it', async () => {
    const { root, change } = createRepoFixture()
    seedBoundPass(change)
    const dir = recheckPendingPath(change)
    mkdirSync(dir, { recursive: true })
    // A marker whose process no longer exists (crashed run) must keep failing closed.
    writeFileSync(join(dir, 'dead-1.json'), JSON.stringify({ pid: 2147483646, started_at: '2026-12-08T00:00:00.000Z' }))
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
    // A later successful publication supersedes it and removes only dead-process markers.
    await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
    })
    expect(existsSync(dir) ? readdirSync(dir).length : 0).toBe(0)
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  }, 90000)

  it('task-scoped-pass-does-not-clear-a-dead-change-level-marker', async () => {
    const { root, change } = createRepoFixture()
    seedBoundPass(change)
    const green = executeTests(root, [{ id: 'discount-correct', test: 'tests/discount.test.js' }])
    expect(green.outcome).toBe('green')
    writeFileSync(join(change, 'plan.json'), JSON.stringify({
      change_id: 'discount-fix',
      tasks: [{ id: 'T1', title: 'fix', files: ['source.js'], test: 'tests/discount.test.js', status: 'complete', green }],
    }))
    const dir = recheckPendingPath(change)
    mkdirSync(dir, { recursive: true })
    // A crashed change-level recheck: no task_id, process no longer exists.
    writeFileSync(join(dir, 'dead-change.json'), JSON.stringify({ pid: 2147483646, started_at: '2026-12-08T00:00:00.000Z' }))
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')

    await runGateCode({
      changeDir: change,
      projectRoot: root,
      taskId: 'T1',
      skipStateCheck: false,
      sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
    })

    // The task publication did not revalidate the change-level result, so the dead marker stays and blocks.
    expect(readdirSync(dir)).toEqual(['dead-change.json'])
    expect(readLatestVerdicts(change).code?.verdict).toBe('BLOCK')
    expect(() => new TransitionGuard(change).canEnter('finish')).toThrow(/BLOCK/i)
    expect(spawnSync(process.execPath, [cli, 'gate-pipeline'], { cwd: root, encoding: 'utf8' }).status).not.toBe(0)

    // A successful change-level publication supersedes it.
    await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      sealReviewFn: async () => ({ verdict: 'PASS', trust_score: 100, blocking_issues: [], next_action: 'none' }),
    })
    expect(existsSync(dir) ? readdirSync(dir).length : 0).toBe(0)
    expect(readLatestVerdicts(change).code?.verdict).toBe('PASS')
  }, 90000)
})
