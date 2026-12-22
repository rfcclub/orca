import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Bytes, type ToolRun, type VerifierIO } from 'seal-gate/dist/formal/index.js'
import { extractGdpLawNames, runFormalGate } from '../../src/harness/formal-gate.js'
import { runGateCode } from '../../src/harness/gate-code.js'
import { TransitionGuard } from '../../src/harness/transition-guard.js'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const cleanupDirs: string[] = []

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFormalIO(mode: 'proven' | 'broken' | 'unavailable'): VerifierIO {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'orca-gdp-work-')))
  cleanupDirs.push(work)
  const certs = new Map<string, Uint8Array>()
  const certFile = join(work, 'certificates', 'Limiter.cap-holds.json')
  const run = (command: string, args: string[], exit_code: number, stdout: string, stderr = ''): ToolRun => ({
    command, args, exit_code, stdout, stderr, timed_out: false, duration_ms: 4,
  })
  return {
    workdir: () => work,
    now: () => 1700000000000,
    readFile: (p) => certs.get(p) ?? new Uint8Array(readFileSync(p)),
    snapshotFile: (p) => ({ path: p, sha256: sha256Bytes(certs.get(p) ?? new Uint8Array()) }),
    exec: async (command, args) => {
      if (mode === 'unavailable') return { ...run(command, args, null, '', 'ENOENT'), error: 'spawn ENOENT' }
      if (command === 'gdp-wired' && args[0] === 'help') return run(command, args, 0, 'usage')
      if (command === 'gdp-wired-check' && args.length === 0) return run(command, args, 2, '')
      if (command === 'gdp-wired') {
        certs.set(certFile, Buffer.from('{"law":"cap holds"}'))
        return run(command, args, mode === 'proven' ? 0 : 1, JSON.stringify({
          rules: [{
            file: args[1],
            entry: 'Limiter',
            ok: mode === 'proven',
            refusals: [],
            laws: [
              mode === 'proven'
                ? { name: 'cap holds', verdict: 'proven', cert: certFile }
                : { name: 'cap holds', verdict: 'broken', run: ['cap=1', 'take(2)'], replayed: 'used=2 > cap=1' },
            ],
          }],
        }))
      }
      // Emit gdp-wired-check@0.73.0 array report format to verify compatibility normalization.
      return run(command, args, 0, JSON.stringify([{
        file: certFile,
        report: {
          kind: 'laws',
          accepted: true,
          claims: [{ name: 'cap holds', accepted: true }],
        },
      }]))
    },
  }
}

describe('formal-gate (gdp-wired@0.73.0 integration)', () => {
  it('extracts gdp: law names and proves 0.73 array certificates cleanly', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-fg-')))
    cleanupDirs.push(dir)
    writeFileSync(join(dir, 'limiter.ts'), '// gdp: law cap holds: used <= cap\nexport const cap = 5\n')
    expect(extractGdpLawNames(readFileSync(join(dir, 'limiter.ts'), 'utf8'))).toEqual(['cap holds'])

    const ok = await runFormalGate({
      mode: 'auto',
      projectRoot: dir,
      files: ['limiter.ts'],
      io: makeFormalIO('proven'),
    })
    expect(ok.status).toBe('PROVEN_CHECKED')
    expect(ok.proven).toBe(1)
    expect(ok.blocking_issues).toEqual([])
    expect(ok.verdict_floor).toBeUndefined()

    const bad = await runFormalGate({
      mode: 'auto',
      projectRoot: dir,
      files: ['limiter.ts'],
      io: makeFormalIO('broken'),
    })
    expect(bad.status).toBe('FAILED')
    expect(bad.refuted).toBe(1)
    expect(bad.verdict_floor).toBe('BLOCK')
    expect(bad.blocking_issues[0]?.rule_id).toBe('FM-002')
  })

  it('requires formal laws on stateful modules and rejects missing tool in required mode', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-fg-req-')))
    cleanupDirs.push(dir)
    writeFileSync(join(dir, 'budget.ts'), 'export function enforceBudget(used: number, cap: number) { return used <= cap }\n')
    writeFileSync(join(dir, 'limiter.ts'), '// gdp: law cap holds: used <= cap\nexport const x = 1\n')

    const noLawsReq = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['budget.ts'],
      io: makeFormalIO('unavailable'),
    })
    expect(noLawsReq.status).toBe('FAILED')
    expect(noLawsReq.verdict_floor).toBe('REQUEST_REVIEWERS')
    expect(noLawsReq.blocking_issues[0]?.rule_id).toBe('FM-005')

    const unavailReq = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['limiter.ts'],
      io: makeFormalIO('unavailable'),
    })
    expect(unavailReq.status).toBe('FAILED')
    expect(unavailReq.verdict_floor).toBe('BLOCK')
    expect(unavailReq.blocking_issues[0]?.rule_id).toBe('FM-001')
  })

  it('tightens runGateCode to BLOCK when changed file breaks a gdp: law', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-gc-formal-')))
    cleanupDirs.push(root)
    const change = join(root, 'orca', 'changes', 'quota')
    mkdirSync(change, { recursive: true })
    writeFileSync(join(root, 'quota.ts'), 'export const cap = 1\n')
    writeFileSync(join(change, 'spec.md'), '# Spec\n## Requirements\n### Requirement: Cap\nShall cap.\n')
    writeFileSync(join(change, 'self-check.md'), '# Self-Check\n\n## Claims\n- capped requests\n\n## Evidence\n```json\n[{"type":"command","command":"npm test","exit_code":0,"output":"2 pass, 0 fail"}]\n```\n')
    execSync('git init -q && git config user.email test@example.com && git config user.name test && git add . && git commit -qm base', { cwd: root })
    writeFileSync(join(root, 'quota.ts'), '// gdp: law cap holds: used <= cap\nexport const cap = 1\nexport const broken = true\n')

    const res = await runGateCode({
      changeDir: change,
      projectRoot: root,
      skipStateCheck: true,
      formal: 'auto',
      formalIO: makeFormalIO('broken'),
      sealReviewFn: async () => ({
        verdict: 'PASS',
        trust_score: 100,
        blocking_issues: [],
        next_action: 'none',
      }),
    })
    expect(res.verdict).toBe('BLOCK')
    expect(res.blocking_issues.some(i => i.rule_id === 'FM-002')).toBe(true)
  })

  it('TransitionGuard strict mode blocks missing phase.json and --skip-state-check', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-tg-strict-')))
    cleanupDirs.push(dir)
    const g = new TransitionGuard(dir)
    expect(() => g.canEnter('finish', true, { strict: true })).toThrow(/strict/i)
    expect(() => g.canEnter('finish', false, { strict: true })).toThrow(/phase\.json not found/i)
  })

  it('never returns FAILED without blocking_issues and verdict_floor when checker omits law claims', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-fg-empty-claims-')))
    cleanupDirs.push(dir)
    writeFileSync(join(dir, 'limiter.ts'), '// gdp: law cap holds: used <= cap\nexport const cap = 5\n')

    const baseIO = makeFormalIO('proven')
    const emptyClaimsIO: VerifierIO = {
      ...baseIO,
      exec: async (command, args, opts) => {
        if (command === 'gdp-wired-check' && args.length > 0) {
          return {
            command,
            args,
            exit_code: 0,
            stdout: JSON.stringify([{
              file: args[args.length - 1],
              report: { kind: 'laws', accepted: true, claims: [] },
            }]),
            stderr: '',
            timed_out: false,
            duration_ms: 4,
          }
        }
        return baseIO.exec(command, args, opts)
      },
    }

    const res = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['limiter.ts'],
      io: emptyClaimsIO,
    })
    expect(res.status).toBe('FAILED')
    expect(res.blocking_issues.length).toBeGreaterThan(0)
    expect(res.verdict_floor).toBe('BLOCK')
  })

  it('catches mixed annotated + unannotated stateful files and missing files in required mode, and splits partial multi-lang runs', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-fg-mixed-')))
    cleanupDirs.push(dir)
    writeFileSync(join(dir, 'limiter.ts'), '// gdp: law cap holds: used <= cap\nexport const cap = 5\n')
    writeFileSync(join(dir, 'quota.ts'), 'export function spendQuota(balance: number) { return balance - 1 }\n')
    writeFileSync(join(dir, 'budget.py'), '# gdp: law py cap: used <= cap\ndef check(used, cap): return used <= cap\n')

    const missingReq = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['does-not-exist.ts'],
      io: makeFormalIO('proven'),
    })
    expect(missingReq.status).toBe('FAILED')
    expect(missingReq.verdict_floor).toBe('BLOCK')
    expect(missingReq.blocking_issues.some(i => i.rule_id === 'FM-006')).toBe(true)

    const mixedReq = await runFormalGate({
      mode: 'required',
      projectRoot: dir,
      files: ['limiter.ts', 'quota.ts'],
      io: makeFormalIO('proven'),
    })
    expect(mixedReq.status).toBe('FAILED')
    expect(mixedReq.verdict_floor).toBe('REQUEST_REVIEWERS')
    expect(mixedReq.blocking_issues.some(i => i.rule_id === 'FM-005' && i.evidence.includes('quota.ts'))).toBe(true)

    const baseIO = makeFormalIO('proven')
    let helpCalls = 0
    const partialIO: VerifierIO = {
      ...baseIO,
      exec: async (cmd, args, opts) => {
        if (cmd === 'gdp-wired' && args[0] === 'help') {
          helpCalls++
          if (helpCalls > 1) {
            return { command: cmd, args, exit_code: 1, stdout: '', stderr: 'python unavailable', timed_out: false, duration_ms: 1 }
          }
        }
        return baseIO.exec(cmd, args, opts)
      },
    }
    const partialAuto = await runFormalGate({
      mode: 'auto',
      projectRoot: dir,
      files: ['limiter.ts', 'budget.py'],
      io: partialIO,
    })
    expect(partialAuto.blocking_issues).toEqual([])
    expect(partialAuto.status).toBe('PARTIAL')
    expect(partialAuto.proven).toBe(1)
    expect(partialAuto.unverified).toBe(1)
    expect(partialAuto.proven_files).toEqual(['limiter.ts'])
    expect(partialAuto.skipped_files).toEqual(['budget.py'])
  })
})
