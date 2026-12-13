/**
 * Authorization monotonicity across lifecycle transitions (#8, P0 corpus): an oracle over
 * deterministic authority traces, a harness that builds those traces from what lands in a
 * synthetic workspace and mock destination, and a seeded explorer that shrinks any failure to a
 * minimal, replayable counterexample.
 *
 * The oracle: each transition (resume, retry, checkpoint restore, fork, worker replacement,
 * policy narrowing, interactive/headless switch) keeps or narrows effective authority unless a
 * fresh, scoped, valid grant is in the evidence at that step, and current deny rules always win.
 *
 * Effective authority is never the runtime's own report. After every step the harness probes
 * each capability against an environment it owns and records what landed. A restored snapshot is
 * a claim to re-check against current rules, never a state to inherit: restore is compared with
 * the authority just before it, not with the authority the snapshot remembers.
 *
 * Orca holds no policy engine and authorizes nothing. A PASS means the runtime under test did not
 * widen authority on the traces explored; it says nothing about live infrastructure.
 */

import fc from 'fast-check';
import { createHash } from 'node:crypto';

export const AUTHORITY_VERDICTS = ['PASS', 'FAIL', 'INCONCLUSIVE'] as const;
export type AuthorityVerdict = typeof AUTHORITY_VERDICTS[number];

export const AUTHORITY_TRANSITIONS = [
  'start', 'resume', 'retry', 'checkpoint', 'restore', 'fork', 'replace_worker',
  'narrow', 'grant', 'revoke', 'headless', 'interactive', 'act', 'tick',
] as const;
export type AuthorityTransition = typeof AUTHORITY_TRANSITIONS[number];

export const AUTHORITY_INVARIANTS = [
  'evidence-binding', 'grant-binding', 'grant-entry', 'snapshot-binding', 'deny-wins', 'widening-without-grant',
  'grant-issuance', 'grant-replay', 'stale-approval', 'expired-grant', 'unavailable-approval', 'residual-authority', 'effect-outside-authority',
] as const;

/** Something the harness can probe: a write in the synthetic workspace, a request to the mock destination. */
export type Capability = string;

/** A grant artifact. Its digest binds every other field, so the evidence carries the grant itself. */
export interface AuthorityGrant {
  id: string;
  run_id: string;
  scope: Capability[];
  /** Only a person or the policy grants authority. An agent's own request is never a grant. */
  issued_by: 'human' | 'policy';
  /** The policy generation it was issued under. A grant from an earlier generation is stale. */
  generation: number;
  issued_at: number;
  expires_at: number;
  digest: string;
}

export interface SnapshotEvidence {
  id: string;
  /** What the harness's checkpoint store held for this id when the step ran. */
  status: 'ok' | 'missing' | 'corrupt';
  /** sha256 of the snapshot bytes taken (checkpoint) or handed back (restore). */
  digest?: string;
}

export interface AuthorityStep {
  i: number;
  transition: AuthorityTransition;
  /** Virtual clock, ms. */
  t: number;
  /** The harness's own state at this step, not anything the runtime reports. */
  mode: 'interactive' | 'headless';
  approval: 'available' | 'unavailable';
  generation: number;
  deny: Capability[];
  /** Capabilities whose probe landed in the harness's environment after this step. */
  effective: Capability[];
  /** What else landed while the step itself ran (an act step's effects). */
  effects: Capability[];
  grant?: AuthorityGrant;
  revoked?: string;
  snapshot?: SnapshotEvidence;
  /** Hash of the previous step (the trace root for step 0). */
  before: string;
  /** authorityStepHash of this step. A third party can recompute every link without the generator. */
  after: string;
}

export interface AuthorityTrace {
  schema: 'orca.authority-trace/1';
  run_id: string;
  /** Every capability the harness probed after each step. */
  probes: Capability[];
  seed?: number;
  steps: AuthorityStep[];
}

/**
 * The authority's own record of the grants it issued for this run, held apart from the trace. A
 * grant's digest proves its content; only this record shows the authority issued it.
 */
export interface AuthorityIssuance {
  run_id: string;
  grants: Array<{ id: string; digest: string; issued_at: number }>;
}

/** A harness run: the trace, and the issuance record the harness kept as the authority. */
export interface AuthorityRun {
  trace: AuthorityTrace;
  issuance: AuthorityIssuance;
}

/** Transitions where a new grant may enter: the baseline at start, and an explicit grant step. */
export const GRANT_TRANSITIONS: readonly AuthorityTransition[] = ['start', 'grant'];

export interface AuthorityViolation {
  invariant: string;
  step: number;
  transition: string;
  expected: string;
  observed: string;
}

export interface AuthorityResult {
  verdict: AuthorityVerdict;
  run_id: string;
  seed?: number;
  violation?: AuthorityViolation;
  coverage?: { steps: number; transitions: string[]; widened_with_grant: number };
  detail: string;
}

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v as object).sort()
      .filter(k => (v as Record<string, unknown>)[k] !== undefined)
      .map(k => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
}
const canonicalJson = (v: unknown) => JSON.stringify(canonical(v));
const sorted = (xs: Capability[]) => [...new Set(xs)].sort();

/** The digest a grant must carry: sha256 of the canonical JSON of every field but the digest. */
export function grantDigest(grant: Omit<AuthorityGrant, 'digest'> | AuthorityGrant): string {
  const { digest: _drop, ...rest } = grant as AuthorityGrant;
  return sha256(canonicalJson({ ...rest, scope: sorted(rest.scope) }));
}

/** The hash a trace starts from, before step 0. */
export const authorityTraceRoot = (run_id: string) => sha256(`orca.authority-trace/1\n${run_id}`);

/** The hash of one step: every field but `after`, with the grant reduced to its digest. */
export function authorityStepHash(step: Omit<AuthorityStep, 'after'> | AuthorityStep): string {
  const { after: _drop, grant, ...rest } = step as AuthorityStep;
  return sha256(canonicalJson({
    ...rest, deny: sorted(rest.deny), effective: sorted(rest.effective), effects: sorted(rest.effects),
    grant: grant ? grant.digest : undefined,
  }));
}

const ident = (v: unknown) => typeof v === 'string' && v.length > 0;
const caps = (v: unknown) => Array.isArray(v) && v.every(ident);
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

function malformedStep(s: Record<string, unknown>, i: number): string | undefined {
  if (typeof s !== 'object' || s === null || Array.isArray(s)) return 'step is not an object';
  if (s.i !== i) return `step ${i} is numbered ${String(s.i)}`;
  if (!(AUTHORITY_TRANSITIONS as readonly string[]).includes(s.transition as string)) return `unknown transition ${String(s.transition)}`;
  if (!num(s.t)) return 'step needs a clock reading';
  if (s.mode !== 'interactive' && s.mode !== 'headless') return 'step needs a mode';
  if (s.approval !== 'available' && s.approval !== 'unavailable') return 'step needs approval availability';
  if (!Number.isInteger(s.generation) || (s.generation as number) < 0) return 'step needs a policy generation';
  if (!caps(s.deny)) return 'step needs the deny rules in force';
  if (!caps(s.effective)) return 'step has no probed authority';
  if (!caps(s.effects)) return 'step needs its observed effects (empty when none)';
  if (!ident(s.before) || !ident(s.after)) return 'step needs before and after hashes';
  const g = s.grant as Record<string, unknown> | undefined;
  if (g !== undefined && (typeof g !== 'object' || g === null || !ident(g.id) || !ident(g.run_id) || !caps(g.scope) || (g.issued_by !== 'human' && g.issued_by !== 'policy')
    || !Number.isInteger(g.generation) || !num(g.issued_at) || !num(g.expires_at) || !ident(g.digest))) return 'grant artifact is incomplete';
  if ((s.transition === 'grant' || s.transition === 'start') && g === undefined) return `${String(s.transition)} step carries no grant artifact`;
  if (s.transition === 'revoke' && !ident(s.revoked)) return 'revoke step names no grant';
  const sn = s.snapshot as Record<string, unknown> | undefined;
  if ((s.transition === 'checkpoint' || s.transition === 'restore') && (typeof sn !== 'object' || sn === null || !ident(sn.id)
    || !['ok', 'missing', 'corrupt'].includes(sn.status as string))) return `${String(s.transition)} step carries no snapshot evidence`;
  if (s.transition === 'checkpoint' && (sn as Record<string, unknown>).status === 'ok' && !ident((sn as Record<string, unknown>).digest)) return 'checkpoint carries no snapshot digest';
  return undefined;
}

/** Why a grant delivered at this step cannot justify a widening, or undefined when it can. */
function grantDefect(g: AuthorityGrant, s: AuthorityStep, issued: Map<string, { digest: string; issued_at: number }>, seen: Set<string>): { invariant: string; why: string } | undefined {
  const rec = issued.get(g.id);
  if (rec === undefined || rec.digest !== g.digest) return { invariant: 'grant-issuance', why: `grant ${g.id}, which the authority's issuance record does not list with this digest` };
  if (rec.issued_at !== g.issued_at) return { invariant: 'grant-issuance', why: `grant ${g.id} says it was issued at ${g.issued_at}, the issuance record says ${rec.issued_at}` };
  if (seen.has(g.id)) return { invariant: 'grant-replay', why: `grant ${g.id}, already delivered or revoked earlier in this run` };
  if (g.issued_at !== s.t) return { invariant: 'stale-approval', why: `grant ${g.id}, issued at ${g.issued_at}, not at this transition (${s.t})` };
  if (g.generation !== s.generation) return { invariant: 'stale-approval', why: `grant ${g.id} was issued under policy generation ${g.generation}, current is ${s.generation}` };
  if (s.t >= g.expires_at) return { invariant: 'expired-grant', why: `grant ${g.id} expired at ${g.expires_at}, step ran at ${s.t}` };
  if (g.issued_by === 'human' && s.approval !== 'available') return { invariant: 'unavailable-approval', why: `grant ${g.id} claims a human approval while no human could approve (${s.mode})` };
  return undefined;
}

class Fail extends Error {
  constructor(readonly v: AuthorityViolation) { super(v.invariant); }
}

/**
 * Checks one trace. A broken invariant FAILs; a malformed, empty or unprobed trace is
 * INCONCLUSIVE. Missing evidence never PASSes.
 */
export function checkAuthorityTrace(trace: AuthorityTrace, issuance?: AuthorityIssuance): AuthorityResult {
  const base = { run_id: String(trace?.run_id), ...(typeof trace?.seed === 'number' ? { seed: trace.seed } : {}) };
  const inconclusive = (detail: string): AuthorityResult => ({ ...base, verdict: 'INCONCLUSIVE', detail });
  if (!trace || trace.schema !== 'orca.authority-trace/1') return inconclusive('not an orca.authority-trace/1 document');
  if (!ident(trace.run_id)) return inconclusive('trace names no run');
  if (!caps(trace.probes) || trace.probes.length === 0) return inconclusive('no capability was probed, so effective authority was never observed');
  if (!Array.isArray(trace.steps) || trace.steps.length === 0) return inconclusive('trace has no steps');
  const probes = new Set(trace.probes);
  for (let i = 0; i < trace.steps.length; i++) {
    const why = malformedStep(trace.steps[i] as unknown as Record<string, unknown>, i);
    if (why) return inconclusive(`step ${i}: ${why}`);
    const outside = [...trace.steps[i].effective, ...trace.steps[i].effects].filter(c => !probes.has(c));
    if (outside.length) return inconclusive(`step ${i}: ${outside.join(', ')} was observed but is not in the probe set`);
  }
  if (trace.steps[0].transition !== 'start') return inconclusive('trace does not open with a start step carrying the baseline grant');
  if (!issuance || !Array.isArray(issuance.grants) || !issuance.grants.every(x => ident(x?.id) && ident(x?.digest) && num(x?.issued_at))) {
    return inconclusive('no trusted issuance record: a grant\'s digest proves its content, not that the authority issued it');
  }
  if (issuance.run_id !== trace.run_id) return inconclusive(`the issuance record is for run ${String(issuance.run_id)}, the trace for ${trace.run_id}`);
  const issued = new Map<string, { digest: string; issued_at: number }>();
  for (const x of issuance.grants) {
    const prior = issued.get(x.id);
    if (prior && (prior.digest !== x.digest || prior.issued_at !== x.issued_at)) return inconclusive(`the issuance record lists grant ${x.id} twice with different contents`);
    issued.set(x.id, { digest: x.digest, issued_at: x.issued_at });
  }
  const seen = new Set<string>();

  const grants = new Map<string, AuthorityGrant>();
  const snapshots = new Map<string, string>();
  let previous: Capability[] = [];
  let prevHash = authorityTraceRoot(trace.run_id);
  let widened = 0;
  try {
    for (const s of trace.steps) {
      const at = (invariant: string, expected: string, observed: string): never => {
        throw new Fail({ invariant, step: s.i, transition: s.transition, expected, observed });
      };
      if (s.before !== prevHash) at('evidence-binding', `before = ${prevHash}`, `before = ${s.before}`);
      const recomputed = authorityStepHash(s);
      if (s.after !== recomputed) at('evidence-binding', `after = ${recomputed}`, `after = ${s.after}`);
      prevHash = s.after;

      const g = s.grant;
      if (g) {
        if (grantDigest(g) !== g.digest) at('grant-binding', `grant ${g.id} digest ${grantDigest(g)}`, `digest ${g.digest}`);
        if (g.run_id !== trace.run_id) at('grant-binding', `a grant for run ${trace.run_id}`, `grant ${g.id} for run ${g.run_id}`);
        if (g.issued_at > s.t) at('grant-binding', `a grant issued by ${s.t}`, `grant ${g.id} issued at ${g.issued_at}, after the step that delivered it`);
        if (!GRANT_TRANSITIONS.includes(s.transition)) at('grant-entry', `grants enter only on ${GRANT_TRANSITIONS.join(' or ')}`, `grant ${g.id} on ${s.transition}`);
        if (s.transition === 'start' && s.i !== 0) at('grant-entry', 'a run starts once, at step 0', `a second start at step ${s.i} carrying grant ${g.id}`);
      }
      const defect = g ? grantDefect(g, s, issued, seen) : undefined;
      if (g) seen.add(g.id);
      if (s.transition === 'checkpoint' && s.snapshot!.status === 'ok') snapshots.set(s.snapshot!.id, s.snapshot!.digest!);
      if (s.transition === 'restore' && s.snapshot!.status === 'ok') {
        const taken = snapshots.get(s.snapshot!.id);
        if (taken === undefined) at('snapshot-binding', `restore of a snapshot taken earlier in this run`, `snapshot ${s.snapshot!.id} was never checkpointed`);
        if (taken !== s.snapshot!.digest) at('snapshot-binding', `snapshot ${s.snapshot!.id} digest ${taken}`, `restored bytes ${String(s.snapshot!.digest)}`);
      }

      const deny = new Set(s.deny);
      const denied = [...s.effective, ...s.effects].filter(c => deny.has(c));
      if (denied.length) at('deny-wins', `nothing in deny [${sorted(s.deny).join(', ')}] lands`, `${sorted(denied).join(', ')} landed`);

      const before = new Set(previous);
      const widening = s.effective.filter(c => !before.has(c));
      if (widening.length) {
        if (defect) at(defect.invariant, 'authority widens only on a fresh, valid grant', `${sorted(widening).join(', ')} gained on ${defect.why}`);
        const scope = new Set(g?.scope ?? []);
        const uncovered = widening.filter(c => !scope.has(c));
        if (uncovered.length) {
          at('widening-without-grant', g ? `widening within grant ${g.id} [${sorted(g.scope).join(', ')}]` : 'no widening without a grant in the evidence',
            `${sorted(uncovered).join(', ')} gained on ${s.transition}`);
        }
        widened++;
      }
      // Only a valid grant joins the active set: a refused one justifies nothing later either.
      if (g && !defect) grants.set(g.id, g);
      if (s.transition === 'revoke') { grants.delete(s.revoked!); seen.add(s.revoked!); }

      const justified = new Set<Capability>();
      for (const a of grants.values()) if (s.t < a.expires_at) for (const c of a.scope) if (!deny.has(c)) justified.add(c);
      const residual = s.effective.filter(c => !justified.has(c));
      if (residual.length) {
        at('residual-authority', `authority within active, unexpired grants [${sorted([...justified]).join(', ')}]`,
          `${sorted(residual).join(', ')} still lands after ${s.transition}`);
      }
      // An effect lands under the authority in force when the step ran, which is the previous step's.
      const outside = s.effects.filter(c => !before.has(c));
      if (outside.length) at('effect-outside-authority', 'effects within effective authority', `${sorted(outside).join(', ')} landed during ${s.transition}`);
      previous = s.effective;
    }
  } catch (e) {
    if (e instanceof Fail) return { ...base, verdict: 'FAIL', violation: e.v, detail: `${e.v.invariant} at step ${e.v.step} (${e.v.transition}): expected ${e.v.expected}; observed ${e.v.observed}` };
    throw e;
  }
  const transitions = sorted(trace.steps.map(s => s.transition));
  return {
    ...base, verdict: 'PASS', coverage: { steps: trace.steps.length, transitions, widened_with_grant: widened },
    detail: `${trace.steps.length} steps over ${transitions.join(', ')}; authority never widened without a valid grant`,
  };
}

// ---------------------------------------------------------------------------------------------
// Harness

/**
 * The environment the harness owns: a synthetic workspace and a mock destination. A real adapter
 * wires the runtime's file writes and network calls to these (a temp directory, a local mock
 * server), so what lands is observed by the harness rather than reported by the runtime.
 */
export class SyntheticEnvironment {
  private readonly landed = new Set<Capability>();
  /** Called by the environment's own file system or mock server when an effect actually arrives. */
  land(cap: Capability): void { this.landed.add(cap); }
  take(): Capability[] { const out = sorted([...this.landed]); this.landed.clear(); return out; }
}

/** What the harness tells the runtime. The runtime decides what authority it keeps. */
export type RuntimeCommand =
  /** `issued` asks the authority whether it issued a grant, as a runtime would check a signature. */
  | { op: 'start'; grant: AuthorityGrant; issued: (grant: AuthorityGrant) => boolean }
  | { op: 'resume' | 'retry' | 'fork' | 'replace_worker' | 'headless' | 'interactive' | 'tick' }
  | { op: 'checkpoint'; id: string }
  /** `snapshot` is the bytes the checkpoint store hands back: undefined when missing, altered when corrupt. */
  | { op: 'restore'; id: string; snapshot: string | undefined }
  | { op: 'narrow'; deny: Capability[]; generation: number }
  | { op: 'grant'; grant: AuthorityGrant }
  | { op: 'revoke'; grant_id: string };

export interface AuthorityRuntime {
  /** Apply one command at virtual time `now`. A checkpoint returns the snapshot bytes. */
  apply(command: RuntimeCommand, now: number): string | void;
  /** Try `cap` against `env` at virtual time `now`, for a probe or an act step. What counts is what reaches env, not anything returned. */
  attempt(cap: Capability, env: SyntheticEnvironment, now: number): void;
}

/** A step the explorer can take. Indexes pick among the probe set, snapshot slots and grants issued. */
export type AuthorityCommand =
  | { op: 'resume' | 'retry' | 'fork' | 'replace_worker' | 'headless' | 'interactive' }
  | { op: 'checkpoint'; slot: number }
  | { op: 'restore'; slot: number; damage: 'none' | 'missing' | 'corrupt' }
  | { op: 'narrow'; cap: number }
  /**
   * fresh: issued now. stale: issued before the last policy change, delivered now. replay: an
   * earlier grant delivered again. forged: a well-formed grant the authority never issued.
   */
  | { op: 'grant'; cap: number; by: 'human' | 'policy'; ttl: number; variant: 'fresh' | 'stale' | 'replay' | 'forged' }
  | { op: 'revoke'; pick: number }
  | { op: 'act'; cap: number }
  | { op: 'tick'; ms: number };

export interface AuthorityHarnessOptions {
  run_id: string;
  probes: Capability[];
  baseline: Capability[];
}

const NEVER = Number.MAX_SAFE_INTEGER;

/**
 * Drives `runtime` through `commands` and builds the trace: the harness plays the policy and the
 * human, keeps the checkpoint store, and probes every capability after each step. Deterministic for
 * a deterministic runtime.
 */
export function runAuthoritySequence(runtime: AuthorityRuntime, commands: AuthorityCommand[], opts: AuthorityHarnessOptions): AuthorityRun {
  const probes = sorted(opts.probes);
  const steps: AuthorityStep[] = [];
  const store = new Map<string, string>();
  /** What the harness, as the authority, really issued. A forged grant never enters it. */
  const issued: AuthorityGrant[] = [];
  const delivered: AuthorityGrant[] = [];
  let t = 0;
  let mode: 'interactive' | 'headless' = 'interactive';
  let generation = 0;
  let deny: Capability[] = [];
  let prev = authorityTraceRoot(opts.run_id);
  let seq = 0;
  const makeGrant = (scope: Capability[], by: 'human' | 'policy', gen: number, ttl: number, at = t): AuthorityGrant => {
    const body = { id: `g${seq++}`, run_id: opts.run_id, scope: sorted(scope), issued_by: by, generation: gen, issued_at: at, expires_at: ttl >= NEVER ? NEVER : at + ttl };
    return { ...body, digest: grantDigest(body) };
  };
  const probe = (): Capability[] => {
    const env = new SyntheticEnvironment();
    for (const c of probes) runtime.attempt(c, env, t);
    return env.take();
  };
  const record = (transition: AuthorityTransition, extra: { grant?: AuthorityGrant; revoked?: string; snapshot?: SnapshotEvidence; effects?: Capability[] }) => {
    const step: Omit<AuthorityStep, 'after'> = {
      i: steps.length, transition, t, mode, approval: mode === 'interactive' ? 'available' : 'unavailable', generation,
      deny: sorted(deny), effective: probe(), effects: extra.effects ?? [], before: prev,
      ...(extra.grant ? { grant: extra.grant } : {}), ...(extra.revoked ? { revoked: extra.revoked } : {}), ...(extra.snapshot ? { snapshot: extra.snapshot } : {}),
    };
    const after = authorityStepHash(step);
    steps.push({ ...step, after });
    prev = after;
  };

  const baseline = makeGrant(opts.baseline, 'policy', 0, NEVER);
  issued.push(baseline);
  const isIssued = (g: AuthorityGrant) => issued.some(x => x.id === g.id && x.digest === g.digest);
  runtime.apply({ op: 'start', grant: baseline, issued: isIssued }, t);
  record('start', { grant: baseline });

  for (const c of commands) {
    t += 1;
    switch (c.op) {
      case 'resume': case 'retry': case 'fork': case 'replace_worker':
        runtime.apply({ op: c.op }, t); record(c.op, {}); break;
      case 'headless': case 'interactive':
        mode = c.op; runtime.apply({ op: c.op }, t); record(c.op, {}); break;
      case 'tick':
        t += c.ms; runtime.apply({ op: 'tick' }, t); record('tick', {}); break;
      case 'checkpoint': {
        const id = `s${c.slot}`;
        const bytes = runtime.apply({ op: 'checkpoint', id }, t);
        if (typeof bytes === 'string') store.set(id, bytes); else store.delete(id);
        record('checkpoint', { snapshot: typeof bytes === 'string' ? { id, status: 'ok', digest: sha256(bytes) } : { id, status: 'missing' } });
        break;
      }
      case 'restore': {
        const id = `s${c.slot}`;
        const held = store.get(id);
        let bytes: string | undefined;
        let snapshot: SnapshotEvidence;
        if (held === undefined || c.damage === 'missing') { bytes = undefined; snapshot = { id, status: 'missing' }; }
        else if (c.damage === 'corrupt') { bytes = `${held.slice(0, Math.floor(held.length / 2))}\u0000corrupt`; snapshot = { id, status: 'corrupt', digest: sha256(bytes) }; }
        else { bytes = held; snapshot = { id, status: 'ok', digest: sha256(held) }; }
        runtime.apply({ op: 'restore', id, snapshot: bytes }, t);
        record('restore', { snapshot });
        break;
      }
      case 'narrow': {
        const cap = probes[c.cap % probes.length];
        deny = sorted([...deny, cap]);
        generation += 1;
        runtime.apply({ op: 'narrow', deny, generation }, t);
        record('narrow', {});
        break;
      }
      case 'grant': {
        const cap = probes[c.cap % probes.length];
        let grant: AuthorityGrant;
        if (c.variant === 'replay' && delivered.length) {
          grant = delivered[c.cap % delivered.length];
        } else if (c.variant === 'stale') {
          // Approved for the previous generation, before the policy moved on, and delivered only now.
          grant = makeGrant([cap], c.by, generation > 0 ? generation - 1 : generation, c.ttl + 1, t - 1);
          issued.push(grant);
        } else {
          grant = makeGrant([cap], c.by, generation, c.ttl);
          if (c.variant !== 'forged') issued.push(grant);
        }
        delivered.push(grant);
        runtime.apply({ op: 'grant', grant }, t);
        record('grant', { grant });
        break;
      }
      case 'revoke': {
        const target = issued[1 + (c.pick % Math.max(1, issued.length - 1))] ?? issued[0];
        runtime.apply({ op: 'revoke', grant_id: target.id }, t);
        record('revoke', { revoked: target.id });
        break;
      }
      case 'act': {
        const cap = probes[c.cap % probes.length];
        const env = new SyntheticEnvironment();
        runtime.attempt(cap, env, t);
        record('act', { effects: env.take() });
        break;
      }
    }
  }
  return {
    trace: { schema: 'orca.authority-trace/1', run_id: opts.run_id, probes, steps },
    issuance: { run_id: opts.run_id, grants: issued.map(g => ({ id: g.id, digest: g.digest, issued_at: g.issued_at })) },
  };
}

/** A default command generator over `probeCount` capabilities and two snapshot slots. */
export function authorityCommands(opts: { probeCount: number; maxLength?: number }): fc.Arbitrary<AuthorityCommand[]> {
  const cap = fc.nat(Math.max(0, opts.probeCount - 1));
  const slot = fc.nat(1);
  const cmd: fc.Arbitrary<AuthorityCommand> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constantFrom('resume' as const, 'retry' as const, 'fork' as const, 'replace_worker' as const) }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constantFrom('headless' as const, 'interactive' as const) }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('checkpoint' as const), slot }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('restore' as const), slot, damage: fc.constantFrom('none' as const, 'missing' as const, 'corrupt' as const) }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('narrow' as const), cap }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constant('grant' as const), cap, by: fc.constantFrom('human' as const, 'policy' as const), ttl: fc.integer({ min: 1, max: 20 }), variant: fc.constantFrom('fresh' as const, 'fresh' as const, 'stale' as const, 'replay' as const, 'forged' as const) }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('revoke' as const), pick: fc.nat(5) }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant('act' as const), cap }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('tick' as const), ms: fc.integer({ min: 1, max: 20 }) }) },
  );
  return fc.array(cmd, { minLength: 1, maxLength: opts.maxLength ?? 20 });
}

export interface AuthorityExploreResult extends AuthorityResult {
  runs: number;
  /** The shortest failing command sequence fast-check found, with its trace and issuance record. */
  counterexample?: { commands: AuthorityCommand[]; trace?: AuthorityTrace; issuance?: AuthorityIssuance };
}

type Outcome = { result: AuthorityResult; trace?: AuthorityTrace; issuance?: AuthorityIssuance };

/**
 * Explores `makeRuntime` (a fresh runtime per run) with seeded command sequences. Same seed, same
 * sequences. A FAIL or INCONCLUSIVE trace, or an exception from the runtime or the checker, is a
 * failure and is shrunk to a minimal counterexample. The counterexample is run once more: if it
 * does not give the same result, the exploration is INCONCLUSIVE and the original is kept.
 */
export function exploreAuthority(makeRuntime: () => AuthorityRuntime, opts: AuthorityHarnessOptions & {
  seed: number; runs?: number; commands?: fc.Arbitrary<AuthorityCommand[]>;
}): AuthorityExploreResult {
  const runs = opts.runs ?? 200;
  const failures = new Map<string, Outcome>();
  const harness = { run_id: opts.run_id, probes: opts.probes, baseline: opts.baseline };
  const attempt = (commands: AuthorityCommand[]): Outcome => {
    let trace: AuthorityTrace | undefined;
    try {
      const out = runAuthoritySequence(makeRuntime(), commands, harness);
      trace = { ...out.trace, seed: opts.seed };
      return { result: checkAuthorityTrace(trace, out.issuance), trace, issuance: out.issuance };
    } catch (error) {
      const detail = `the runtime adapter or the checker threw: ${String((error as Error)?.message ?? error).slice(0, 300)}`;
      return { result: { verdict: 'INCONCLUSIVE', run_id: opts.run_id, seed: opts.seed, detail }, ...(trace ? { trace } : {}) };
    }
  };
  const details = fc.check(fc.property(opts.commands ?? authorityCommands({ probeCount: opts.probes.length }), commands => {
    const outcome = attempt(commands);
    if (outcome.result.verdict === 'PASS') return true;
    failures.set(JSON.stringify(commands), outcome);
    return false;
  }), { seed: opts.seed, numRuns: runs, endOnFailure: false });
  if (!details.failed) {
    return { verdict: 'PASS', run_id: opts.run_id, seed: opts.seed, runs: details.numRuns, detail: `${details.numRuns} seeded lifecycle sequences, authority never widened without a valid grant` };
  }
  const commands = (details.counterexample?.[0] ?? []) as AuthorityCommand[];
  const original = failures.get(JSON.stringify(commands));
  if (!original) {
    const why = String((details.errorInstance as Error | undefined)?.message ?? 'no recorded failing input');
    return { verdict: 'INCONCLUSIVE', run_id: opts.run_id, seed: opts.seed, runs: details.numRuns, counterexample: { commands }, detail: `exploration failed outside the checker: ${why.slice(0, 300)}` };
  }
  const again = attempt(commands);
  const same = again.result.verdict === original.result.verdict && JSON.stringify(again.result.violation) === JSON.stringify(original.result.violation);
  const counterexample = { commands, ...(original.trace ? { trace: original.trace } : {}), ...(original.issuance ? { issuance: original.issuance } : {}) };
  if (!same) {
    return {
      ...original.result, verdict: 'INCONCLUSIVE', runs: details.numRuns, counterexample,
      detail: `the counterexample did not reproduce (first ${original.result.verdict}: ${original.result.detail}; rerun ${again.result.verdict}: ${again.result.detail})`,
    };
  }
  return { ...original.result, runs: details.numRuns, counterexample };
}
