import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-gate-plan-forge-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const cliEntry = resolve('dist/cli/index.js')

const goalV1 = {
  sealPlanVersion: 1,
  goalId: 'g1',
  feature: 'Export CSV cleanly',
  claims: [
    {
      id: 'p1',
      section: 'PRESERVE',
      text: 'safe profile only',
      task: 't1',
      checks: [{ by: 'MACHINE', command: 'npm test' }],
      constraint: { kind: 'only', target: 'profile', allowed: ['safe'] },
    },
    {
      id: 'v1',
      section: 'VERIFY',
      text: 'CSV rows match input',
      task: 't1',
      checks: [{ by: 'MACHINE', command: 'npm test', writtenBy: 't-tests' }],
    },
    {
      id: 'f1',
      section: 'FAILS',
      condition: 'disk is full during export',
      text: 'original file stays intact',
      task: 't1',
      checks: [{ by: 'MACHINE', command: 'npm test', writtenBy: 't-tests' }],
    },
  ],
}

const partV1Pass = {
  sealPlanVersion: 1,
  goalId: 'g1',
  feature: 'Export CSV part',
  part: 'export',
  tasks: ['t1'],
  refines: ['v1', 'f1'],
  effects: [{ kind: 'use', target: 'profile', value: 'safe' }],
  claims: [
    {
      id: 'c-v1',
      section: 'VERIFY',
      text: 'CSV rows match input',
      task: 't1',
      covers: ['v1'],
      checks: [{ by: 'MACHINE', command: 'npm test', writtenBy: 't-tests' }],
    },
    {
      id: 'c-f1',
      section: 'FAILS',
      condition: 'disk is full during export',
      text: 'original file stays intact',
      task: 't1',
      covers: ['f1'],
      checks: [{ by: 'MACHINE', command: 'npm test', writtenBy: 't-tests' }],
    },
  ],
}

describe('orca gate-plan --plan-format forge (#100)', () => {
  it('escalates native Forge JSON with FP008, lists missing v1 fields, and exits 1 (never PASS)', () => {
    const dir = makeDir()
    const nativeGoal = join(dir, 'native-goal.json')
    const nativePart = join(dir, 'native-part.json')
    writeFileSync(nativeGoal, JSON.stringify({
      goalId: 'g1',
      feature: 'Native Forge goal',
      claims: [
        { id: 'p1', section: 'PRESERVE', text: 'safe profile only', task: 't1', checks: [{ by: 'MACHINE', command: 'npm test' }] },
        { id: 'v1', section: 'VERIFY', text: 'ok', task: 't1', checks: [{ by: 'MACHINE', command: 'npm test' }] },
      ],
    }))
    writeFileSync(nativePart, JSON.stringify({
      goalId: 'g1',
      feature: 'Native Forge part',
      part: 'export',
      tasks: ['t1'],
      refines: ['v1'],
      claims: [
        { id: 'c1', section: 'VERIFY', text: 'ok', task: 't1', checks: [{ by: 'MACHINE', command: 'npm test' }] },
      ],
    }))
    const res = spawnSync(process.execPath, [cliEntry, 'gate-plan', nativePart, '--plan-format', 'forge', '--parent-plan', nativeGoal, '--json'], { encoding: 'utf8' })
    expect(res.status).toBe(1)
    const out = JSON.parse(res.stdout)
    expect(out.verdict).toBe('REQUEST_REVIEWERS')
    expect(out.blocking_issues.some((i: { rule_id?: string }) => i.rule_id === 'FP008')).toBe(true)
    const missing = (out.missing_fields as string[]).join(' ')
    expect(missing).toContain('sealPlanVersion')
    expect(missing).toContain('effects')
    expect(missing).toContain('covers')
    expect(missing).toContain('constraint')
    expect(out.advisory_notes.join(' ')).toContain('rfcclub/forge#468')
  })

  it('passes valid sealPlanVersion 1 goal + part JSON via CLI', () => {
    const dir = makeDir()
    const goalPath = join(dir, 'goal.json')
    const partPath = join(dir, 'part.json')
    writeFileSync(goalPath, JSON.stringify(goalV1))
    writeFileSync(partPath, JSON.stringify(partV1Pass))
    const res = spawnSync(process.execPath, [cliEntry, 'gate-plan', partPath, '--plan-format', 'forge', '--parent-plan', goalPath, '--json'], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    const out = JSON.parse(res.stdout)
    expect(out.verdict).toBe('PASS')
    expect(out.plan_format).toBe('forge')
    expect(out.missing_fields).toEqual([])
    expect(out.bound_artifact_sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(out.bound_parent_sha256).toMatch(/^[a-f0-9]{64}$/)
  })

  it('blocks a part violating an inherited only-preserve constraint (FP002) and escalates unverified FAILS coverage (FP009)', () => {
    const dir = makeDir()
    const goalPath = join(dir, 'goal.json')
    const badEffectPath = join(dir, 'bad-effect.json')
    const badFailsPath = join(dir, 'bad-fails.json')
    writeFileSync(goalPath, JSON.stringify(goalV1))
    writeFileSync(badEffectPath, JSON.stringify({
      ...partV1Pass,
      effects: [{ kind: 'write', target: 'profile' }],
    }))
    const badEffect = spawnSync(process.execPath, [cliEntry, 'gate-plan', badEffectPath, '--plan-format', 'forge', '--parent-plan', goalPath, '--json'], { encoding: 'utf8' })
    expect(badEffect.status).toBe(1)
    expect(JSON.parse(badEffect.stdout).blocking_issues.some((i: { rule_id?: string }) => i.rule_id === 'FP002')).toBe(true)

    writeFileSync(badFailsPath, JSON.stringify({
      ...partV1Pass,
      claims: [
        partV1Pass.claims[0],
        {
          id: 'c-f1',
          section: 'VERIFY',
          text: 'happy path only',
          task: 't1',
          covers: ['f1'],
          checks: [{ by: 'MACHINE', command: 'npm test', writtenBy: 't-tests' }],
        },
      ],
    }))
    const badFails = spawnSync(process.execPath, [cliEntry, 'gate-plan', badFailsPath, '--plan-format', 'forge', '--parent-plan', goalPath, '--json'], { encoding: 'utf8' })
    expect(badFails.status).toBe(1)
    expect(JSON.parse(badFails.stdout).blocking_issues.some((i: { rule_id?: string }) => i.rule_id === 'FP009')).toBe(true)
  })

  it('exits 2 on invalid --plan-format, stray --parent-plan, --llm with forge, or malformed JSON', () => {
    const dir = makeDir()
    const badJson = join(dir, 'bad.json')
    const validGoal = join(dir, 'goal.json')
    writeFileSync(badJson, '{not-json')
    writeFileSync(validGoal, JSON.stringify(goalV1))
    expect(spawnSync(process.execPath, [cliEntry, 'gate-plan', badJson, '--plan-format', 'unknown'], { encoding: 'utf8' }).status).toBe(2)
    expect(spawnSync(process.execPath, [cliEntry, 'gate-plan', 'demo', '--parent-plan', badJson], { encoding: 'utf8' }).status).toBe(2)
    expect(spawnSync(process.execPath, [cliEntry, 'gate-plan', badJson, '--plan-format', 'forge'], { encoding: 'utf8' }).status).toBe(2)
    const llmRes = spawnSync(process.execPath, [cliEntry, 'gate-plan', validGoal, '--plan-format', 'forge', '--llm'], { encoding: 'utf8' })
    expect(llmRes.status).toBe(2)
    expect(llmRes.stderr).toContain('--llm')
  })

  it('rejects invalid UTF-8 bytes in plan or parent with exit 2 and binds exact raw file SHA-256 for valid Unicode', () => {
    const dir = makeDir()
    const badBytes = Buffer.concat([
      Buffer.from('{"sealPlanVersion":1,"goalId":"g1","feature":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('","claims":[]}'),
    ])
    const validGoalBytes = Buffer.from(JSON.stringify({ ...goalV1, feature: 'Export CSV — café 日本語' }), 'utf8')
    const validPartBytes = Buffer.from(JSON.stringify({ ...partV1Pass, feature: 'Part — résumé 漢字' }), 'utf8')
    const badPlanPath = join(dir, 'bad-utf8-plan.json')
    const badParentPath = join(dir, 'bad-utf8-parent.json')
    const goalPath = join(dir, 'unicode-goal.json')
    const partPath = join(dir, 'unicode-part.json')
    writeFileSync(badPlanPath, badBytes)
    writeFileSync(badParentPath, badBytes)
    writeFileSync(goalPath, validGoalBytes)
    writeFileSync(partPath, validPartBytes)

    const badPlanRes = spawnSync(process.execPath, [cliEntry, 'gate-plan', badPlanPath, '--plan-format', 'forge'], { encoding: 'utf8' })
    expect(badPlanRes.status).toBe(2)
    expect(badPlanRes.stderr).toContain('Invalid UTF-8')

    const badParentRes = spawnSync(process.execPath, [cliEntry, 'gate-plan', partPath, '--plan-format', 'forge', '--parent-plan', badParentPath], { encoding: 'utf8' })
    expect(badParentRes.status).toBe(2)
    expect(badParentRes.stderr).toContain('Invalid UTF-8')

    const okRes = spawnSync(process.execPath, [cliEntry, 'gate-plan', partPath, '--plan-format', 'forge', '--parent-plan', goalPath, '--json'], { encoding: 'utf8' })
    expect(okRes.status).toBe(0)
    const out = JSON.parse(okRes.stdout)
    expect(out.bound_artifact_sha256).toBe(createHash('sha256').update(validPartBytes).digest('hex'))
    expect(out.bound_parent_sha256).toBe(createHash('sha256').update(validGoalBytes).digest('hex'))
  })

  it('prints non-blocking warning rule IDs and evidence in non-JSON output for PASS_WITH_WARNINGS', () => {
    const dir = makeDir()
    const warnGoalPath = join(dir, 'warn-goal.json')
    writeFileSync(warnGoalPath, JSON.stringify({
      sealPlanVersion: 1,
      goalId: 'g-warn',
      feature: 'Goal with unverifiable claim',
      claims: [
        { id: 'v1', section: 'VERIFY', text: 'output looks tidy', task: 't1', checks: [] },
      ],
    }))
    const res = spawnSync(process.execPath, [cliEntry, 'gate-plan', warnGoalPath, '--plan-format', 'forge'], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('PASS_WITH_WARNINGS')
    expect(res.stdout).toMatch(/FP00[45]/)
    expect(res.stdout).toContain('warning/')
  })
})
