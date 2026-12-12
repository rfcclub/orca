import { describe, it, expect } from 'vitest'
import { graphContract, nextTask, planBytesBeforeSkips, planWaves, validatePlanGraph, type TaskOutcome } from '../../src/harness/plan-graph.ts'
import type { PlanJson, PlanTask } from '../../src/harness/types.ts'

function task(id: string, extra: Partial<PlanTask> = {}): PlanTask {
  return { id, status: 'pending', behavior: 'b', acceptance: 'a', files: [`src/${id}.ts`], test: `tests/${id}.test.ts`,
    consumes: [], produces: [], ...extra }
}
function plan(tasks: PlanTask[], execution: PlanJson['execution'] | null = 'dag'): PlanJson {
  return { schema_version: '1.0', change_id: 'c', ...(execution ? { execution } : {}),
    traces_to: { target: 'I', status: 'RESOLVED' }, tasks, escalation: { max_improvement_iterations: 3 } }
}
// interface -> [A ‖ B] -> join
const forkJoin = () => plan([
  task('IFACE'),
  task('A', { depends_on: ['IFACE'] }),
  task('B', { depends_on: ['IFACE'] }),
  task('JOIN', { depends_on: ['A', 'B'] }),
])

describe('validatePlanGraph', () => {
  it('accepts a fork and join with disjoint files', () => {
    expect(validatePlanGraph(forkJoin())).toEqual([])
  })

  it('rejects duplicate and empty task ids in any mode', () => {
    expect(validatePlanGraph(plan([task('A'), task('A')], null))).toContain('task id A is used more than once')
    expect(validatePlanGraph(plan([task('')]))).toContain('every task needs a non-empty id')
  })

  it('keeps depends_on and optional out of legacy plans', () => {
    const errors = validatePlanGraph(plan([task('A'), task('B', { depends_on: ['A'] })], null))
    expect(errors.join()).toMatch(/B: depends_on, optional and kind need "execution": "dag"/)
    expect(validatePlanGraph(plan([task('A', { optional: true })], 'sequential')).length).toBe(1)
  })

  it('rejects an unknown execution mode', () => {
    expect(validatePlanGraph({ ...plan([task('A')]), execution: 'parallel' as never }).join()).toMatch(/execution must be/)
  })

  it('rejects missing, duplicate and self edges', () => {
    expect(validatePlanGraph(plan([task('A', { depends_on: ['Z'] })]))).toEqual(['A depends on Z, which is not a task in this plan'])
    expect(validatePlanGraph(plan([task('A'), task('B', { depends_on: ['A', { task: 'A' }] })])))
      .toEqual(['B lists A in depends_on more than once'])
    expect(validatePlanGraph(plan([task('A', { depends_on: ['A'] })]))).toEqual(['A depends on itself'])
  })

  it('names a cycle', () => {
    const errors = validatePlanGraph(plan([
      task('A', { depends_on: ['C'] }), task('B', { depends_on: ['A'] }), task('C', { depends_on: ['B'] }),
    ]))
    expect(errors).toEqual(['depends_on has a cycle: A -> B -> C -> A'])
  })

  it('allows accept_skipped only on an edge to an optional task', () => {
    expect(validatePlanGraph(plan([task('A'), task('B', { depends_on: [{ task: 'A', accept_skipped: true }] })])))
      .toEqual(['B accepts a skipped A, but A is required and can never be skipped'])
    expect(validatePlanGraph(plan([task('A', { optional: true }), task('B', { depends_on: [{ task: 'A', accept_skipped: true }] })])))
      .toEqual([])
  })

  it('requires an order between tasks that share a production or test file', () => {
    const shared = plan([
      task('IFACE'),
      task('A', { depends_on: ['IFACE'], files: ['src/shared.ts'] }),
      task('B', { depends_on: ['IFACE'], files: ['src/shared.ts'] }),
    ])
    expect(validatePlanGraph(shared)).toEqual([
      'A and B both touch src/shared.ts but neither depends on the other; add depends_on so they never run at the same time',
    ])
    const sharedTest = plan([task('A', { test: 'tests/all.test.ts' }), task('B', { test: 'tests/all.test.ts' })])
    expect(validatePlanGraph(sharedTest).join()).toMatch(/A and B both touch tests\/all.test.ts/)
  })

  it('accepts shared files when the tasks are ordered, even through another task', () => {
    expect(validatePlanGraph(plan([
      task('A', { files: ['src/shared.ts'] }),
      task('M', { depends_on: ['A'] }),
      task('B', { depends_on: ['M'], files: ['src/shared.ts'] }),
    ]))).toEqual([])
  })

  it('only lets an optional task in a graph plan be skipped', () => {
    expect(validatePlanGraph(plan([task('A', { status: 'skipped' })])).join()).toMatch(/A is skipped, but only an optional task/)
    expect(validatePlanGraph(plan([task('A', { status: 'skipped' })], null)).join()).toMatch(/A is skipped/)
  })
})

describe('graphContract', () => {
  it('is undefined for a legacy plan so its contract hash does not change', () => {
    expect(graphContract(plan([task('A'), task('B')], null))).toBeUndefined()
  })

  it('binds the mode, normalized edges and optional flags of a graph plan', () => {
    const p = plan([task('A', { optional: true }), task('B', { depends_on: [{ task: 'A', accept_skipped: true }] })])
    expect(graphContract(p)).toEqual({ execution: 'dag', tasks: [
      { id: 'A', depends_on: [], optional: true },
      { id: 'B', depends_on: [{ task: 'A', accept_skipped: true }], optional: false },
    ] })
    const strict = plan([task('A', { optional: true }), task('B', { depends_on: ['A'] })])
    expect(JSON.stringify(graphContract(strict))).not.toBe(JSON.stringify(graphContract(p)))
  })
})

describe('nextTask', () => {
  const run = (p: PlanJson, outcomes: Record<string, TaskOutcome>) => nextTask(p, t => outcomes[t.id])
  const id = (r: ReturnType<typeof nextTask>) => (r.kind === 'task' ? r.task.id : r.kind)

  it('opens both branches after their common predecessor and joins only after both', () => {
    const p = forkJoin()
    expect(id(run(p, {}))).toBe('IFACE')
    expect(id(run(p, { IFACE: 'done' }))).toBe('A')
    expect(id(run(p, { IFACE: 'done', A: 'done' }))).toBe('B')
    expect(id(run(p, { IFACE: 'done', B: 'done' }))).toBe('A')
    expect(id(run(p, { IFACE: 'done', A: 'done', B: 'done' }))).toBe('JOIN')
    expect(id(run(p, { IFACE: 'done', A: 'done', B: 'done', JOIN: 'done' }))).toBe('complete')
  })

  it('resumes a started task before picking a new ready one', () => {
    expect(id(run(forkJoin(), { IFACE: 'done', B: 'started' }))).toBe('B')
  })

  it('satisfies an accept_skipped edge with a skip, but blocks a strict edge and names it', () => {
    const p = plan([
      task('OPT', { optional: true }),
      task('SOFT', { depends_on: [{ task: 'OPT', accept_skipped: true }] }),
      task('HARD', { depends_on: ['OPT'] }),
    ])
    expect(id(run(p, { OPT: 'skipped' }))).toBe('SOFT')
    expect(run(p, { OPT: 'skipped', SOFT: 'done' })).toEqual({ kind: 'blocked',
      reasons: ['HARD waits on OPT (skipped; the edge does not accept a skip)'] })
  })

  it('keeps legacy order: the first task not done, regardless of edges', () => {
    const legacy = plan([task('A'), task('B')], null)
    expect(id(run(legacy, {}))).toBe('A')
    expect(id(run(legacy, { A: 'done' }))).toBe('B')
  })
})

describe('planWaves and planBytesBeforeSkips', () => {
  it('groups tasks that could run together', () => {
    expect(planWaves(forkJoin())).toEqual([['IFACE'], ['A', 'B'], ['JOIN']])
    expect(planWaves(plan([task('A'), task('B')], null))).toEqual([['A'], ['B']])
  })

  it('restores the approved bytes of a plan whose optional tasks were skipped', () => {
    const p = plan([task('A', { optional: true }), task('B')])
    const approved = JSON.stringify(p, null, 2) + '\n'
    p.tasks[0].status = 'skipped'
    p.tasks[0].skip = { reason: 'r', at: 't', plan_contract_sha256: 'x', plan_verdict_sha256: 'y' }
    expect(planBytesBeforeSkips(p)).toBe(approved)
  })
})

describe('join tasks (#17 slice 2)', () => {
  it('accepts a join that depends on the tasks it brings together', () => {
    const p = forkJoin(); p.tasks[3].kind = 'join'
    expect(validatePlanGraph(p)).toEqual([])
  })

  it('rejects an unknown kind, a join with no predecessors, an optional join, and kind in a legacy plan', () => {
    expect(validatePlanGraph(plan([task('A', { kind: 'merge' as never })])).join()).toMatch(/A: kind must be "join"/)
    expect(validatePlanGraph(plan([task('A', { kind: 'join' })])).join()).toMatch(/A is a join but depends on nothing/)
    expect(validatePlanGraph(plan([task('A'), task('J', { kind: 'join', depends_on: ['A'], optional: true })])).join())
      .toMatch(/J is a join and cannot be optional/)
    expect(validatePlanGraph(plan([task('A'), task('J', { kind: 'join' })], null)).join()).toMatch(/kind need "execution": "dag"/)
  })

  it('binds kind into the graph contract only where it is set', () => {
    const before = JSON.stringify(graphContract(forkJoin()))
    expect(before).not.toContain('kind')
    const p = forkJoin(); p.tasks[3].kind = 'join'
    expect(JSON.stringify(graphContract(p))).not.toBe(before)
  })
})
