export const LIFECYCLE = [
  'intent', 'plan', 'branch', 'apply',
  'gate-code', 'verify', 'finish', 'archive', 'learn'
] as const

export type Phase = typeof LIFECYCLE[number]
/** Every verdict orca records or reads back, in increasing severity. The single source for verdict lists. */
export const GATE_VERDICTS = ['PASS', 'PASS_WITH_WARNINGS', 'REVISE', 'REQUEST_REVIEWERS', 'BLOCK'] as const
export type GateVerdict = typeof GATE_VERDICTS[number]

/**
 * REQUEST_REVIEWERS (score 30-49) is not a stop and not a wait for a human: the work is done as far
 * as the author can judge, and independent reviewers are asked to check it. The next action is the
 * same as for finished code: commit, push and open or update the pull request; the push is what
 * requests review. It never turns into PASS, SHIP or permission to merge.
 */
export const REQUEST_REVIEWERS_NEXT_ACTION = 'commit, push and open or update the pull request; the push requests review from the reviewers on the PR'

/** Escalation names older seal-gate builds and stored verdict files still use; input only. */
export const LEGACY_ESCALATIONS = ['ESCALATE_TO_HUMAN', 'ESCALATE_TO_REVIEWER'] as const
/** Reads the old escalation names as the new one at every point a verdict enters orca; anything else is unchanged. */
export function normalizeGateVerdict<T extends string | undefined>(value: T): T | 'REQUEST_REVIEWERS' {
  return (LEGACY_ESCALATIONS as readonly unknown[]).includes(value) ? 'REQUEST_REVIEWERS' : value
}

export interface ArtifactRef {
  path?: string
  sha256: string
  type?: string
  approval?: string
}

export interface AuthorizedExit {
  type: 'human_signoff' | 'tool'
  marker: string
  by?: string
  at?: string
}

export interface PhaseEntry {
  status: 'pending' | 'in_progress' | 'complete' | 'stale'
  completed_at?: string
  consumed: ArtifactRef[]
  produced: ArtifactRef[]
  authorized_exit_by?: AuthorizedExit | null
}

export interface VerdictEntry {
  verdict: GateVerdict
  bound_diff_sha256: string
  evidence_bound: {
    test_log_sha256?: string | null
    /** Identity of every test-command record bound into test_log_sha256, in canonical order. */
    test_records?: Array<{ command: string; exit_code: number | null; output_bytes: number; output_sha256: string }>
    build_log_sha256?: string | null
  }
}

export interface PhaseJson {
  schema_version: '1.3'
  change_id: string
  invariants: {
    require_artifact_hashes: true
    require_provenance_chain: true
    require_verdict_before_finish: true
  }
  current_phase: Phase
  lifecycle: typeof LIFECYCLE
  phases: Record<Phase, PhaseEntry>
  gate_code_verdict?: VerdictEntry
}

export interface EvidenceReference {
  type: 'command' | 'file' | 'log'
  command?: string
  exit_code?: number
  output?: string
  file?: string
  content?: string
}

export interface SelfCheckArtifact {
  claims: string[]
  evidence: EvidenceReference[]
  known_limitations: string[]
  unresolved_assumptions: string[]
}

export interface TaskArtifact {
  path: string
  sha256: string | null
}

export interface DebugRefCost {
  refuted_cycles: number
  escalated: boolean
}

export interface DebugRef {
  session: string
  resolved_by_cycle: string
  root_cause: string
  cost: DebugRefCost
}

export type TaskStatus = 'pending' | 'in_progress' | 'complete' | 'skipped'

/** A predecessor in a graph plan; a bare id is a strict edge (the predecessor's gate must pass). */
export type PlanDependency = string | { task: string; accept_skipped?: boolean }

export interface TaskSkip {
  reason: string
  at: string
  plan_contract_sha256: string
  plan_verdict_sha256: string
}

export interface PlanTask {
  id: string
  status: TaskStatus
  behavior: string
  acceptance: string
  files: string[]
  test: string
  consumes: TaskArtifact[]
  produces: TaskArtifact[]
  debug_ref?: DebugRef
  assertion?: string
  red?: import('../verify/execution.js').ExecutionReceipt
  green?: import('../verify/execution.js').ExecutionReceipt
  /** Graph plans only (`execution: "dag"`): predecessors that must finish first. */
  depends_on?: PlanDependency[]
  /** Graph plans only: an optional task may be skipped with `orca task skip`. */
  optional?: boolean
  /** Graph plans only: a join task also runs the project's full suite (loop.config.json `suite`) before its gate. */
  kind?: 'join'
  skip?: TaskSkip
}

export interface PlanTraceRef {
  target: string
  status: 'RESOLVED' | 'PENDING'
  resolved_by?: string
  resolved_at?: string
}

export interface PlanEscalation {
  max_improvement_iterations: number
}

export interface PlanJson {
  schema_version: '1.0'
  change_id: string
  /** `dag` turns on depends_on/optional (docs/task-graph.md); absent means sequential. */
  execution?: 'sequential' | 'dag'
  traces_to: PlanTraceRef
  tasks: PlanTask[]
  escalation: PlanEscalation
}
