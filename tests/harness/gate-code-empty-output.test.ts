import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { execFileSync, spawnSync } from 'child_process'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { hasProseClaims, runGateCode, sanitizeDiagnostic, withFailClosedWriteError } from '../../src/harness/gate-code.ts'
import { decideGateCodeInputAction, decideGateCodeResponseAction } from '../../src/harness/gate-code-stage.ts'
import { recheckPendingPath } from '../../src/harness/gate-plan.ts'

const CLI_ENTRY = resolve('dist/cli/index.js')

let tmpDir: string
let changeDir: string

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

function readVerdicts(dir: string): Array<Record<string, unknown>> {
  const verdictDir = join(dir, '.harness', 'gate-verdicts')
  if (!existsSync(verdictDir)) return []
  return readdirSync(verdictDir)
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => JSON.parse(readFileSync(join(verdictDir, name), 'utf8')) as Record<string, unknown>)
}

function listPendingMarkers(dir: string): string[] {
  const pendingDir = recheckPendingPath(dir)
  if (!existsSync(pendingDir)) return []
  return readdirSync(pendingDir)
}

function makePassPayload() {
  return {
    verdict: 'PASS',
    trust_score: 92,
    blocking_issues: [],
    next_action: 'Proceed',
    advisory_notes: [],
  }
}

beforeEach(() => {
  tmpDir = join(tmpdir(), `orca-gate-code-empty-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  changeDir = join(tmpDir, 'openspec', 'changes', 'test-change')
  mkdirSync(changeDir, { recursive: true })
  writeFileSync(join(tmpDir, 'src.txt'), 'initial\n')
  writeFileSync(join(changeDir, 'spec.md'), '# Spec\n\n## Requirements\n\n### Requirement: Works\n\nIt SHALL work.\n')
  git(tmpDir, ['init'])
  git(tmpDir, ['config', 'user.email', 'test@example.com'])
  git(tmpDir, ['config', 'user.name', 'Test User'])
  git(tmpDir, ['add', '.'])
  git(tmpDir, ['commit', '-m', 'initial'])
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('sanitizeDiagnostic', () => {
  it('strips ANSI escapes, control chars, collapses whitespace, redacts secrets, and bounds length', () => {
    const fakeToken = 'sk-ant-' + 'fixture-key-0123456789wxyz'
    const fakeGhToken = 'ghp_' + 'AbCdEfGhIjKlMnOpQrSt1234'
    const raw = `\x1b[31merror\x1b[0m:\tline1\n\x07${fakeToken} ${fakeGhToken} ` + 'x'.repeat(500)
    const sanitized = sanitizeDiagnostic(raw, 120)
    expect(sanitized).not.toContain('\x1b')
    expect(sanitized).not.toContain('\x07')
    expect(sanitized).not.toContain(fakeToken)
    expect(sanitized).not.toContain(fakeGhToken)
    expect(sanitized).toContain('[redacted]')
    expect(sanitized).toMatch(/^error: line1 \[redacted\] \[redacted\] x+\.\.\.$/)
    expect(sanitized.length).toBe(123)
  })
})

describe('hasProseClaims', () => {
  it('detects non-comment non-empty non-bullet lines under ## Claims', () => {
    expect(hasProseClaims('# Self-Check\n\n## Claims\nImplemented the feature as a paragraph.\n\n## Evidence\n```json\n[]\n```\n')).toBe(true)
    expect(hasProseClaims('# Self-Check\n\n## Claims\n- <!-- placeholder -->\n<!-- comment only -->\n\n## Evidence\n```json\n[]\n```\n')).toBe(false)
    expect(hasProseClaims('# Self-Check\n\n## Claims\n- Bullet claim\n\n## Evidence\n```json\n[]\n```\n')).toBe(false)
    expect(hasProseClaims('# Self-Check\n\n## Evidence\n```json\n[]\n```\n')).toBe(false)
  })
})

describe('runGateCode empty input and evaluator output diagnostics', () => {
  it('fails closed at stage=seal-input when git diff HEAD is empty and ## Claims is prose-only', async () => {
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\nImplemented the fix in prose without bullet markers.\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => makePassPayload())

    await expect(runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })).rejects.toThrow(/review output is empty.*git diff HEAD is empty.*prose under "## Claims" but no bullet.*\(stage=seal-input\)$/)

    expect(sealReviewFn).not.toHaveBeenCalled()
    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    expect(listPendingMarkers(changeDir)).toEqual([])

    if (existsSync(CLI_ENTRY)) {
      const cli = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'gate-code', 'test-change', '--skip-state-check', '--formal', 'off'],
        { cwd: tmpDir, encoding: 'utf8' },
      )
      expect(cli.status).not.toBe(0)
      expect(cli.stderr).toContain('(stage=seal-input)')
      expect(cli.stderr).toContain('git diff HEAD is empty')
      expect(cli.stderr).toContain('prose under "## Claims"')
    }
  })

  it('fails closed at stage=seal-input when git diff HEAD is empty and ## Claims section is absent', async () => {
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => makePassPayload())

    await expect(runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })).rejects.toThrow(/review output is empty.*git diff HEAD is empty.*no bullet.*\(stage=seal-input\)$/)

    expect(sealReviewFn).not.toHaveBeenCalled()
    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    expect(listPendingMarkers(changeDir)).toEqual([])
  })

  it.each([
    ['empty string', ''],
    ['whitespace string', '   \n\t  '],
    ['null', null],
    ['undefined', undefined],
  ])('fails closed at stage=seal-review when sealReviewFn returns %s on a non-empty diff', async (_label, emptyOutput) => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => emptyOutput)

    await expect(runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })).rejects.toThrow(/empty output.*\(stage=seal-review\)$/)

    expect(sealReviewFn).toHaveBeenCalledTimes(1)
    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    expect(listPendingMarkers(changeDir)).toEqual([])
  })

  it('sanitizes, redacts, and bounds oversized ANSI/secret-bearing evaluator errors', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const fakeToken = 'sk-ant-' + 'fixture-key-0123456789wxyz'
    const noisyError = `\x1b[31mboom\x1b[0m token=${fakeToken} ` + 'z'.repeat(700)
    const sealReviewFn = vi.fn(async () => {
      throw new Error(noisyError)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    expect(caught!.message).toContain('[redacted]')
    expect(caught!.message).not.toContain(fakeToken)
    expect(caught!.message).not.toContain('\x1b')
    expect(caught!.message).toContain('... (stage=seal-review)')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)
    expect(caught!.message.length).toBeLessThanOrEqual(403 + ' (stage=seal-review)'.length)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    expect(listPendingMarkers(changeDir)).toEqual([])
  })

  it('reports empty error output when sealReviewFn throws new Error("")', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => {
      throw new Error('')
    })

    await expect(runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })).rejects.toThrow('empty error output (stage=seal-review)')

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    expect(listPendingMarkers(changeDir)).toEqual([])
  })

  it('still returns PASS with real verdict and trust_score on valid non-empty diff and evaluation', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => makePassPayload())

    const result = await runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })

    expect(sealReviewFn).toHaveBeenCalledTimes(1)
    expect(result.verdict).toBe('PASS')
    expect(result.trust_score).toBe(92)
    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('PASS')
  })

  it('still reaches sealReviewFn and returns PASS for empty diff with valid bullet claims', async () => {
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Verified existing behavior with no code diff\n\n## Evidence\n```json\n[]\n```\n',
    )
    const sealReviewFn = vi.fn(async () => makePassPayload())

    const result = await runGateCode({
      changeDir,
      projectRoot: tmpDir,
      skipStateCheck: true,
      formal: 'off',
      sealReviewFn,
    })

    expect(sealReviewFn).toHaveBeenCalledTimes(1)
    expect(result.verdict).toBe('PASS')
    expect(result.trust_score).toBe(92)
  })

  it('redacts opaque Authorization Bearer credential in both thrown error and persisted BLOCK receipt', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const opaqueBearer = 'opaque-' + 'bearer-value-987654321'
    const sealReviewFn = vi.fn(async () => {
      throw new Error(`HTTP 401 Authorization: Bearer ${opaqueBearer}`)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    expect(caught!.message).not.toContain(opaqueBearer)
    expect(caught!.message).toContain('[redacted]')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    const serialized = JSON.stringify(verdicts[0])
    expect(serialized).not.toContain(opaqueBearer)
    expect(serialized).toContain('[redacted]')
    expect(serialized).toContain('(stage=seal-review)')
  })

  it('redacts multi-line x-api-key, api_key, Set-Cookie, and URL userinfo while keeping status=401', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const v1 = 'hdr-' + 'opaque-key-111111'
    const v2 = 'qry-' + 'opaque-key-222222'
    const v3 = 'sid-' + 'opaque-cookie-333333'
    const v4 = 'usr-' + 'opaque-pass-444444'
    const multiLine = [
      `x-api-key: ${v1}`,
      `api_key=${v2}`,
      `Set-Cookie: sid=${v3}; HttpOnly`,
      `https://user:${v4}@example.com/path`,
      'status=401',
    ].join('\n')
    const sealReviewFn = vi.fn(async () => {
      throw new Error(multiLine)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    for (const secret of [v1, v2, v3, v4]) {
      expect(caught!.message).not.toContain(secret)
    }
    expect(caught!.message).toContain('[redacted]')
    expect(caught!.message).toContain('status=401')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    const serialized = JSON.stringify(verdicts[0])
    for (const secret of [v1, v2, v3, v4]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).toContain('[redacted]')
    expect(serialized).toContain('status=401')
  })

  it('redacts JSON-serialized cookie, Set-Cookie array, authorization, and escaped JSON cookie strings', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const c1 = 'json-' + 'cookie-val-111111'
    const c2 = 'arr-' + 'cookie-val-222222'
    const c3 = 'json-' + 'bearer-val-333333'
    const c4 = 'esc-' + 'cookie-val-444444'
    const payload = [
      JSON.stringify({
        status: 401,
        headers: {
          cookie: 'sid=' + c1 + '; theme=dark',
          'Set-Cookie': ['csrf=' + c2 + '; HttpOnly'],
          authorization: 'Bearer ' + c3,
        },
      }),
      JSON.stringify({
        raw: JSON.stringify({ cookie: 'esc=' + c4 }),
      }),
    ].join(' ')
    const sealReviewFn = vi.fn(async () => {
      throw new Error(payload)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    for (const secret of [c1, c2, c3, c4]) {
      expect(caught!.message).not.toContain(secret)
    }
    expect(caught!.message).toContain('[redacted]')
    expect(caught!.message).toContain('401')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    const serialized = JSON.stringify(verdicts[0])
    for (const secret of [c1, c2, c3, c4]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).toContain('[redacted]')
    expect(serialized).toContain('401')
    expect(serialized).toContain('(stage=seal-review)')
  })

  it('redacts underscore-prefixed env vars like OPENAI_API_KEY and GITHUB_TOKEN', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const k1 = 'plain' + 'value123456-oai'
    const k2 = 'plain' + 'value123456-gh'
    const sealReviewFn = vi.fn(async () => {
      throw new Error(`OPENAI_API_KEY=${k1} GITHUB_TOKEN=${k2}`)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    expect(caught!.message).not.toContain(k1)
    expect(caught!.message).not.toContain(k2)
    expect(caught!.message).toContain('OPENAI_API_KEY=[redacted]')
    expect(caught!.message).toContain('GITHUB_TOKEN=[redacted]')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    const serialized = JSON.stringify(verdicts[0])
    expect(serialized).not.toContain(k1)
    expect(serialized).not.toContain(k2)
    expect(serialized).toContain('OPENAI_API_KEY=[redacted]')
    expect(serialized).toContain('GITHUB_TOKEN=[redacted]')
    expect(serialized).toContain('(stage=seal-review)')
  })

  it('redacts runtime-assembled PEM private key blocks in thrown error and BLOCK receipt', async () => {
    writeFileSync(join(tmpDir, 'src.txt'), 'changed\n')
    writeFileSync(
      join(changeDir, 'self-check.md'),
      '# Self-Check\n\n## Claims\n- Updated src.txt\n\n## Evidence\n```json\n[]\n```\n',
    )
    const pemBody = 'fake-pem-' + 'body-999999'
    const pemBlock = '-----BEG' + 'IN PRIVATE KEY-----\n' + pemBody + '\n-----END ' + 'PRIVATE KEY-----'
    const sealReviewFn = vi.fn(async () => {
      throw new Error(`adapter failed loading key:\n${pemBlock}`)
    })

    let caught: Error | undefined
    try {
      await runGateCode({
        changeDir,
        projectRoot: tmpDir,
        skipStateCheck: true,
        formal: 'off',
        sealReviewFn,
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeDefined()
    expect(caught!.message).not.toContain(pemBody)
    expect(caught!.message).toContain('[redacted]')
    expect(caught!.message.endsWith('(stage=seal-review)')).toBe(true)

    const verdicts = readVerdicts(changeDir)
    expect(verdicts).toHaveLength(1)
    expect(verdicts[0]?.verdict).toBe('BLOCK')
    const serialized = JSON.stringify(verdicts[0])
    expect(serialized).not.toContain(pemBody)
    expect(serialized).toContain('[redacted]')
    expect(serialized).toContain('(stage=seal-review)')
  })

  it('withFailClosedWriteError redacts and bounds secondary write errors while preserving (stage=seal-review)', () => {
    const opaqueBearer = 'opaque-' + 'write-err-bearer-555555'
    const primary = new Error('review API failed (stage=seal-review)')
    const secondary = new Error(`EACCES Authorization: Bearer ${opaqueBearer} ` + 'w'.repeat(700))

    const combined = withFailClosedWriteError(primary, secondary)
    expect(combined.message).toMatch(/^review API failed \(stage=seal-review\) \[the fail-closed BLOCK receipt could not be written: /)
    expect(combined.message).not.toContain(opaqueBearer)
    expect(combined.message).toContain('[redacted]')
    expect(combined.message).toContain('...')
    expect(combined.message.length).toBeLessThan(600)
  })
})

describe('gate-code-stage pure decision helpers', () => {
  it('decideGateCodeInputAction blocks only when both diff and bullet claims are absent', () => {
    expect(decideGateCodeInputAction(0, 0)).toBe(1)
    expect(decideGateCodeInputAction(1, 0)).toBe(0)
    expect(decideGateCodeInputAction(0, 1)).toBe(0)
    expect(decideGateCodeInputAction(1, 1)).toBe(0)
  })

  it('decideGateCodeResponseAction blocks empty or invalid responses and proceeds otherwise', () => {
    expect(decideGateCodeResponseAction(1, 1)).toBe(2)
    expect(decideGateCodeResponseAction(1, 0)).toBe(2)
    expect(decideGateCodeResponseAction(0, 0)).toBe(2)
    expect(decideGateCodeResponseAction(0, 1)).toBe(0)
  })
})
