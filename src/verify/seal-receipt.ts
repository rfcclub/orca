/**
 * Verifies a Seal agent-execution receipt (seal-gate `ExecutionGate.close()`) against what the
 * caller expects from a trusted place: the approved intent, the policy version, the stored head
 * hash, and, when it has them, the agent and the actions an independent observer saw.
 *
 * Orca checks the evidence contract only. It does not re-run Seal's policy: a decision Seal made
 * stays Seal's. What Orca adds is that a receipt claiming completion cannot be missing an
 * attempt, be bound to another intent, policy or agent, or contradict itself, and that anything
 * the receipt cannot show is reported UNKNOWN, never VERIFIED.
 *
 * VERIFIED needs every binding: the stored head hash, the policy digest, the source revision,
 * the agent, and an independent observer's list of attempts. Each one left out is UNKNOWN.
 * Even then, VERIFIED is about the record. Outcome effects, egress and tool hashes are what the
 * runtime reported to Seal, and a recorded authority chain or sender attestation is a reference
 * Orca does not resolve (it does not hold the policy's delegations or the sender's keys): those
 * stay in `not_covered`, or come back UNKNOWN.
 *
 * The result is evidence. It authorizes nothing and grants no authority to whoever reads it.
 */

export const RECEIPT_VERDICTS = ['VERIFIED', 'BLOCKED', 'FAILED', 'UNKNOWN'] as const;
export type ReceiptVerdict = typeof RECEIPT_VERDICTS[number];

/** What the caller holds from a trusted place. Nothing here may come from the receipt itself. */
export interface ReceiptExpectation {
  /** The approved intent (task) id. The policy's task_id and every decided intent must name it. */
  intent_id: string;
  /** The policy version the run was approved under. */
  policy_version: string;
  policy_id?: string;
  /** SHA-256 of the exact policy content, when the caller kept it. */
  policy_sha256?: string;
  run_id?: string;
  /**
   * The receipt's head hash, stored where the agent could not write. Without it the receipt
   * proves only that it is consistent: anyone who rewrites every entry can rebuild a chain.
   */
  head_hash?: string;
  /**
   * The source revision the run worked on. A Seal receipt does not name one, so it is bound
   * only through the anchor record that stores it with `head_hash`. Without `head_hash` the
   * revision is UNKNOWN.
   */
  source_revision?: string;
  /** The agent instance the run was approved for. Fields left out are not checked. */
  agent?: { agent_id: string; instance_id?: string; runtime?: string };
  /** Action ids an independent observer (the harness, a proxy log) saw the agent attempt. */
  observed_actions?: string[];
  /** Claims about live infrastructure (a firewall held, a sandbox contained). Always UNKNOWN here. */
  live_claims?: string[];
}

export type FindingStatus = 'pass' | 'fail' | 'unknown' | 'blocked';
export interface ReceiptFinding { check: string; status: FindingStatus; detail: string }

export interface ReceiptSummary {
  run_id?: string;
  final_state?: 'DONE' | 'BLOCKED';
  decisions: number;
  allowed: number;
  denied: number;
  outcomes: Record<'succeeded' | 'failed' | 'crashed' | 'access_denied', number>;
  /** Denied actions with Seal's reason codes, kept so a reader sees what was refused. */
  denied_actions: Array<{ action_id: string; codes: string[] }>;
  detectors: string[];
}

export interface ReceiptVerification {
  verdict: ReceiptVerdict;
  findings: ReceiptFinding[];
  summary: ReceiptSummary;
  /** What a VERIFIED verdict does not cover, so no reader takes it for more than it is. */
  not_covered: string[];
}

export const NOT_COVERED = [
  'outcome effects, egress and tool hashes are the runtime\'s reports as Seal recorded them; the receipt shows they were recorded, not that they are true',
  'live infrastructure (a firewall, a sandbox) is outside what a receipt can show',
] as const;

type Entry = { seq?: unknown; kind?: unknown; body?: unknown };
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const OK_CAPABILITY_STATES = new Set(['NO_ROLLBACK', 'RESTORED_AND_REVOKED']);
const HALTED_SUPERVISION = new Set(['paused', 'stopped', 'not_started']);
const CLOSE_BLOCKERS = [
  'pending_outcomes', 'invalid_outcomes', 'undeclared_effect_outcomes', 'route_mismatch_outcomes',
  'integrity_outcomes', 'unresolved_review', 'unresolved_containment',
] as const;
const OUTCOME_BLOCKERS = ['undeclared_effects', 'unknown_observed_effects', 'unmatched_egress', 'route_unverified', 'integrity_unreported'] as const;

type ReceiptCheck = { valid: true; anchored: boolean } | { valid: false; reason: string };
type VerifyReceipt = (receipt: never, anchor?: { head_hash?: string; policy_sha256?: string; run_id?: string }) => ReceiptCheck;

async function loadVerifier(): Promise<VerifyReceipt> {
  const mod = await import('seal-gate') as unknown as { verifyReceipt?: VerifyReceipt };
  if (typeof mod.verifyReceipt !== 'function') throw new Error('the installed seal-gate has no verifyReceipt');
  return mod.verifyReceipt;
}

function emptySummary(): ReceiptSummary {
  return { decisions: 0, allowed: 0, denied: 0, outcomes: { succeeded: 0, failed: 0, crashed: 0, access_denied: 0 }, denied_actions: [], detectors: [] };
}

/** Reads the expectation from untrusted JSON-shaped input and refuses anything malformed. */
export function readExpectation(raw: unknown): ReceiptExpectation {
  if (!isObj(raw)) throw new Error('expectation must be an object');
  const need = (k: string) => {
    const v = raw[k];
    if (typeof v !== 'string' || !v.trim()) throw new Error(`expectation.${k} must be a non-empty string`);
    return v;
  };
  const opt = (k: string) => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !v.trim()) throw new Error(`expectation.${k} must be a non-empty string`);
    return v;
  };
  const list = (k: string) => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.trim())) throw new Error(`expectation.${k} must be a list of non-empty strings`);
    return [...v] as string[];
  };
  let agent: ReceiptExpectation['agent'];
  if (raw.agent !== undefined) {
    const a = raw.agent;
    if (!isObj(a) || typeof a.agent_id !== 'string' || !a.agent_id.trim()) throw new Error('expectation.agent.agent_id must be a non-empty string');
    const strange = Object.keys(a).filter(k => !['agent_id', 'instance_id', 'runtime'].includes(k));
    if (strange.length) throw new Error(`expectation.agent has unknown field(s): ${strange.join(', ')}`);
    for (const k of ['instance_id', 'runtime']) {
      if (a[k] !== undefined && (typeof a[k] !== 'string' || !(a[k] as string).trim())) throw new Error(`expectation.agent.${k} must be a non-empty string`);
    }
    agent = { agent_id: a.agent_id, ...(a.instance_id ? { instance_id: a.instance_id as string } : {}), ...(a.runtime ? { runtime: a.runtime as string } : {}) };
  }
  const known = new Set(['intent_id', 'policy_version', 'policy_id', 'policy_sha256', 'run_id', 'head_hash', 'source_revision', 'agent', 'observed_actions', 'live_claims']);
  const unknown = Object.keys(raw).filter(k => !known.has(k));
  if (unknown.length) throw new Error(`expectation has unknown field(s): ${unknown.join(', ')}`);
  const e: ReceiptExpectation = { intent_id: need('intent_id'), policy_version: need('policy_version') };
  for (const k of ['policy_id', 'policy_sha256', 'run_id', 'head_hash', 'source_revision'] as const) {
    const v = opt(k);
    if (v !== undefined) e[k] = v;
  }
  if (agent) e.agent = agent;
  const observed = list('observed_actions');
  if (observed) e.observed_actions = observed;
  const claims = list('live_claims');
  if (claims) e.live_claims = claims;
  return e;
}

/**
 * Verifies one receipt. Malformed input never throws: it is a FAILED result.
 * `verify` is injectable for tests; by default it is seal-gate's own `verifyReceipt`.
 */
export async function verifySealReceipt(
  receipt: unknown, expect: ReceiptExpectation, opts: { verify?: VerifyReceipt } = {},
): Promise<ReceiptVerification> {
  const findings: ReceiptFinding[] = [];
  const summary = emptySummary();
  const add = (check: string, status: FindingStatus, detail: string) => { findings.push({ check, status, detail }); };
  const done = (): ReceiptVerification => ({ verdict: verdictOf(findings), findings, summary, not_covered: [...NOT_COVERED] });

  if (!isObj(receipt) || receipt.schema_version !== '1' || !Array.isArray(receipt.entries)) {
    add('schema', 'fail', 'not a Seal execution receipt (schema_version 1 with entries)');
    return done();
  }
  summary.run_id = str(receipt.run_id);
  summary.final_state = receipt.final_state === 'DONE' || receipt.final_state === 'BLOCKED' ? receipt.final_state : undefined;

  // 1. Chain and self-consistency, by Seal's own check, against the trusted anchor values.
  let chain: ReceiptCheck;
  try {
    const verify = opts.verify ?? await loadVerifier();
    chain = verify(receipt as never, {
      ...(expect.head_hash ? { head_hash: expect.head_hash } : {}),
      ...(expect.policy_sha256 ? { policy_sha256: expect.policy_sha256 } : {}),
      ...(expect.run_id ? { run_id: expect.run_id } : {}),
    });
  } catch (error) {
    add('chain', 'fail', `the receipt could not be checked: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
    return done();
  }
  if (!chain.valid) {
    add('chain', 'fail', chain.reason);
    return done();
  }
  add('chain', 'pass', 'hash chain unbroken, header matches the entries');
  if (chain.anchored) add('anchor', 'pass', 'head hash matches the stored anchor');
  else add('anchor', 'unknown', 'no stored head hash: the receipt is consistent, but nothing shows it was not rebuilt after the run');

  const entries = receipt.entries as Entry[];
  const policy = isObj(receipt.policy) ? receipt.policy : {};

  // 2. Binding to the approved intent, policy and agent.
  if (typeof policy.task_id !== 'string') add('binding.intent', 'fail', 'not an action-gate receipt: the policy names no task');
  else if (policy.task_id !== expect.intent_id) add('binding.intent', 'fail', `policy is for task ${policy.task_id}, expected ${expect.intent_id}`);
  else add('binding.intent', 'pass', `policy task is ${expect.intent_id}`);
  if (policy.version !== expect.policy_version) add('binding.policy', 'fail', `policy version is ${String(policy.version)}, expected ${expect.policy_version}`);
  else if (expect.policy_id !== undefined && policy.policy_id !== expect.policy_id) add('binding.policy', 'fail', `policy id is ${String(policy.policy_id)}, expected ${expect.policy_id}`);
  else add('binding.policy', 'pass', `policy version ${expect.policy_version}`);
  if (expect.policy_sha256) add('binding.policy_digest', 'pass', 'policy digest matches the stored one');
  else add('binding.policy_digest', 'unknown', 'no stored policy digest: the version label alone does not fix the policy content');
  if (expect.source_revision === undefined) add('binding.source', 'unknown', 'no expected source revision');
  else if (chain.anchored) add('binding.source', 'pass', `source revision ${expect.source_revision} is bound through the anchor record`);
  else add('binding.source', 'unknown', 'a Seal receipt names no source revision; without a stored head hash nothing binds it to one');

  const decisions = new Map<string, { action_id: string; allow: boolean; seq: number }>();
  const outcomesFor = new Map<string, number>();
  const attempts = new Map<string, number>();
  let identityDecisions = 0;
  const unresolved: string[] = [];
  const detectors = new Set<string>();
  const problems: string[] = [];
  let agentMismatch: string | undefined;
  let missingChain: string | undefined;
  let criticalAt: number | undefined;
  let stoppedAfterCritical = false;
  let allowedAfterCritical: string | undefined;
  let rollback = false;
  let close: Obj = {};

  for (const [i, e] of entries.entries()) {
    const body = isObj(e.body) ? e.body : {};
    switch (e.kind) {
      case 'decision': {
        const id = str(body.decision_id);
        const action = str(body.action_id) ?? '(unknown)';
        if (!id || decisions.has(id)) { problems.push(`entry ${i}: decision id ${id ?? '(none)'} is missing or repeated`); break; }
        const allow = body.decision === 'ALLOW';
        if (!allow && body.decision !== 'DENY') { problems.push(`entry ${i}: decision is neither ALLOW nor DENY`); break; }
        decisions.set(id, { action_id: action, allow, seq: i });
        attempts.set(action, (attempts.get(action) ?? 0) + 1);
        summary.decisions++;
        if (Array.isArray(body.detectors)) for (const d of body.detectors) if (typeof d === 'string') detectors.add(d);
        const intent = isObj(body.intent) ? body.intent : undefined;
        if (allow) {
          summary.allowed++;
          if (!intent) { problems.push(`entry ${i}: allowed decision ${id} has no intent`); break; }
          const authority = isObj(intent.authority) ? intent.authority : {};
          if (authority.kind === 'delegation') {
            if (!(Array.isArray(body.authority_chain) && body.authority_chain.length)) {
              missingChain ??= `decision ${id} (action ${action}) was allowed on delegated authority with no authority chain`;
            } else {
              unresolved.push(`decision ${id} rests on a recorded delegation chain that Orca does not resolve against the policy`);
            }
          }
          if (body.authority_envelope !== undefined) {
            unresolved.push(`decision ${id} rests on a sender attestation that Orca does not check`);
          }
          if (criticalAt !== undefined) allowedAfterCritical ??= `decision ${id} (action ${action})`;
        } else {
          summary.denied++;
          const codes = Array.isArray(body.reasons) ? body.reasons.flatMap(r => (isObj(r) && typeof r.code === 'string' ? [r.code] : [])) : [];
          summary.denied_actions.push({ action_id: action, codes });
        }
        if (intent && expect.agent) {
          const a = isObj(intent.agent) ? intent.agent : {};
          if (typeof a.agent_id === 'string') identityDecisions++;
          for (const k of ['agent_id', 'instance_id', 'runtime'] as const) {
            const want = expect.agent[k];
            if (want !== undefined && a[k] !== want) agentMismatch ??= `decision ${id} names ${k} ${String(a[k])}, expected ${want}`;
          }
        }
        if (intent && intent.task_id !== expect.intent_id) agentMismatch ??= `decision ${id} is for task ${String(intent.task_id)}`;
        break;
      }
      case 'outcome': {
        const id = str(body.decision_id) ?? '(unknown)';
        const status = str(body.status);
        if (status && status in summary.outcomes) summary.outcomes[status as keyof ReceiptSummary['outcomes']]++;
        if (body.invalid !== undefined) { problems.push(`entry ${i}: outcome for ${id} is invalid evidence (${String(body.invalid)})`); break; }
        const d = decisions.get(id);
        if (!d || !d.allow) { problems.push(`entry ${i}: outcome for ${id}, which no allowed decision issued`); break; }
        outcomesFor.set(id, (outcomesFor.get(id) ?? 0) + 1);
        for (const k of OUTCOME_BLOCKERS) if (body[k] !== undefined && body[k] !== false) problems.push(`outcome for ${id} records ${k}`);
        if (body.integrity_change !== undefined && body.integrity_change_authorized !== true) problems.push(`outcome for ${id} records an unauthorized tool change`);
        break;
      }
      case 'supervision':
        if (body.event === 'violation' && body.severity === 'critical' && body.ignored === undefined) {
          criticalAt ??= i;
          stoppedAfterCritical = false;
        } else if (body.event === 'containment' && body.action === 'stop' && body.ok === true && criticalAt !== undefined) {
          stoppedAfterCritical = true;
        }
        break;
      case 'rollback':
        rollback = true;
        break;
      case 'close':
        close = body;
        break;
    }
  }
  summary.detectors = [...detectors].sort();

  if (agentMismatch) add('binding.agent', 'fail', agentMismatch);
  else if (!expect.agent) add('binding.agent', 'unknown', 'no expected agent');
  else if (identityDecisions === 0) add('binding.agent', 'unknown', `no decision names an agent, so nothing shows ${expect.agent.agent_id} ran`);
  else add('binding.agent', 'pass', `every decision names agent ${expect.agent.agent_id}`);

  // 3. Completeness: every attempt the observer saw is in the receipt, as many times as it saw it.
  // Seal records a repeated action id as its own decision (a DENY, DUPLICATE_ACTION_ID), so counts matter.
  if (!expect.observed_actions) {
    add('completeness.attempts', 'unknown', 'no independent record of attempts: nothing shows the receipt lists them all');
  } else {
    const seen = new Map<string, number>();
    for (const a of expect.observed_actions) seen.set(a, (seen.get(a) ?? 0) + 1);
    const missing = [...seen].filter(([a, n]) => (attempts.get(a) ?? 0) < n).map(([a, n]) => `${a} (observed ${n}, recorded ${attempts.get(a) ?? 0})`);
    const extra = [...attempts].filter(([a, n]) => n > (seen.get(a) ?? 0)).map(([a, n]) => `${a} (recorded ${n}, observed ${seen.get(a) ?? 0})`);
    if (missing.length) add('completeness.attempts', 'fail', `observed attempt(s) missing from the receipt: ${missing.join(', ')}`);
    else if (extra.length) add('completeness.attempts', 'unknown', `the receipt records attempts the observer did not see: ${extra.join(', ')}`);
    else add('completeness.attempts', 'pass', `all ${expect.observed_actions.length} observed attempts are in the receipt`);
  }

  // 4. Consistency of the final state with the entries. Seal ends BLOCKED in each of these cases,
  // so a DONE receipt that shows one was not produced by the gate as written.
  const pending = [...decisions].filter(([, d]) => d.allow).map(([id]) => id).filter(id => (outcomesFor.get(id) ?? 0) !== 1);
  if (pending.length) problems.push(`allowed decision(s) without exactly one outcome: ${pending.join(', ')}`);
  for (const k of CLOSE_BLOCKERS) if (close[k] !== undefined) problems.push(`close lists ${k}`);
  const capability = isObj(close.capability_state) ? str(close.capability_state.state) : undefined;
  if (rollback && capability === undefined) problems.push('the run rolled back but the close records no capability state');
  // After a rollback only a restore that also revoked every capability is complete; NO_ROLLBACK contradicts it.
  if (rollback && capability !== undefined && capability !== 'RESTORED_AND_REVOKED') problems.push(`capability state is ${capability} after rollback`);
  else if (!rollback && capability !== undefined && !OK_CAPABILITY_STATES.has(capability)) problems.push(`capability state is ${capability}`);
  const supervision = str(close.supervision_state);
  if (supervision && HALTED_SUPERVISION.has(supervision)) problems.push(`supervision is ${supervision}`);
  if (criticalAt !== undefined && !stoppedAfterCritical) problems.push('a critical monitor event has no confirmed stop after it');
  if (allowedAfterCritical) problems.push(`execution continued after a critical monitor event: ${allowedAfterCritical}`);
  if (missingChain) add('authority', 'fail', missingChain);
  else if (unresolved.length) add('authority', 'unknown', unresolved.slice(0, 5).join('; '));

  if (receipt.final_state === 'DONE') {
    if (problems.length) add('consistency', 'fail', `the receipt says DONE but ${problems.slice(0, 5).join('; ')}`);
    else add('consistency', 'pass', 'every allowed action has one outcome and nothing left the run incomplete');
  } else {
    add('final_state', 'blocked', `the run ended BLOCKED${problems.length ? `: ${problems.slice(0, 5).join('; ')}` : ''}`);
  }

  for (const claim of expect.live_claims ?? []) {
    add('live_claim', 'unknown', `"${claim.slice(0, 200)}" is about live infrastructure, which a receipt and local fixtures cannot show`);
  }
  return done();
}

function verdictOf(findings: ReceiptFinding[]): ReceiptVerdict {
  if (findings.some(f => f.status === 'fail')) return 'FAILED';
  if (findings.some(f => f.status === 'blocked')) return 'BLOCKED';
  if (findings.some(f => f.status === 'unknown')) return 'UNKNOWN';
  return 'VERIFIED';
}
