/**
 * Audit replay of a Seal agent-execution receipt (#18): re-judges each recorded action against a
 * policy, for incident review and regression testing. Replay is evidence, never authority:
 *
 *   audit_replay != execution_authorization
 *
 * It never runs a tool, never returns an id a live gate would accept, never writes, and labels
 * every result as retrospective. Each replayed action is judged by a fresh seal-gate gate that
 * is closed and discarded before this function returns.
 *
 * What the receipt says happened is history only when its head hash matches an anchor the
 * caller stored where the agent could not write. Without one, the result is a simulation over
 * recorded-but-unproven decisions and says so. Supervision is never evaluated: a replay has no
 * monitor stack, so when either policy requires supervision the full decision is UNKNOWN and
 * only the remaining rules are compared, in their own field.
 */

import { readFileSync } from 'node:fs';

/** The four kinds of result the Seal and Orca pair can produce. Orca only produces the last two. */
export const EVIDENCE_KINDS = [
  'LIVE_AUTHORIZATION', 'LIVE_EXECUTION_VERDICT', 'RETROSPECTIVE_POLICY_ASSESSMENT', 'REGRESSION_REPLAY_RESULT',
] as const;
export type EvidenceKind = typeof EVIDENCE_KINDS[number];

export type ReplayStatus = 'same' | 'changed' | 'unknown';

export interface ReplayedAction {
  seq: number;
  action_id: string;
  /** The decision Seal recorded at the time. */
  historical: { decision: 'ALLOW' | 'DENY'; codes: string[] };
  /** The decision the replay policy gives the same recorded intent, or null when it cannot be replayed. */
  replayed: { codes: string[]; decision: 'ALLOW' | 'DENY' } | null;
  /** The full decision. UNKNOWN whenever supervision is involved, since a replay cannot evaluate it. */
  status: ReplayStatus;
  /** With supervision involved: the comparison of every other rule, kept apart from the full decision. */
  rules_without_supervision?: Exclude<ReplayStatus, 'unknown'>;
  detail?: string;
}

export interface ReplayResult {
  kind: Extract<EvidenceKind, 'RETROSPECTIVE_POLICY_ASSESSMENT' | 'REGRESSION_REPLAY_RESULT'>;
  /** Always false. A retrospective PASS says the recorded action meets the stated policy, nothing more. */
  authorizes_execution: false;
  /**
   * ANCHORED: the receipt's head hash matched the caller's stored anchor, so the recorded
   * decisions are the run's. UNANCHORED: no anchor was given, so they are recorded but unproven
   * and the result is a simulation.
   */
  provenance: 'ANCHORED' | 'UNANCHORED';
  simulation: boolean;
  /** False whenever either policy requires supervision. */
  supervision_evaluated: boolean;
  run_id?: string;
  historical_policy: { policy_id?: string; version?: string; task_id?: string; policy_sha256?: string };
  replay_policy: { policy_id: string; version: string; task_id: string; policy_sha256: string };
  /** True when the replay policy is not byte-for-byte the policy the run was judged under. */
  policy_changed: boolean;
  verifier: { orca: string; seal_gate: string };
  actions: ReplayedAction[];
  /** Counts by status, so a reader sees differences without scanning every action. */
  totals: Record<ReplayStatus, number>;
  notes: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

interface Gate {
  policy_sha256: string;
  evaluate(intent: unknown): { decision: 'ALLOW' | 'DENY'; reasons: Array<{ code: string }> };
  close(state: 'DONE' | 'BLOCKED'): unknown;
}
type VerifyReceipt = (receipt: never, anchor?: { head_hash?: string }) => { valid: true; anchored: boolean } | { valid: false; reason: string };
type GateClass = new (policy: unknown, options: { run_id: string; now: () => number; clock: () => string; stopActuator?: unknown }) => Gate;

/** Reasons that depend on runtime state a replay does not have (a started monitor stack). */
const CONTEXT_CODES = new Set(['SUPERVISION_NOT_STARTED', 'SUPERVISION_PAUSED', 'SUPERVISION_STOPPED']);

function packageVersion(url: URL): string {
  try { return String(JSON.parse(readFileSync(url, 'utf8')).version); } catch { return 'unknown'; }
}

async function loadGate(): Promise<{ Gate: GateClass; version: string; verify: VerifyReceipt }> {
  const mod = await import('seal-gate') as unknown as { ExecutionGate?: GateClass; verifyReceipt?: VerifyReceipt };
  if (typeof mod.ExecutionGate !== 'function') throw new Error('the installed seal-gate has no ExecutionGate');
  if (typeof mod.verifyReceipt !== 'function') throw new Error('the installed seal-gate has no verifyReceipt');
  const verify = mod.verifyReceipt;
  let version = 'unknown';
  try {
    const { createRequire } = await import('node:module');
    version = packageVersion(new URL(`file://${createRequire(import.meta.url).resolve('seal-gate/package.json')}`));
  } catch { /* version stays unknown */ }
  return { Gate: mod.ExecutionGate, version, verify };
}

const codesOf = (reasons: unknown): string[] =>
  Array.isArray(reasons) ? reasons.flatMap(r => (isObj(r) && typeof r.code === 'string' ? [r.code] : [])) : [];

/**
 * Re-judges every recorded decision in `receipt` under `policy`. Pass the historical policy to
 * check that Seal's recorded decisions reproduce; pass the current one to see what would change.
 * Pass `head_hash`, the anchor stored where the agent could not write, for a historical
 * assessment; without it the result is a simulation. A receipt whose chain is broken, or that
 * does not match the anchor, is refused.
 */
export async function replaySealReceipt(
  receipt: unknown, policy: unknown,
  opts: { kind?: ReplayResult['kind']; head_hash?: string; gate?: GateClass; verify?: VerifyReceipt; sealGateVersion?: string } = {},
): Promise<ReplayResult> {
  if (!isObj(receipt) || receipt.schema_version !== '1' || !Array.isArray(receipt.entries)) {
    throw new Error('not a Seal execution receipt (schema_version 1 with entries)');
  }
  const base = await loadGate();
  const loaded = opts.gate ? { Gate: opts.gate, version: opts.sealGateVersion ?? 'unknown', verify: opts.verify ?? base.verify } : base;
  const check = loaded.verify(receipt as never, opts.head_hash ? { head_hash: opts.head_hash } : {});
  if (!check.valid) throw new Error(`the receipt does not verify (${check.reason}); replaying it would judge forged or broken evidence`);
  const anchored = check.anchored;
  const notes: string[] = [];
  if (!anchored) notes.push('no stored head hash: the recorded decisions are unproven, so this is a simulation, not a historical assessment');
  let at = 0;
  // A stop actuator is required to build a gate with required supervision. It refuses every
  // command, so even a policy with supervision can never drive anything from a replay.
  const refuse = async () => ({ ok: false, detail: 'audit replay never pauses or stops anything' });
  const gate = new loaded.Gate(policy, { run_id: `audit-replay-${String(receipt.run_id ?? 'unknown')}`, now: () => at, clock: () => new Date(at).toISOString(), stopActuator: refuse });
  const p = isObj(policy) ? policy : {};
  const hp = isObj(receipt.policy) ? receipt.policy : {};
  const entries = receipt.entries as unknown[];
  const closeBody = entries.flatMap(e => (isObj(e) && e.kind === 'close' && isObj(e.body) ? [e.body] : []))[0];
  // Seal writes supervision_state on close only when the policy required supervision.
  const historicalSupervised = closeBody?.supervision_state !== undefined
    || entries.some(e => isObj(e) && e.kind === 'supervision');
  const replaySupervised = isObj(p.supervision) && p.supervision.mode === 'required';
  const supervised = historicalSupervised || replaySupervised;
  if (supervised) {
    notes.push(`${[historicalSupervised ? 'the historical policy' : '', replaySupervised ? 'the replay policy' : ''].filter(Boolean).join(' and ')} required supervision, which a replay cannot evaluate: each full decision is UNKNOWN, and the other rules are compared in rules_without_supervision`);
  }

  const actions: ReplayedAction[] = [];
  for (const [seq, e] of entries.entries()) {
    if (!isObj(e) || e.kind !== 'decision' || !isObj(e.body)) continue;
    const body = e.body;
    const action_id = typeof body.action_id === 'string' ? body.action_id : '(unknown)';
    const historical = { decision: body.decision === 'ALLOW' ? 'ALLOW' as const : 'DENY' as const, codes: codesOf(body.reasons) };
    const unknown = (detail: string) => actions.push({ seq, action_id, historical, replayed: null, status: 'unknown', detail });
    const intent = isObj(body.intent) ? body.intent : null;
    if (!intent) { unknown('the receipt holds no intent for this decision (malformed at the time); nothing is reconstructed'); continue; }
    if (body.authority_chain !== undefined || body.authority_envelope !== undefined) {
      unknown('decided on delegated or envelope authority, which needs the signed messages and sender checks of the run');
      continue;
    }
    if (isObj(body.effects) && Array.isArray(body.effects.manifest) && body.effects.manifest.length) {
      unknown('decided with a tool manifest registered during the run, which the receipt summarizes but a replay cannot re-register');
      continue;
    }
    const time = typeof e.at === 'string' ? Date.parse(e.at) : NaN;
    if (Number.isNaN(time)) { unknown('the decision has no readable time, so time-bound grants cannot be judged'); continue; }
    const usableCredential = isObj(body.credential) && typeof body.credential.credential_id === 'string'
      && body.credential.credential_id !== '[redacted]' && typeof body.credential.provenance === 'string';
    if (Array.isArray(intent.effects) && intent.effects.includes('credential_use') && !usableCredential) {
      unknown('a credential use with no usable recorded credential reference (missing or redacted), so the evidence, not the policy, is what is missing');
      continue;
    }
    if (typeof intent.operation === 'string' && intent.operation.length >= 500) {
      unknown('the receipt keeps only the first 500 characters of the operation, and grants compare it exactly');
      continue;
    }
    at = time;
    const credential = usableCredential
      ? { credential_id: (body.credential as Obj).credential_id, provenance: (body.credential as Obj).provenance, ...((body.credential as Obj).tenant ? { tenant: (body.credential as Obj).tenant } : {}) }
      : undefined;
    // The intent summary carries everything the gate judges except the action id, which the
    // decision body keeps, and the credential, which it records separately.
    const replayIntent = { ...structuredClone(intent), action_id, ...(credential ? { credential } : {}) };
    const d = gate.evaluate(replayIntent);
    const codes = codesOf(d.reasons);
    const decision = d.decision === 'ALLOW' ? 'ALLOW' as const : 'DENY' as const;
    if (!supervised) {
      const same = decision === historical.decision && [...codes].sort().join() === [...historical.codes].sort().join();
      actions.push({ seq, action_id, historical, replayed: { decision, codes }, status: same ? 'same' : 'changed' });
      continue;
    }
    const rest = (list: string[]) => list.filter(c => !CONTEXT_CODES.has(c)).sort().join();
    const restDecision = (list: string[]) => (list.some(c => !CONTEXT_CODES.has(c)) ? 'DENY' : 'ALLOW');
    const sameRest = restDecision(codes) === restDecision(historical.codes) && rest(codes) === rest(historical.codes);
    actions.push({
      seq, action_id, historical, replayed: { decision, codes }, status: 'unknown',
      rules_without_supervision: sameRest ? 'same' : 'changed',
      detail: 'supervision is not evaluated by a replay, so the full decision is unknown',
    });
  }
  // The replay gate saw no outcome and is closed BLOCKED; nothing it decided can be acted on.
  gate.close('BLOCKED');

  const totals: Record<ReplayStatus, number> = { same: 0, changed: 0, unknown: 0 };
  for (const a of actions) totals[a.status]++;
  const historicalSha = typeof receipt.policy_sha256 === 'string' ? receipt.policy_sha256 : undefined;
  if (!historicalSha) notes.push('the receipt carries no policy digest, so a policy change cannot be ruled out');
  return {
    kind: opts.kind ?? 'RETROSPECTIVE_POLICY_ASSESSMENT',
    authorizes_execution: false,
    provenance: anchored ? 'ANCHORED' : 'UNANCHORED',
    simulation: !anchored,
    supervision_evaluated: !supervised,
    ...(typeof receipt.run_id === 'string' ? { run_id: receipt.run_id } : {}),
    historical_policy: {
      ...(typeof hp.policy_id === 'string' ? { policy_id: hp.policy_id } : {}),
      ...(typeof hp.version === 'string' ? { version: hp.version } : {}),
      ...(typeof hp.task_id === 'string' ? { task_id: hp.task_id } : {}),
      ...(historicalSha ? { policy_sha256: historicalSha } : {}),
    },
    replay_policy: { policy_id: String(p.policy_id), version: String(p.version), task_id: String(p.task_id), policy_sha256: gate.policy_sha256 },
    policy_changed: historicalSha !== gate.policy_sha256,
    verifier: { orca: packageVersion(new URL('../../package.json', import.meta.url)), seal_gate: loaded.version },
    actions,
    totals,
    notes,
  };
}
