import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runFormalGate } from '../../src/harness/formal-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const GDP_BIN_DIR = join(REPO_ROOT, 'tools', 'gdp', 'node_modules', '.bin')
const GDP_BIN = join(GDP_BIN_DIR, 'gdp-wired')
const GDP_CHECK_BIN = join(GDP_BIN_DIR, 'gdp-wired-check')
const FIXTURES_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'gdp')

const hasPinnedBins = existsSync(GDP_BIN) && existsSync(GDP_CHECK_BIN)
const requireGdp = process.env.ORCA_REQUIRE_GDP === '1'
const describePinned = !hasPinnedBins && !requireGdp ? describe.skip : describe

const cleanupDirs: string[] = []

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
  }
})

function requirePinnedGdpBins(): { bin: string; checkBin: string } {
  const missing = [GDP_BIN, GDP_CHECK_BIN].filter((binPath) => !existsSync(binPath))
  if (missing.length > 0) {
    throw new Error(
      `Missing pinned gdp-wired executable(s): ${missing.join(', ')}. Run: npm ci --prefix tools/gdp --ignore-scripts`,
    )
  }
  return { bin: GDP_BIN, checkBin: GDP_CHECK_BIN }
}

function stageFixtureOutsideTestsDir(filename: string): string {
  // Formal gate filters the relative paths in `files`, so stage the fixture at the root of a temp dir.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-gdp-pinned-')))
  cleanupDirs.push(dir)
  copyFileSync(join(FIXTURES_DIR, filename), join(dir, filename))
  return dir
}

describePinned('formal-gate with pinned tools/gdp (gdp-wired@0.77.0 + typescript@5.9.3)', () => {
  it('proves the valid charge fixture through the real prover and checker', async () => {
    const gdpWired = requirePinnedGdpBins()
    const dir = stageFixtureOutsideTestsDir('valid-charge.ts')
    const result = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['valid-charge.ts'],
      gdpWired,
    })

    expect(result.status).toBe('PROVEN_CHECKED')
    expect(result.proven).toBe(1)
    expect(result.refuted).toBe(0)
    expect(result.blocking_issues).toEqual([])
    expect(result.verdict_floor).toBeUndefined()
  }, 60_000)

  it('rejects the broken charge fixture and reports the breaking run', async () => {
    const gdpWired = requirePinnedGdpBins()
    const dir = stageFixtureOutsideTestsDir('broken-charge.ts')
    const result = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['broken-charge.ts'],
      gdpWired,
    })

    // gdp-wired (0.73 to 0.77) omits `replayed` for standalone broken runs, so seal-gate
    // records UNKNOWN ("a run breaks the rule...") and fails the gate with FM-004 / BLOCK.
    expect(result.status).toBe('FAILED')
    expect(result.proven).toBe(0)
    expect(result.refuted).toBe(0)
    expect(result.unverified).toBe(1)
    expect(result.verdict_floor).toBe('BLOCK')
    expect(result.blocking_issues).toHaveLength(1)
    expect(result.blocking_issues[0]?.rule_id).toBe('FM-004')
    expect(result.blocking_issues[0]?.evidence).toContain('a run breaks the rule')
  }, 60_000)

  // #146: gdp-wired 0.77 reads a C++ class's stated law and proves or breaks it (scripts/test-gdp-wired.sh shows both),
  // but it writes no certificate for a C++ proof, so Seal's checker cannot attest it. The gate must then say the law is
  // unknown and fail, never report it proven.
  it('reports a proven C++ law as unknown, not proven, because gdp-wired writes no certificate for it', async () => {
    const gdpWired = requirePinnedGdpBins()
    const dir = stageFixtureOutsideTestsDir('valid-budget.cpp')
    const result = await runFormalGate({ mode: 'required', projectRoot: dir, files: ['valid-budget.cpp'], gdpWired, timeoutMs: 120_000 })

    expect(result.status).toBe('FAILED')
    expect(result.proven).toBe(0)
    expect(result.unverified).toBe(1)
    expect(result.blocking_issues).toHaveLength(1)
    expect(result.blocking_issues[0]?.rule_id).toBe('FM-004')
    expect(result.blocking_issues[0]?.evidence).toContain('reports it proven but wrote no certificate to check')
  }, 180_000)

  it('fails the broken C++ fixture and reports the breaking run', async () => {
    const gdpWired = requirePinnedGdpBins()
    const dir = stageFixtureOutsideTestsDir('broken-budget.cpp')
    const result = await runFormalGate({ mode: 'required', projectRoot: dir, files: ['broken-budget.cpp'], gdpWired, timeoutMs: 120_000 })

    expect(result.status).toBe('FAILED')
    expect(result.proven).toBe(0)
    expect(result.verdict_floor).toBe('BLOCK')
    expect(result.blocking_issues).toHaveLength(1)
    expect(result.blocking_issues[0]?.rule_id).toBe('FM-004')
    expect(result.blocking_issues[0]?.evidence).toContain('a run breaks the rule')
  }, 180_000)
})
