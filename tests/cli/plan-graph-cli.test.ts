import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

// #17: graph plans through the real CLI (plan-json init/add/show/start/finish).
const orcaCli = process.env.ORCA_TEST_CLI ?? fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url))
let cwd: string
const change = 'graph-change'
const planPath = () => join(cwd, 'orca/changes', change, 'plan.json')

function orca(args: string[]): { out: string; status: number } {
  try {
    return { out: execFileSync('node', [orcaCli, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }), status: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number }
    return { out: (err.stdout ?? '') + (err.stderr ?? ''), status: err.status ?? 1 }
  }
}
const add = (id: string, file: string, extra: string[] = []) => orca(['plan-json', 'add', change, '--id', id,
  '--behavior', 'b', '--acceptance', 'a', '--files', file, '--test', `tests/${id}.test.js`, ...extra])

beforeEach(() => {
  cwd = join(tmpdir(), `orca-plan-graph-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(cwd, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd })
  orca(['intent', change])
  writeFileSync(join(cwd, 'orca/changes', change, 'intent.md'),
    '# Intent\n\n## Success Criteria\n- graph\n\n## Intent Approval\n\nStatus: APPROVED\n')
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

describe('plan-json on a graph plan', () => {
  it('init --dag, add with --depends-on and --optional, and show the parallel waves', () => {
    expect(orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't', '--dag']).status).toBe(0)
    expect(add('IFACE', 'src/port.js').status).toBe(0)
    expect(add('A', 'src/a.js', ['--depends-on', 'IFACE']).status).toBe(0)
    expect(add('DOCS', 'src/docs.js', ['--depends-on', 'IFACE', '--optional']).status).toBe(0)
    expect(add('JOIN', 'src/wire.js', ['--depends-on', 'A,DOCS?']).status).toBe(0)
    const plan = JSON.parse(readFileSync(planPath(), 'utf8'))
    expect(plan.execution).toBe('dag')
    expect(plan.tasks[3].depends_on).toEqual(['A', { task: 'DOCS', accept_skipped: true }])
    expect(plan.tasks[2].optional).toBe(true)
    const shown = orca(['plan-json', 'show', change]).out
    expect(shown).toContain('graph:     IFACE  →  A ‖ DOCS  →  JOIN')
    expect(shown).toContain('depends_on: A, DOCS (skip ok)')
  })

  it('refuses a task that shares a file with an unordered task, and edges on a legacy plan', () => {
    orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't', '--dag'])
    add('A', 'src/shared.js')
    const r = add('B', 'src/shared.js')
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('A and B both touch src/shared.js')
    expect(JSON.parse(readFileSync(planPath(), 'utf8')).tasks).toHaveLength(1)
    rmSync(planPath())
    orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't'])
    add('A', 'src/a.js')
    const legacy = add('B', 'src/b.js', ['--depends-on', 'A'])
    expect(legacy.status).not.toBe(0)
    expect(legacy.out).toContain('--dag')
  })

  it('start refuses a task whose predecessor has not finished', () => {
    orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't', '--dag'])
    add('IFACE', 'src/port.js')
    add('A', 'src/a.js', ['--depends-on', 'IFACE'])
    const r = orca(['plan-json', 'start', change, 'A'])
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('A: waits on IFACE')
  })

  it('task skip needs a reason', () => {
    const r = orca(['task', 'skip', change, 'OPT'])
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('--reason is required')
  })
})

describe('plan-json finish checks skip records (#17 follow-up)', () => {
  const finishWith = async (skip: unknown) => {
    orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't', '--dag'])
    add('A', 'src/a.js')
    add('DOCS', 'src/docs.js', ['--optional'])
    const dir = join(cwd, 'orca/changes', change)
    mkdirSync(join(dir, '.harness/gate-verdicts'), { recursive: true })
    writeFileSync(join(dir, '.harness/gate-verdicts/1-plan.json'),
      JSON.stringify({ kind: 'plan', verdict: 'PASS', artifact: 'plan.json', bound_artifact_sha256: 'x' }))
    const plan = JSON.parse(readFileSync(planPath(), 'utf8'))
    plan.tasks[0].status = 'complete'
    plan.tasks[1].status = 'skipped'
    if (skip === 'current') {
      const controller = '../../dist/loop/controller.js'
      const { planContract, planVerdictFile } = await import(controller)
      writeFileSync(planPath(), JSON.stringify(plan, null, 2) + '\n')
      plan.tasks[1].skip = { reason: 'not needed', at: 'now', plan_contract_sha256: planContract(dir),
        plan_verdict_sha256: planVerdictFile(dir).hash }
    } else if (skip) plan.tasks[1].skip = skip
    writeFileSync(planPath(), JSON.stringify(plan, null, 2) + '\n')
    return orca(['plan-json', 'finish', change])
  }

  it('refuses a skipped task with no skip record', async () => {
    const r = await finishWith(undefined)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('DOCS is marked skipped without a skip record')
  })

  it('refuses a skip record bound to a different approved plan', async () => {
    const r = await finishWith({ reason: 'old', at: 'then', plan_contract_sha256: 'stale', plan_verdict_sha256: 'stale' })
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('DOCS has a skip record for a different approved plan')
  })

  it('accepts a skip record bound to the current plan and verdict', async () => {
    const r = await finishWith('current')
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('All 2 task(s) complete')
  })
})

describe('plan-json add --join (#17 slice 2)', () => {
  it('marks a join task, and refuses one with no predecessors', () => {
    orca(['plan-json', 'init', change, '--trace', 'intent.md', '--resolved-by', 't', '--dag'])
    add('A', 'src/a.js')
    const lonely = add('J0', 'src/j0.js', ['--join'])
    expect(lonely.status).not.toBe(0)
    expect(lonely.out).toContain('J0 is a join but depends on nothing')
    expect(add('J', 'src/wire.js', ['--depends-on', 'A', '--join']).status).toBe(0)
    expect(JSON.parse(readFileSync(planPath(), 'utf8')).tasks[1].kind).toBe('join')
  })
})
