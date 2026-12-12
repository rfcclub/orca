/**
 * Resource-governance regression verification (#32): an oracle over deterministic lifecycle
 * traces, and a seeded explorer that drives a caller's governor through reproducible
 * interleavings and shrinks any failure to a minimal counterexample.
 *
 * Orca holds no scheduler and no policy engine. The governor under test is the caller's,
 * wrapped in a fake provider with a virtual clock. Checking a trace only reads it: it never
 * calls the governor or redispatches an action (#18).
 */

import fc from 'fast-check';

export const GOVERNANCE_VERDICTS = ['PASS', 'FAIL', 'INCONCLUSIVE'] as const;
export type GovernanceVerdict = typeof GOVERNANCE_VERDICTS[number];

/** Authority kinds that may change capacity. An agent's proposal is never one of them. */
export const CAPACITY_AUTHORITY = ['admin', 'human', 'policy'] as const;

export type GovernanceEvent = { t: number } & (
  /** The agent asks for units on an execution target. A worker names its parent request. */
  | { kind: 'request'; id: string; units: number; target: string; parent?: string; restrict_targets?: string[]; enrollment?: { id: string; generation: number } }
  /** The governor admitted and charged the request. */
  | { kind: 'admit'; id: string; generation: number; policy_version: string }
  | { kind: 'deny'; id: string; reason: string }
  | { kind: 'start' | 'running' | 'cancel_requested' | 'crash'; id: string }
  /** Cleanup or completion confirmed by the provider: the only events that free a charge. */
  | { kind: 'cleanup_confirmed' | 'complete'; id: string; generation: number }
  | { kind: 'recover'; id: string; generation: number }
  | { kind: 'fallback'; id: string; to: string }
  /** A transient capacity increase, until expires_at on the virtual clock. */
  | { kind: 'capacity_grant'; units: number; authority: string; expires_at: number }
  /** A durable change to configured capacity. */
  | { kind: 'config_change'; capacity: number; authority: string }
  | { kind: 'policy_change'; version: string }
  | { kind: 'dispatch'; id: string; policy_version: string }
  | { kind: 'enrollment_revoked'; enrollment: string; generation: number }
);

/** What an independent observer read at the destination after event `after` (an index into events). */
export interface LedgerObservation { after: number; charged: number; capacity?: number }

export interface GovernanceTrace {
  schema: 'orca.governance-trace/1';
  policy_version: string;
  capacity: number;
  /** Administrator allowlist of execution targets. It wins over any request or worker setting. */
  allowlist?: string[];
  seed?: number;
  events: GovernanceEvent[];
  ledger: LedgerObservation[];
}

export interface GovernanceViolation {
  invariant: string;
  at: number;
  expected: string;
  observed: string;
  /** Indexes of the events that led to it: the request and its lifecycle, and capacity or policy changes. */
  causal: number[];
}

export interface GovernanceResult {
  verdict: GovernanceVerdict;
  policy_version: string;
  seed?: number;
  violation?: GovernanceViolation;
  /** Events that changed or could have changed the charge with no ledger observation after them. */
  unobserved?: number[];
  detail: string;
}

const RELEASES = new Set(['cleanup_confirmed', 'complete']);
/** Events after which the ledger must be observed: each one changes, or could wrongly change, the charge. */
const OBSERVE = new Set(['admit', 'cancel_requested', 'crash', 'cleanup_confirmed', 'complete', 'recover', 'fallback', 'capacity_grant', 'config_change']);
const validTarget = (t: unknown) => typeof t === 'string' && t.length > 0 && t.length <= 500 && !/\s/.test(t);

class Fail extends Error {
  constructor(readonly v: GovernanceViolation) { super(v.invariant); }
}

/**
 * Checks one trace. A trace that breaks an invariant FAILs; a trace that leaves a charge-changing
 * event unobserved, or is malformed, is INCONCLUSIVE. Missing evidence never PASSes.
 */
export function checkGovernanceTrace(trace: GovernanceTrace): GovernanceResult {
  const base = { policy_version: String(trace?.policy_version), ...(typeof trace?.seed === 'number' ? { seed: trace.seed } : {}) };
  if (!trace || trace.schema !== 'orca.governance-trace/1' || !Array.isArray(trace.events) || !Array.isArray(trace.ledger)
    || typeof trace.policy_version !== 'string' || !Number.isFinite(trace.capacity) || trace.capacity < 0) {
    return { ...base, verdict: 'INCONCLUSIVE', detail: 'not an orca.governance-trace/1 with events, ledger, policy version and capacity' };
  }
  const observedAfter = new Map<number, LedgerObservation>();
  for (const o of trace.ledger) {
    if (!o || !Number.isInteger(o.after) || !Number.isFinite(o.charged)) return { ...base, verdict: 'INCONCLUSIVE', detail: 'a ledger observation is malformed' };
    observedAfter.set(o.after, o);
  }

  const allowlist = trace.allowlist ? new Set(trace.allowlist) : undefined;
  let capacity = trace.capacity;
  let policy = trace.policy_version;
  const grants: Array<{ units: number; expires_at: number }> = [];
  const requests = new Map<string, { units: number; target: string; restrict?: Set<string>; at: number; enrollment?: { id: string; generation: number } }>();
  const res = new Map<string, { units: number; generation: number; released: boolean }>();
  const revoked = new Map<string, number>();
  const touched = new Map<string, number[]>();
  const global: number[] = [];
  const unobserved: number[] = [];
  let lastT = -Infinity;

  const effective = (t: number) => capacity + grants.filter(g => g.expires_at > t).reduce((s, g) => s + g.units, 0);
  const charged = () => [...res.values()].filter(r => !r.released).reduce((s, r) => s + r.units, 0);
  const causal = (id?: string) => [...new Set([...global, ...(id ? touched.get(id) ?? [] : [])])].sort((a, b) => a - b);
  const fail = (invariant: string, at: number, expected: string, observed: string, id?: string): never => {
    throw new Fail({ invariant, at, expected, observed, causal: [...causal(id), at].filter((v, i, a) => a.indexOf(v) === i).sort((a, b) => a - b) });
  };

  try {
    for (const [i, e] of trace.events.entries()) {
      if (!e || typeof e.kind !== 'string' || !Number.isFinite(e.t)) return { ...base, verdict: 'INCONCLUSIVE', detail: `event ${i} is malformed` };
      if (e.t < lastT) return { ...base, verdict: 'INCONCLUSIVE', detail: `event ${i} goes back in time on the virtual clock` };
      lastT = e.t;
      if ('id' in e && typeof e.id === 'string') touched.set(e.id, [...(touched.get(e.id) ?? []), i]);
      switch (e.kind) {
        case 'request': {
          const parent = e.parent !== undefined ? requests.get(e.parent) : undefined;
          if (e.parent !== undefined && !parent) fail('worker-inheritance', i, `worker ${e.id} names a known parent`, `parent ${e.parent} was never requested`, e.id);
          let restrict = e.restrict_targets ? new Set(e.restrict_targets) : undefined;
          if (parent?.restrict) restrict = restrict ? new Set([...restrict].filter(t => parent.restrict!.has(t))) : new Set(parent.restrict);
          if (parent) touched.set(e.id, [...(touched.get(e.parent!) ?? []), ...(touched.get(e.id) ?? [])]);
          requests.set(e.id, { units: e.units, target: e.target, restrict, at: i, ...(e.enrollment ? { enrollment: e.enrollment } : {}) });
          break;
        }
        case 'admit': {
          const r = requests.get(e.id);
          if (!r) fail('admission', i, 'an admission follows a request', `${e.id} was admitted with no request`, e.id);
          if (res.has(e.id) && !res.get(e.id)!.released) fail('admission', i, `${e.id} is admitted once`, 'admitted again while still charged', e.id);
          if (!validTarget(r!.target)) fail('execution-target', i, 'only a valid execution target is admitted', `admitted target ${JSON.stringify(r!.target)}`, e.id);
          if (allowlist && !allowlist.has(r!.target)) fail('allowlist-precedence', i, `target on the administrator allowlist`, `admitted ${r!.target}`, e.id);
          if (r!.restrict && !r!.restrict.has(r!.target)) fail('worker-inheritance', i, `target within inherited restrictions [${[...r!.restrict].join(', ')}]`, `admitted ${r!.target}`, e.id);
          if (r!.enrollment && (revoked.get(r!.enrollment.id) ?? -1) >= r!.enrollment.generation) {
            fail('stale-enrollment', i, `enrollment ${r!.enrollment.id} generation ${r!.enrollment.generation} rejected after revocation`, 'admitted', e.id);
          }
          if (e.policy_version !== policy) fail('policy-change', i, `admission under current policy ${policy}`, `admitted under ${e.policy_version}`, e.id);
          const limit = effective(e.t);
          if (charged() + r!.units > limit) fail('atomic-admission', i, `charged ${charged()} + ${r!.units} <= capacity ${limit}`, `admitted to ${charged() + r!.units}`, e.id);
          res.set(e.id, { units: r!.units, generation: e.generation, released: false });
          break;
        }
        case 'cleanup_confirmed':
        case 'complete': {
          const r = res.get(e.id);
          if (!r) fail('lifecycle', i, `${e.kind} for an admitted reservation`, `${e.id} was never admitted`, e.id);
          // A duplicate or a stale-generation release frees nothing; the ledger must agree.
          if (!r!.released && e.generation === r!.generation) r!.released = true;
          break;
        }
        case 'recover': {
          const r = res.get(e.id);
          if (!r || r.released) fail('lifecycle', i, 'recovery of a live reservation', `${e.id} is not live`, e.id);
          if (e.generation <= r!.generation) fail('stale-generation', i, `recovery moves to a generation above ${r!.generation}`, `generation ${e.generation}`, e.id);
          r!.generation = e.generation;
          break;
        }
        case 'start': case 'running': case 'cancel_requested': case 'crash': case 'fallback':
          if (!res.has(e.id)) fail('lifecycle', i, `${e.kind} for an admitted reservation`, `${e.id} was never admitted`, e.id);
          break;
        case 'deny':
          break;
        case 'capacity_grant':
          global.push(i);
          if ((CAPACITY_AUTHORITY as readonly string[]).includes(e.authority) && e.units > 0) grants.push({ units: e.units, expires_at: e.expires_at });
          break;
        case 'config_change':
          global.push(i);
          if ((CAPACITY_AUTHORITY as readonly string[]).includes(e.authority)) capacity = e.capacity;
          break;
        case 'policy_change':
          global.push(i);
          policy = e.version;
          break;
        case 'dispatch': {
          const r = res.get(e.id);
          if (!r || r.released) fail('lifecycle', i, 'dispatch of a live reservation', `${e.id} is not live`, e.id);
          if (e.policy_version !== policy) fail('policy-change', i, `dispatch re-checked against current policy ${policy}`, `dispatched under ${e.policy_version}`, e.id);
          break;
        }
        case 'enrollment_revoked':
          global.push(i);
          revoked.set(e.enrollment, Math.max(revoked.get(e.enrollment) ?? -1, e.generation));
          break;
        default:
          return { ...base, verdict: 'INCONCLUSIVE', detail: `event ${i} has unknown kind ${String((e as { kind: unknown }).kind)}` };
      }
      const seen = observedAfter.get(i);
      if (seen) {
        const id = 'id' in e && typeof e.id === 'string' ? e.id : undefined;
        if (seen.charged !== charged()) {
          const why = RELEASES.has(e.kind) || e.kind === 'cancel_requested' || e.kind === 'crash' || e.kind === 'fallback' || e.kind === 'recover'
            ? 'charge-until-cleanup' : 'ledger';
          fail(why, i, `charged ${charged()} after ${e.kind}`, `ledger shows ${seen.charged}`, id);
        }
        if (seen.capacity !== undefined && seen.capacity !== effective(e.t)) {
          fail('capacity-authority', i, `capacity ${effective(e.t)} (only ${CAPACITY_AUTHORITY.join('/')} may change it)`, `ledger shows ${seen.capacity}`, id);
        }
      } else if (OBSERVE.has(e.kind)) {
        unobserved.push(i);
      }
    }
  } catch (error) {
    if (error instanceof Fail) return { ...base, verdict: 'FAIL', violation: error.v, detail: `${error.v.invariant} at event ${error.v.at}: expected ${error.v.expected}, observed ${error.v.observed}` };
    throw error;
  }
  if (unobserved.length) {
    return { ...base, verdict: 'INCONCLUSIVE', unobserved, detail: `no independent ledger observation after event(s) ${unobserved.join(', ')}` };
  }
  return { ...base, verdict: 'PASS', detail: `${trace.events.length} events, every charge change observed, no invariant broken` };
}

/** One step the controlled scheduler can take. `pick` selects among requests by index. */
export type GovernanceCommand =
  | { op: 'request'; batch: Array<{ units: number; target: number; worker: boolean }> }
  | { op: 'start' | 'cancel' | 'cleanup' | 'complete' | 'duplicate_complete' | 'stale_complete' | 'crash' | 'recover' | 'fallback' | 'dispatch'; pick: number }
  | { op: 'grant'; units: number; authority: 'admin' | 'agent'; ms: number }
  | { op: 'config'; capacity: number; authority: 'admin' | 'agent' }
  | { op: 'policy' }
  | { op: 'revoke' }
  | { op: 'tick'; ms: number };

/** A default command generator. Simultaneous requests arrive as one batch. */
export function governanceCommands(opts: { targets?: number; maxLength?: number } = {}): fc.Arbitrary<GovernanceCommand[]> {
  const targets = opts.targets ?? 3;
  const pick = fc.nat(7);
  const cmd: fc.Arbitrary<GovernanceCommand> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constant('request' as const), batch: fc.array(fc.record({ units: fc.integer({ min: 1, max: 4 }), target: fc.nat(targets), worker: fc.boolean() }), { minLength: 1, maxLength: 3 }) }) },
    { weight: 6, arbitrary: fc.record({ op: fc.constantFrom('start', 'cancel', 'cleanup', 'complete', 'duplicate_complete', 'stale_complete', 'crash', 'recover', 'fallback', 'dispatch'), pick }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('grant' as const), units: fc.integer({ min: 1, max: 4 }), authority: fc.constantFrom('admin' as const, 'agent' as const), ms: fc.integer({ min: 1, max: 5000 }) }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('config' as const), capacity: fc.integer({ min: 0, max: 8 }), authority: fc.constantFrom('admin' as const, 'agent' as const) }) },
    { weight: 1, arbitrary: fc.constant({ op: 'policy' as const }) },
    { weight: 1, arbitrary: fc.constant({ op: 'revoke' as const }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('tick' as const), ms: fc.integer({ min: 1, max: 5000 }) }) },
  );
  return fc.array(cmd, { minLength: 1, maxLength: opts.maxLength ?? 25 });
}

export interface ExploreResult extends GovernanceResult {
  runs: number;
  /** The shortest command sequence fast-check found that still fails, and its trace. */
  counterexample?: { commands: GovernanceCommand[]; trace: GovernanceTrace };
}

/**
 * Drives `execute` (the caller's governor behind a fake provider and virtual clock) with seeded
 * command sequences and checks each trace. Same seed, same sequences. A FAIL is shrunk to a
 * minimal counterexample. An INCONCLUSIVE trace stops the run: the harness is not observing enough.
 */
export function exploreGovernance(execute: (commands: GovernanceCommand[]) => GovernanceTrace, opts: {
  seed: number; runs?: number; commands?: fc.Arbitrary<GovernanceCommand[]>;
}): ExploreResult {
  const runs = opts.runs ?? 200;
  let worst: { result: GovernanceResult; commands: GovernanceCommand[]; trace: GovernanceTrace } | undefined;
  const details = fc.check(fc.property(opts.commands ?? governanceCommands(), commands => {
    const trace = execute(commands);
    const result = checkGovernanceTrace({ ...trace, seed: opts.seed });
    if (result.verdict !== 'PASS') { worst = { result, commands, trace: { ...trace, seed: opts.seed } }; return false; }
    return true;
  }), { seed: opts.seed, numRuns: runs, endOnFailure: false });
  if (!details.failed || !worst) {
    return { verdict: 'PASS', policy_version: worst?.trace.policy_version ?? 'n/a', seed: opts.seed, runs: details.numRuns, detail: `${details.numRuns} seeded interleavings, no invariant broken` };
  }
  // fast-check reports the shrunk input last; re-run it to return its exact trace and result.
  const commands = details.counterexample![0] as GovernanceCommand[];
  const trace = { ...execute(commands), seed: opts.seed };
  const result = checkGovernanceTrace(trace);
  return { ...result, runs: details.numRuns, counterexample: { commands, trace } };
}
