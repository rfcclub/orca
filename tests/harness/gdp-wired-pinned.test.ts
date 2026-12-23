import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runFormalGate } from '../../src/harness/formal-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const GDP_BIN = join(REPO_ROOT, 'tools', 'gdp', 'node_modules', '.bin')
const FIXTURES_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'gdp')

const cleanupDirs: string[] = []
let savedPath: string | undefined

beforeEach(() => {
  savedPath = process.env.PATH
  process.env.PATH = `${GDP_BIN}:${savedPath ?? ''}`
})

afterEach(() => {
  process.env.PATH = savedPath
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
  }
})

function stageFixtureOutsideTestsDir(filename: string): string {
  // Formal gate ignores paths containing "tests/", so copy the fixture to a neutral temp directory.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-gdp-pinned-')))
  cleanupDirs.push(dir)
  expect(dir).not.toMatch(/(^|\/)tests(\/|$)/)
  copyFileSync(join(FIXTURES_DIR, filename), join(dir, filename))
  return dir
}

describe('formal-gate with pinned tools/gdp (gdp-wired@0.73.0 + typescript@5.9.3)', () => {
  it('proves the valid charge fixture through the real prover and checker', async () => {
    const dir = stageFixtureOutsideTestsDir('valid-charge.ts')
    const result = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['valid-charge.ts'],
    })

    expect(result.status).toBe('PROVEN_CHECKED')
    expect(result.proven).toBe(1)
    expect(result.refuted).toBe(0)
    expect(result.blocking_issues).toEqual([])
    expect(result.verdict_floor).toBeUndefined()
  }, 60_000)

  it('rejects the broken charge fixture and reports the breaking run', async () => {
    const dir = stageFixtureOutsideTestsDir('broken-charge.ts')
    const result = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['broken-charge.ts'],
    })

    // gdp-wired@0.73.0 omits `replayed` for standalone broken runs, so seal-gate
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
})
