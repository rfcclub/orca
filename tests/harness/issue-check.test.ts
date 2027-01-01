import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cmdCheck } from '../../src/cli/commands/check.js'
import { isFilteredTestCommand, runIssueCheck, stripBenignCargoZeroSummaries } from '../../src/harness/issue-check.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setupRepo(withChange = true): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-issue-chk-')))
  dirs.push(root)
  writeFileSync(join(root, 'rate.ts'), 'export function allow(n: number) { return n <= 5 }\n')
  writeFileSync(join(root, 'rate.test.ts'), 'expect(allow(5)).toBe(true)\n')
  execSync('git init -q && git config user.email 123456+fixture@users.noreply.github.com && git config user.name t && git add . && git commit -qm base', { cwd: root })
  if (withChange) {
    writeFileSync(join(root, 'rate.ts'), 'export function allow(n: number) { return n >= 0 && n <= 5 }\n')
  }
  return root
}

const VALID_ISSUE_MD = `## Summary
Reject negative inputs cleanly.

## Acceptance Criteria
- AC-1: WHEN n is negative THEN allow returns false
- AC-2: WHEN n is within budget THEN allow returns true
`

describe('orca check (zero-folder issue-pr common workflow)', () => {
  it('returns SHIP receipt bound to HEAD SHA and diff SHA without any orca/changes folder', async () => {
    const root = setupRepo(true)
    const receiptPath = join(root, '.tmp-receipt.json')
    const receipt = await runIssueCheck({
      projectRoot: root,
      issue: 'rfcclub/orca#100',
      readIssueBody: () => VALID_ISSUE_MD,
      testCmd: 'echo "2 pass, 0 fail"',
      buildCmd: 'echo "tsc 0 errors"',
      formal: 'off',
      receiptPath,
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ negative case ok\n2 pass, 0 fail', duration_ms: 5 }),
    })

    expect(existsSync(join(root, 'orca'))).toBe(false)
    expect(receipt.workflow).toBe('issue-pr')
    expect(receipt.decision).toBe('SHIP')
    expect(receipt.spec_source?.source).toBe('github:rfcclub/orca#100')
    expect(receipt.spec_source?.criteria_ids).toEqual(['AC-1', 'AC-2'])
    expect(receipt.reviewed_files).toEqual(['rate.ts'])
    expect(existsSync(receiptPath)).toBe(true)
    expect(JSON.parse(readFileSync(receiptPath, 'utf8')).diff_sha256).toBe(receipt.diff_sha256)
  })

  it('holds on zero-test runs, filtered test runs, added .only(), and missing test proof', async () => {
    const root = setupRepo(true)

    const zeroTests = await runIssueCheck({
      projectRoot: root,
      testCmd: 'bun test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: 'Ran 0 tests\n0 pass\n0 fail', duration_ms: 1 }),
    })
    expect(zeroTests.decision).toBe('HOLD')
    expect(zeroTests.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)

    const filtered = await runIssueCheck({
      projectRoot: root,
      testCmd: 'vitest run -t "allow"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 pass, 0 fail', duration_ms: 1 }),
    })
    expect(filtered.decision).toBe('HOLD')
    expect(filtered.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)

    const noTests = await runIssueCheck({ projectRoot: root, formal: 'off' })
    expect(noTests.decision).toBe('HOLD')
    expect(noTests.blocking_issues.some(b => b.rule_id === 'ISSUE-NO-TESTS')).toBe(true)

    writeFileSync(join(root, 'rate.test.ts'), 'it.only("neg", () => expect(allow(-1)).toBe(false))\n')
    const onlyReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'bun test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ negative test ok\n1 pass, 0 fail', duration_ms: 1 }),
    })
    expect(onlyReceipt.decision).toBe('HOLD')
    expect(onlyReceipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
  })

  it('cmdCheck CLI parses flags and returns exit code 0 on SHIP / 1 on HOLD', async () => {
    const root = setupRepo(true)
    const specFile = join(root, 'issue.md')
    writeFileSync(specFile, VALID_ISSUE_MD)
    execSync('git add issue.md', { cwd: root })

    const logs: string[] = []
    const origLog = console.log
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    try {
      const failCode = await cmdCheck(['--spec', 'issue.md', '--formal', 'off', '--json'], { root })
      expect(failCode).toBe(1)
      expect(JSON.parse(logs[0]!).decision).toBe('HOLD')

      logs.length = 0
      const passCode = await cmdCheck([
        '--spec', 'issue.md',
        '--test-cmd', 'printf "✓ negative reject test ok\\n2 pass, 0 fail\\n"',
        '--formal', 'off',
        '--json',
      ], { root })
      expect(passCode).toBe(0)
      expect(JSON.parse(logs[0]!).decision).toBe('SHIP')
    } finally {
      console.log = origLog
    }
  })

  it('holds with ISSUE-UNTRACKED-FILES when non-ignored untracked files exist (#104)', async () => {
    const root = setupRepo(false)
    execSync('git checkout -qb feat/untracked-repro', { cwd: root })
    writeFileSync(join(root, 'rate.ts'), 'export function allow(n: number) { return n >= 0 && n <= 5 }\n')
    execSync('git add rate.ts && git commit -qm change', { cwd: root })
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/new.ts'), 'export const extra = 1\n')

    const receipt = await runIssueCheck({
      projectRoot: root,
      base: 'HEAD~1',
      testCmd: 'echo "1 passed"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n1 passed', duration_ms: 1 }),
    })

    expect(receipt.decision).toBe('HOLD')
    const issue = receipt.blocking_issues.find(b => b.rule_id === 'ISSUE-UNTRACKED-FILES')
    expect(issue).toBeDefined()
    expect(issue!.type).toBe('MISSING_EVIDENCE')
    expect(issue!.severity).toBe('HIGH')
    expect(issue!.evidence).toContain('src/new.ts')
  })

  it('ignores gitignored files and still returns SHIP (#104)', async () => {
    const root = setupRepo(true)
    writeFileSync(join(root, '.gitignore'), 'ignored.log\n')
    execSync('git add .gitignore && git commit -qm gitignore', { cwd: root })
    writeFileSync(join(root, 'ignored.log'), 'temporary build output\n')

    const receipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'echo "2 pass, 0 fail"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n2 pass, 0 fail', duration_ms: 1 }),
    })

    expect(receipt.blocking_issues.some(b => b.rule_id === 'ISSUE-UNTRACKED-FILES')).toBe(false)
    expect(receipt.decision).toBe('SHIP')
  })

  it('returns HOLD (never throws No changes found or degrades to REQUEST_REVIEWERS) for untracked-only repos (#104)', async () => {
    const root = setupRepo(false)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/only-untracked.ts'), 'export const u = 1\n')

    const receipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'echo "1 pass, 0 fail"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n1 pass, 0 fail', duration_ms: 1 }),
      sealReviewFn: async () => ({
        verdict: 'REQUEST_REVIEWERS',
        trust_score: 80,
        blocking_issues: [],
        next_action: 'request reviewers',
      }),
    })

    expect(receipt.decision).toBe('HOLD')
    const issue = receipt.blocking_issues.find(b => b.rule_id === 'ISSUE-UNTRACKED-FILES')
    expect(issue).toBeDefined()
    expect(issue!.evidence).toContain('src/only-untracked.ts')
  })

  it('holds on untracked symlink and FIFO without reading target contents or hanging (#104)', async () => {
    const root = setupRepo(true)
    const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-outside-')))
    dirs.push(outsideDir)
    const outsideFile = join(outsideDir, 'secret.txt')
    writeFileSync(outsideFile, 'do-not-read\n')
    symlinkSync(outsideFile, join(root, 'link-out.txt'))
    if (process.platform !== 'win32') {
      execSync('mkfifo pipe.fifo', { cwd: root })
    }

    const receipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'echo "1 pass, 0 fail"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n1 pass, 0 fail', duration_ms: 1 }),
    })

    expect(receipt.decision).toBe('HOLD')
    const issue = receipt.blocking_issues.find(b => b.rule_id === 'ISSUE-UNTRACKED-FILES')
    expect(issue).toBeDefined()
    expect(issue!.evidence).toContain('link-out.txt')
    // git ls-files --others skips FIFOs, so verifying this test returns promptly confirms we do not open or hang on them.
  })

  it('returns HOLD via real Seal and CLI JSON output for untracked-only repos (#104)', async () => {
    const root = setupRepo(false)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/only-untracked.ts'), 'export const u = 1\n')

    const logs: string[] = []
    const origLog = console.log
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    try {
      const code = await cmdCheck([
        '--test-cmd', 'printf "✓ baseline test ok\\n1 pass, 0 fail\\n"',
        '--formal', 'off',
        '--json',
      ], { root })
      expect(code).toBe(1)
      const receipt = JSON.parse(logs[0]!)
      expect(receipt.decision).toBe('HOLD')
      expect(receipt.seal_verdict).toBe('BLOCK')
      const issue = receipt.blocking_issues.find((b: { rule_id?: string }) => b.rule_id === 'ISSUE-UNTRACKED-FILES')
      expect(issue).toBeDefined()
      expect(issue.evidence).toContain('src/only-untracked.ts')
    } finally {
      console.log = origLog
    }
  })

  it('throws diff_too_large when grouped untracked file listing exceeds diffMaxBytes (ENOBUFS) (#104)', async () => {
    const root = setupRepo(false)
    const dir = join(root, 'many-untracked')
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 65; i++) {
      writeFileSync(join(dir, `untracked-file-number-${String(i).padStart(3, '0')}.txt`), 'x\n')
    }

    await expect(runIssueCheck({
      projectRoot: root,
      diffMaxBytes: 512,
      testCmd: 'echo "1 pass, 0 fail"',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n1 pass, 0 fail', duration_ms: 1 }),
    })).rejects.toMatchObject({
      code: 'diff_collection_failed',
      reason: 'diff_too_large',
    })
  })

  it('throws drift error when an untracked path is added during runIssueCheck (#104)', async () => {
    const root = setupRepo(true)
    const untrackedPath = join(root, 'scratch.ts')

    await expect(runIssueCheck({
      projectRoot: root,
      testCmd: 'echo "1 pass, 0 fail"',
      formal: 'off',
      execCommand: (command) => {
        writeFileSync(untrackedPath, 'export const v = 2\n')
        return { command, exit_code: 0, passed: true, output: '✓ ok\n1 pass, 0 fail', duration_ms: 1 }
      },
    })).rejects.toThrow(/changed while orca check was running/i)
  })

  it('holds all four #103 no-evidence cases and ships the real-test positive control on vendored seal-gate 0.6.1 (#103)', async () => {
    const makeBaseWithTest = (): string => {
      const root = setupRepo(false)
      writeFileSync(join(root, 'math.ts'), 'export const add = (a: number, b: number) => a + b\n')
      writeFileSync(join(root, 'math.test.ts'), [
        "import { expect, test } from 'vitest'",
        "import { add } from './math'",
        "test('adds', () => { expect(add(1, 2)).toBe(3) })",
        '',
      ].join('\n'))
      execSync('git add math.ts math.test.ts && git commit -qm "add math and test"', { cwd: root })
      execSync('git checkout -qb feat/check-103', { cwd: root })
      return root
    }

    // 1. No test output at all (--test-cmd 'echo hello') -> HOLD (TW201)
    {
      const root = makeBaseWithTest()
      writeFileSync(join(root, 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0\n')
      execSync('git add math.ts && git commit -qm "edit source"', { cwd: root })
      const receipt = await runIssueCheck({
        projectRoot: root,
        base: 'HEAD~1',
        formal: 'off',
        testCmd: 'echo hello',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: 'hello', duration_ms: 1 }),
      })
      expect(receipt.decision).toBe('HOLD')
      expect(receipt.blocking_issues.some(b => b.rule_id === 'TW201')).toBe(true)
    }

    // 2. Plain text --test-log ('hello world') -> HOLD (TW201)
    {
      const root = makeBaseWithTest()
      writeFileSync(join(root, 'math.ts'), 'export const add = (a: number, b: number) => a + b + 0\n')
      execSync('git add math.ts && git commit -qm "edit source"', { cwd: root })
      const logDir = mkdtempSync(join(tmpdir(), 'orca-103-log-'))
      dirs.push(logDir)
      const logPath = join(logDir, 'plain.log')
      writeFileSync(logPath, 'hello world\n')
      const receipt = await runIssueCheck({
        projectRoot: root,
        base: 'HEAD~1',
        formal: 'off',
        testLogPath: logPath,
      })
      expect(receipt.decision).toBe('HOLD')
      expect(receipt.blocking_issues.some(b => b.rule_id === 'TW201')).toBe(true)
    }

    // 3. Every test replaced by test.skip -> HOLD (TW206 and TW207)
    {
      const root = makeBaseWithTest()
      writeFileSync(join(root, 'math.test.ts'), [
        "import { test } from 'vitest'",
        "test.skip('adds', () => {})",
        '',
      ].join('\n'))
      execSync('git add math.test.ts && git commit -qm "skip test"', { cwd: root })
      const receipt = await runIssueCheck({
        projectRoot: root,
        base: 'HEAD~1',
        formal: 'off',
        testCmd: 'echo "1 passed"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 passed', duration_ms: 1 }),
      })
      expect(receipt.decision).toBe('HOLD')
      expect(receipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
      expect(receipt.blocking_issues.some(b => b.rule_id === 'TW207')).toBe(true)
    }

    // 4. Test file deleted -> HOLD (TW207)
    {
      const root = makeBaseWithTest()
      execSync('git rm -q math.test.ts && git commit -qm "delete test"', { cwd: root })
      const receipt = await runIssueCheck({
        projectRoot: root,
        base: 'HEAD~1',
        formal: 'off',
        testCmd: 'echo "1 passed"',
        execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '1 passed', duration_ms: 1 }),
      })
      expect(receipt.decision).toBe('HOLD')
      expect(receipt.blocking_issues.some(b => b.rule_id === 'TW207')).toBe(true)
    }

    // 5. Positive control: source + real node --test execution (no stubbed execCommand) -> SHIP
    {
      const root = setupRepo(false)
      writeFileSync(join(root, 'math.mjs'), 'export const add = (a, b) => a + b\n')
      writeFileSync(join(root, 'math.test.mjs'), [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { add } from './math.mjs'",
        "test('adds', () => { assert.equal(add(1, 2), 3) })",
        '',
      ].join('\n'))
      execSync('git add math.mjs math.test.mjs && git commit -qm "add math and node test"', { cwd: root })
      execSync('git checkout -qb feat/check-103-real', { cwd: root })
      writeFileSync(join(root, 'math.mjs'), 'export const add = (a, b) => a + b\nexport const sub = (a, b) => a - b\n')
      writeFileSync(join(root, 'math.test.mjs'), [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "import { add, sub } from './math.mjs'",
        "test('adds', () => { assert.equal(add(1, 2), 3) })",
        "test('subtracts', () => { assert.equal(sub(5, 2), 3) })",
        '',
      ].join('\n'))
      execSync('git add math.mjs math.test.mjs && git commit -qm "add sub and real test"', { cwd: root })
      const receipt = await runIssueCheck({
        projectRoot: root,
        base: 'HEAD~1',
        formal: 'off',
        testCmd: 'node --test math.test.mjs',
      })
      expect(receipt.decision).toBe('SHIP')
      expect(receipt.test_run?.passed).toBe(true)
    }
  })

  it('allows a zero-test Cargo target alongside a passing target, while rejecting all-zero, filtered-out, and FAILED runs (#105)', async () => {
    const root = setupRepo(true)
    const passingWithEmpty = [
      'running 12 tests',
      'test result: ok. 12 passed; 0 failed',
      '',
      'running 0 tests',
      'test result: ok. 0 passed; 0 failed',
    ].join('\n')

    expect(stripBenignCargoZeroSummaries(passingWithEmpty)).not.toContain('0 passed')
    const okReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'cargo test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: passingWithEmpty, duration_ms: 1 }),
    })
    expect(okReceipt.decision).toBe('SHIP')

    // All-zero Cargo output must still hold with TW206.
    const onlyZero = 'running 0 tests\ntest result: ok. 0 passed; 0 failed\n'
    expect(stripBenignCargoZeroSummaries(onlyZero)).toBe(onlyZero)
    const zeroReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'cargo test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: onlyZero, duration_ms: 1 }),
    })
    expect(zeroReceipt.decision).toBe('HOLD')
    expect(zeroReceipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)

    // Passing target + entirely filtered-out target must still hold with TW206.
    const filteredZero = [
      'running 12 tests',
      'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s',
      '',
      'running 0 tests',
      'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.00s',
    ].join('\n')
    expect(stripBenignCargoZeroSummaries(filteredZero)).toBe(filteredZero)
    const filteredReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'cargo test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: filteredZero, duration_ms: 1 }),
    })
    expect(filteredReceipt.decision).toBe('HOLD')
    expect(filteredReceipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)

    // Contradictory explicit Cargo FAILED (0 failed count) on exit 0 must still fail closed.
    const contradictoryFailed = [
      'running 12 tests',
      'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s',
      '',
      'running 1 test',
      'test result: FAILED. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
      '',
      'running 0 tests',
      'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
    ].join('\n')
    expect(stripBenignCargoZeroSummaries(contradictoryFailed)).toBe(contradictoryFailed)
    const failedReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'cargo test',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: contradictoryFailed, duration_ms: 1 }),
    })
    expect(failedReceipt.decision).toBe('HOLD')
    expect(failedReceipt.blocking_issues.some(b => b.rule_id === 'ISSUE-TEST-FAIL')).toBe(true)
  })

  it('allows pnpm workspace --filter before subcommand while refusing test-name filters (#105)', async () => {
    for (const allowed of [
      'pnpm --filter web test',
      'pnpm --filter-prod web test',
      'pnpm --filter-prod=@scope/web run test',
      'pnpm -r --filter-prod web test',
      'pnpm --filter=@scope/web run test',
      'pnpm --filter web --filter api test',
      'pnpm -r --filter web test',
      'pnpm --dir packages --filter web test',
      'NODE_ENV=test pnpm --filter ./packages/web exec vitest run',
    ]) {
      expect(isFilteredTestCommand(allowed)).toBe(false)
    }

    for (const refused of [
      'pnpm test --filter quota',
      'pnpm test --filter-prod quota',
      'pnpm --filter-prod web verify --filter-prod quota',
      'pnpm --filter-prod web test -- --filter-prod=quota',
      'pnpm --filter-prod -t test',
      'pnpm --filter-prod',
      'pnpm test -- --filter=quota',
      'pnpm --filter web verify --filter quota',
      'pnpm --filter web run verify --filter quota',
      'pnpm --filter web verify -- --filter=quota',
      'pnpm --unknown-flag --filter web test',
      'pnpm --filter web test -- -t quota',
      'pnpm --filter web test -- --filter quota',
      'pnpm --filter web exec vitest run --grep foo',
      'pnpm --filter web test && pnpm test --filter sub',
      'vitest --filter quota',
      'pnpm --filter -t test',
      'pnpm --filter',
      'npm test -- -t "quota"',
      'jest -t=quota',
    ]) {
      expect(isFilteredTestCommand(refused)).toBe(true)
    }

    const root = setupRepo(true)
    writeFileSync(join(root, '.gitignore'), 'node_modules/\npnpm-lock.yaml\n')
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    mkdirSync(join(root, 'packages', 'web'), { recursive: true })
    writeFileSync(
      join(root, 'packages', 'web', 'verify.mjs'),
      "console.log('ARGV:' + JSON.stringify(process.argv.slice(2)));\nconsole.log('✓ ok\\n2 pass, 0 fail');\n",
    )
    writeFileSync(
      join(root, 'packages', 'web', 'package.json'),
      JSON.stringify({
        name: 'web',
        scripts: {
          test: 'node -e "console.log(\'✓ ok\\n2 pass, 0 fail\')"',
          verify: 'node verify.mjs',
        },
      }, null, 2) + '\n',
    )
    execSync('git add .gitignore pnpm-workspace.yaml packages/web/verify.mjs packages/web/package.json && git commit -qm "add workspace"', { cwd: root })

    const okReceipt = await runIssueCheck({
      projectRoot: root,
      base: 'HEAD~1',
      testCmd: 'pnpm --filter web test',
      formal: 'off',
    })
    expect(okReceipt.decision).toBe('SHIP')

    const implicitFilteredReceipt = await runIssueCheck({
      projectRoot: root,
      base: 'HEAD~1',
      testCmd: 'pnpm --filter web verify --filter quota',
      formal: 'off',
    })
    expect(implicitFilteredReceipt.decision).toBe('HOLD')
    expect(implicitFilteredReceipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
    // Confirm pnpm actually forwarded --filter quota to the implicit `verify` script.
    expect(implicitFilteredReceipt.test_run?.output).toContain('ARGV:["--filter","quota"]')

    const badReceipt = await runIssueCheck({
      projectRoot: root,
      testCmd: 'pnpm --filter web test -- -t quota',
      formal: 'off',
      execCommand: (command) => ({ command, exit_code: 0, passed: true, output: '✓ ok\n1 pass, 0 fail', duration_ms: 1 }),
    })
    expect(badReceipt.decision).toBe('HOLD')
    expect(badReceipt.blocking_issues.some(b => b.rule_id === 'TW206')).toBe(true)
  })
})
