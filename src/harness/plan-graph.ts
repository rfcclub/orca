import type { PlanJson, PlanTask } from './types.js'

/**
 * Task graphs for plan.json (#17). A plan opts in with `"execution": "dag"`; legacy plans keep
 * their sequential order. See docs/task-graph.md.
 */
export interface PlanEdge { task: string; accept_skipped: boolean }

export type TaskOutcome = 'done' | 'skipped' | 'started' | undefined

export function isDagPlan(plan: Pick<PlanJson, 'execution'>): boolean {
  return plan.execution === 'dag'
}

export function taskEdges(task: PlanTask): PlanEdge[] {
  return (task.depends_on ?? []).map(edge => typeof edge === 'string'
    ? { task: edge, accept_skipped: false }
    : { task: edge.task, accept_skipped: edge.accept_skipped === true })
}

function scope(task: PlanTask): string[] {
  return [...(task.files ?? []), ...(task.test ? [task.test] : [])]
}

/** Every problem with the plan's graph, empty when it is valid. Legacy plans only get the ID checks. */
export function validatePlanGraph(plan: PlanJson): string[] {
  const errors: string[] = []
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  const ids = new Set<string>()
  for (const task of tasks) {
    if (typeof task.id !== 'string' || !task.id) errors.push('every task needs a non-empty id')
    else if (ids.has(task.id)) errors.push(`task id ${task.id} is used more than once`)
    else ids.add(task.id)
  }
  for (const task of tasks) {
    if (task.status === 'skipped' && (!isDagPlan(plan) || task.optional !== true)) {
      errors.push(`${task.id} is skipped, but only an optional task in a graph plan can be skipped`)
    }
  }
  if (plan.execution !== undefined && plan.execution !== 'sequential' && plan.execution !== 'dag') {
    errors.push(`execution must be "sequential" or "dag", not ${JSON.stringify(plan.execution)}`)
    return errors
  }
  if (!isDagPlan(plan)) {
    for (const task of tasks) {
      if (task.depends_on !== undefined || task.optional !== undefined || task.kind !== undefined) {
        errors.push(`${task.id}: depends_on, optional and kind need "execution": "dag" at the top of plan.json`)
      }
    }
    return errors
  }

  const byId = new Map(tasks.map(t => [t.id, t]))
  const successors = new Map<string, string[]>(tasks.map(t => [t.id, []]))
  for (const task of tasks) {
    if (task.optional !== undefined && typeof task.optional !== 'boolean') errors.push(`${task.id}: optional must be true or false`)
    if (task.kind !== undefined) {
      if (task.kind !== 'join') errors.push(`${task.id}: kind must be "join", not ${JSON.stringify(task.kind)}`)
      else {
        if (!Array.isArray(task.depends_on) || task.depends_on.length === 0) errors.push(`${task.id} is a join but depends on nothing; a join runs after the tasks it brings together`)
        if (task.optional === true) errors.push(`${task.id} is a join and cannot be optional; skipping it would skip the full suite`)
      }
    }
    if (task.depends_on !== undefined && !Array.isArray(task.depends_on)) {
      errors.push(`${task.id}: depends_on must be a list`)
      continue
    }
    const seen = new Set<string>()
    for (const raw of task.depends_on ?? []) {
      const edge = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.task : undefined
      if (typeof edge !== 'string' || !edge) { errors.push(`${task.id}: every depends_on entry needs a task id`); continue }
      if (typeof raw === 'object' && raw.accept_skipped !== undefined && typeof raw.accept_skipped !== 'boolean') {
        errors.push(`${task.id}: accept_skipped on the edge to ${edge} must be true or false`)
      }
      if (edge === task.id) { errors.push(`${task.id} depends on itself`); continue }
      if (seen.has(edge)) { errors.push(`${task.id} lists ${edge} in depends_on more than once`); continue }
      seen.add(edge)
      const predecessor = byId.get(edge)
      if (!predecessor) { errors.push(`${task.id} depends on ${edge}, which is not a task in this plan`); continue }
      if (typeof raw === 'object' && raw.accept_skipped === true && predecessor.optional !== true) {
        errors.push(`${task.id} accepts a skipped ${edge}, but ${edge} is required and can never be skipped`)
      }
      successors.get(edge)!.push(task.id)
    }
  }
  if (errors.length) return errors

  const cycle = findCycle(tasks.map(t => t.id), successors)
  if (cycle) return [`depends_on has a cycle: ${cycle.join(' -> ')}`]

  // Two tasks may only touch the same file when one runs after the other.
  const reach = reachability(tasks.map(t => t.id), successors)
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i], b = tasks[j]
      if (reach.get(a.id)!.has(b.id) || reach.get(b.id)!.has(a.id)) continue
      const shared = scope(a).filter(path => scope(b).includes(path))
      if (shared.length) {
        errors.push(`${a.id} and ${b.id} both touch ${shared.join(', ')} but neither depends on the other; ` +
          'add depends_on so they never run at the same time')
      }
    }
  }
  return errors
}

function findCycle(ids: string[], successors: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, 'open' | 'closed'>()
  const path: string[] = []
  const visit = (id: string): string[] | undefined => {
    state.set(id, 'open'); path.push(id)
    for (const next of successors.get(id) ?? []) {
      if (state.get(next) === 'open') return [...path.slice(path.indexOf(next)), next]
      if (!state.has(next)) { const found = visit(next); if (found) return found }
    }
    state.set(id, 'closed'); path.pop()
    return undefined
  }
  for (const id of ids) {
    if (!state.has(id)) { const found = visit(id); if (found) return found }
  }
  return undefined
}

function reachability(ids: string[], successors: Map<string, string[]>): Map<string, Set<string>> {
  const reach = new Map<string, Set<string>>()
  const walk = (id: string): Set<string> => {
    const known = reach.get(id)
    if (known) return known
    const out = new Set<string>()
    reach.set(id, out)
    for (const next of successors.get(id) ?? []) { out.add(next); for (const r of walk(next)) out.add(r) }
    return out
  }
  for (const id of ids) walk(id)
  return reach
}

/** The graph part of the approved plan contract; undefined for legacy plans so their hash is unchanged. */
export function graphContract(plan: PlanJson): unknown {
  if (plan.execution === undefined && plan.tasks.every(t => t.depends_on === undefined && t.optional === undefined && t.kind === undefined)) return undefined
  return {
    execution: plan.execution ?? 'sequential',
    // kind is bound only where set, so graph plans approved before joins existed keep their hash.
    tasks: plan.tasks.map(t => ({ id: t.id, depends_on: taskEdges(t), optional: t.optional === true, ...(t.kind ? { kind: t.kind } : {}) })),
  }
}

export type NextTask =
  | { kind: 'task'; task: PlanTask }
  | { kind: 'complete' }
  | { kind: 'blocked'; reasons: string[] }

/**
 * Pick the next task to drive. Legacy plans: the first task not done. Graph plans: a started task
 * first (resume), otherwise the first ready task in plan order.
 */
export function nextTask(plan: PlanJson, outcome: (task: PlanTask) => TaskOutcome): NextTask {
  const open = plan.tasks.filter(t => { const o = outcome(t); return o !== 'done' && o !== 'skipped' })
  if (!open.length) return { kind: 'complete' }
  if (!isDagPlan(plan)) return { kind: 'task', task: open[0] }
  const started = open.find(t => outcome(t) === 'started')
  if (started) return { kind: 'task', task: started }
  const byId = new Map(plan.tasks.map(t => [t.id, t]))
  const reasons: string[] = []
  for (const task of open) {
    const waiting = taskEdges(task).flatMap(edge => {
      const state = outcome(byId.get(edge.task)!)
      if (state === 'done' || (state === 'skipped' && edge.accept_skipped)) return []
      if (state === 'skipped') return [`${task.id} waits on ${edge.task} (skipped; the edge does not accept a skip)`]
      return [`${task.id} waits on ${edge.task}`]
    })
    if (!waiting.length) return { kind: 'task', task }
    reasons.push(...waiting)
  }
  return { kind: 'blocked', reasons }
}

/**
 * Open tasks of a graph plan whose predecessors are all done (or skipped across an accepting edge),
 * in plan order: the tasks that may run at the same time now. Started tasks are included. Empty for a
 * legacy plan, which always runs in order.
 */
export function readyTasks(plan: PlanJson, outcome: (task: PlanTask) => TaskOutcome): PlanTask[] {
  if (!isDagPlan(plan)) return []
  const byId = new Map(plan.tasks.map(t => [t.id, t]))
  return plan.tasks.filter(task => {
    const own = outcome(task)
    if (own === 'done' || own === 'skipped') return false
    return taskEdges(task).every(edge => {
      const state = outcome(byId.get(edge.task)!)
      return state === 'done' || (state === 'skipped' && edge.accept_skipped)
    })
  })
}

/** Groups of tasks that could run at the same time, in order: each wave depends only on earlier waves. */
export function planWaves(plan: PlanJson): string[][] {
  if (!isDagPlan(plan)) return plan.tasks.map(t => [t.id])
  const level = new Map<string, number>()
  const byId = new Map(plan.tasks.map(t => [t.id, t]))
  const depth = (task: PlanTask, trail: Set<string>): number => {
    const known = level.get(task.id)
    if (known !== undefined) return known
    if (trail.has(task.id)) throw new Error('depends_on has a cycle')
    trail.add(task.id)
    const d = Math.max(-1, ...taskEdges(task).map(e => depth(byId.get(e.task)!, trail))) + 1
    trail.delete(task.id)
    level.set(task.id, d)
    return d
  }
  const waves: string[][] = []
  for (const task of plan.tasks) { const d = depth(task, new Set()); (waves[d] ??= []).push(task.id) }
  return waves
}

/**
 * plan.json as it was approved, before any `orca task skip`: skipped tasks go back to pending and lose
 * their skip record, in the writePlanJson layout. A skip changes only those fields, so this lets the
 * plan verdict's byte binding survive skips made before the loop first ran.
 */
export function planBytesBeforeSkips(plan: PlanJson): string {
  const copy = JSON.parse(JSON.stringify(plan)) as PlanJson
  for (const task of copy.tasks) {
    if (task.status === 'skipped' && task.skip) { task.status = 'pending'; delete task.skip }
  }
  return JSON.stringify(copy, null, 2) + '\n'
}
