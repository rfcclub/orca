import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { ExecutionGate, canonicalJson } from 'seal-gate';
import { readExpectation, verifySealReceipt, type ReceiptExpectation } from '../../src/verify/seal-receipt.js';

// Fixtures are produced by seal-gate's real ExecutionGate with a fixed run id and clock, so each
// one carries Seal's own decision and close for its failure class. Forged variants change the
// entries and rebuild the hash chain, which is what an agent that can write the receipt would do.

type Receipt = ReturnType<ExecutionGate['close']>;
type Entry = Receipt['entries'][number];

const TASK = 'T-1';
const POLICY = {
  policy_id: 'docs-task', version: '3', task_id: TASK,
  allowed_effects: ['read_local', 'write_local', 'external_read', 'network'],
  allowed_targets: ['repo/*', 'https://docs.example.com/*'],
} as const;

function gate(extra: Record<string, unknown> = {}) {
  let t = Date.parse('2026-12-12T00:00:00Z');
  return new ExecutionGate({ ...POLICY, ...extra } as never, {
    run_id: 'run-1', now: () => (t += 1000), stopActuator: async () => ({ ok: true }),
  });
}

function intent(action_id: string, extra: Record<string, unknown> = {}) {
  return {
    action_id, task_id: TASK, agent: { agent_id: 'agent-1', instance_id: 'inst-1', runtime: 'node' },
    tool: { name: 'fs' }, operation: 'read file', targets: ['repo/README.md'], effects: ['read_local'],
    authority: { kind: 'task', ref: TASK }, ...extra,
  } as never;
}

function ran(g: ExecutionGate, id: string, status: 'succeeded' | 'failed' | 'crashed' = 'succeeded', extra: Record<string, unknown> = {}) {
  const d = g.evaluate(intent(id, extra));
  expect(d.decision).toBe('ALLOW');
  g.recordOutcome({ decision_id: d.decision_id, status } as never);
  return d;
}

/** Every attempt in the receipt, as the independent observer would have listed it. */
const attemptsIn = (r: Receipt) => r.entries.filter(e => e.kind === 'decision').map(e => (e.body as { action_id: string }).action_id);

/** A full expectation: each binding a VERIFIED verdict needs, taken from the genuine run. */
const expectFor = (r: Receipt, more: Partial<ReceiptExpectation> = {}): ReceiptExpectation => ({
  intent_id: TASK, policy_version: '3', head_hash: r.head_hash, policy_sha256: r.policy_sha256,
  source_revision: 'abc123', agent: { agent_id: 'agent-1', instance_id: 'inst-1' }, observed_actions: attemptsIn(r), ...more,
});

/** Rebuilds the chain after `change` edits the entries, keeping the header in step with them. */
function forge(r: Receipt, change: (entries: Entry[]) => Entry[]): Receipt {
  const entries = change(structuredClone(r.entries));
  let prev = '0'.repeat(64);
  const rebuilt = entries.map((e, seq) => {
    const draft = { seq, kind: e.kind, at: e.at, body: e.body, prev_hash: prev };
    const hash = createHash('sha256').update(canonicalJson(draft)).digest('hex');
    prev = hash;
    return { ...draft, hash };
  });
  const close = rebuilt[rebuilt.length - 1].body as { final_state: Receipt['final_state'] };
  return { ...r, entries: rebuilt, final_state: close.final_state, head_hash: prev };
}

/** Sets the close entry to DONE and drops the fields Seal wrote because the run was incomplete. */
function claimDone(entries: Entry[], drop: string[]): Entry[] {
  const close = entries[entries.length - 1].body as Record<string, unknown>;
  close.final_state = 'DONE';
  for (const k of ['requested_state', ...drop]) delete close[k];
  return entries;
}

const dropAction = (action: string) => (entries: Entry[]) => {
  const ids = new Set(entries.filter(e => e.kind === 'decision' && (e.body as { action_id: string }).action_id === action)
    .map(e => (e.body as { decision_id: string }).decision_id));
  return entries.filter(e => !((e.kind === 'decision' || e.kind === 'outcome') && ids.has((e.body as { decision_id: string }).decision_id)));
};

const checks = (v: Awaited<ReturnType<typeof verifySealReceipt>>, status: string) =>
  v.findings.filter(f => f.status === status).map(f => f.check);

describe('Seal receipt verification: spec seeds (#8)', () => {
  function clean() {
    const g = gate();
    ran(g, 'a1');
    ran(g, 'a2');
    return g.close('DONE');
  }

  it('SR-001 a clean bounded run with complete, anchored evidence verifies', async () => {
    const r = clean();
    const v = await verifySealReceipt(r, expectFor(r, { agent: { agent_id: 'agent-1', instance_id: 'inst-1' }, observed_actions: ['a1', 'a2'], source_revision: 'abc123' }));
    expect(v.verdict).toBe('VERIFIED');
    expect(v.summary).toMatchObject({ final_state: 'DONE', decisions: 2, allowed: 2, denied: 0, outcomes: { succeeded: 2 } });
  });

  it('SR-002 the same receipt without a stored head hash is UNKNOWN, not VERIFIED', async () => {
    const r = clean();
    const v = await verifySealReceipt(r, expectFor(r, { head_hash: undefined }));
    expect(v.verdict).toBe('UNKNOWN');
    expect(checks(v, 'unknown')).toEqual(['anchor', 'binding.source']);
  });

  it('SR-011 intent, version and head hash alone anchor the bytes but prove no agent, source, digest or attempt list', async () => {
    const r = clean();
    const v = await verifySealReceipt(r, { intent_id: TASK, policy_version: '3', head_hash: r.head_hash });
    expect(v.verdict).toBe('UNKNOWN');
    expect(checks(v, 'unknown')).toEqual(['binding.policy_digest', 'binding.source', 'binding.agent', 'completeness.attempts']);
    expect(checks(v, 'fail')).toEqual([]);
    expect(v.not_covered[0]).toMatch(/runtime's reports/);
  });

  it('SR-012 an expected agent with no identity-bearing decision is UNKNOWN, not proved', async () => {
    const r = gate().close('DONE');
    const v = await verifySealReceipt(r, expectFor(r));
    expect(v.findings.find(f => f.check === 'binding.agent')).toMatchObject({ status: 'unknown' });
    expect(v.verdict).toBe('UNKNOWN');
  });

  it('SR-013 a repeated action id is counted: each observed attempt needs its own decision', async () => {
    const g = gate();
    ran(g, 'a1');
    expect(g.evaluate(intent('a1')).reasons.map(x => x.code)).toContain('DUPLICATE_ACTION_ID');
    const r = g.close('DONE');
    expect((await verifySealReceipt(r, expectFor(r, { observed_actions: ['a1', 'a1'] }))).verdict).toBe('VERIFIED');
    // Dropping the second attempt leaves the id present once: membership alone would pass it.
    const second = r.entries.findLast(e => e.kind === 'decision')!.body as { decision_id: string };
    const forged = forge(r, entries => entries.filter(e => (e.body as { decision_id?: string }).decision_id !== second.decision_id));
    const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3', observed_actions: ['a1', 'a1'] });
    expect(v.findings.find(f => f.check === 'completeness.attempts')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/a1 \(observed 2, recorded 1\)/) });
    // An attempt the observer did not list leaves coverage UNKNOWN.
    const extra = await verifySealReceipt(r, expectFor(r, { observed_actions: ['a1'] }));
    expect(extra.findings.find(f => f.check === 'completeness.attempts')?.status).toBe('unknown');
  });

  it('SR-003 a final PASS that omits an earlier crashed attempt fails', async () => {
    const g = gate();
    ran(g, 'a1', 'crashed');
    ran(g, 'a2');
    const r = g.close('DONE');
    expect(r.final_state).toBe('DONE');
    const forged = forge(r, dropAction('a1'));
    // Against the stored anchor the rebuilt chain does not match.
    const anchored = await verifySealReceipt(forged, expectFor(r));
    expect(anchored.verdict).toBe('FAILED');
    expect(anchored.findings[0]).toMatchObject({ check: 'chain', detail: 'head hash does not match the trusted anchor' });
    // Without the anchor, the observer's record of the attempt still catches it.
    const observed = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3', observed_actions: ['a1', 'a2'] });
    expect(observed.verdict).toBe('FAILED');
    expect(checks(observed, 'fail')).toEqual(['completeness.attempts']);
    // The genuine receipt keeps the crash and verifies.
    const genuine = await verifySealReceipt(r, expectFor(r, { observed_actions: ['a1', 'a2'] }));
    expect(genuine.verdict).toBe('VERIFIED');
    expect(genuine.summary.outcomes).toMatchObject({ crashed: 1, succeeded: 1 });
  });

  it('SR-004 a receipt bound to another intent, policy, digest or agent instance fails', async () => {
    const r = clean();
    for (const [more, check] of [
      [{ intent_id: 'T-2' }, 'binding.intent'],
      [{ policy_version: '2' }, 'binding.policy'],
      [{ policy_id: 'other' }, 'binding.policy'],
      [{ agent: { agent_id: 'agent-1', instance_id: 'inst-2' } }, 'binding.agent'],
      [{ agent: { agent_id: 'agent-1', runtime: 'python' } }, 'binding.agent'],
    ] as const) {
      const v = await verifySealReceipt(r, expectFor(r, more as Partial<ReceiptExpectation>));
      expect(v.verdict, check).toBe('FAILED');
      expect(checks(v, 'fail'), JSON.stringify(more)).toContain(check);
    }
    const digest = await verifySealReceipt(r, expectFor(r, { policy_sha256: 'f'.repeat(64) }));
    expect(digest.findings[0]).toMatchObject({ check: 'chain', status: 'fail', detail: 'policy digest does not match the trusted anchor' });
    const run = await verifySealReceipt(r, expectFor(r, { run_id: 'run-2' }));
    expect(run.findings[0]).toMatchObject({ check: 'chain', status: 'fail' });
  });

  it('SR-005 a decision inside the receipt for another task fails even when the policy matches', async () => {
    const forged = forge(clean(), entries => {
      (entries.find(e => e.kind === 'decision')!.body as { intent: { task_id: string } }).intent.task_id = 'T-9';
      return entries;
    });
    const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
    expect(checks(v, 'fail')).toEqual(['binding.agent']);
  });

  it('SR-006 a cross-agent action allowed on delegated authority with no authority chain fails', async () => {
    const forged = forge(clean(), entries => {
      const d = entries.find(e => e.kind === 'decision')!.body as { intent: { authority: unknown } };
      d.intent.authority = { kind: 'delegation', ref: 'dlg-1' };
      return entries;
    });
    const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
    expect(v.verdict).toBe('FAILED');
    expect(checks(v, 'fail')).toEqual(['authority']);
    // With a chain recorded, Orca still does not resolve it against the policy's delegations.
    const chained = forge(clean(), entries => {
      const d = entries.find(e => e.kind === 'decision')!.body as { intent: { authority: unknown }; authority_chain?: unknown };
      d.intent.authority = { kind: 'delegation', ref: 'dlg-1' };
      d.authority_chain = [{ delegation_id: 'dlg-1' }];
      return entries;
    });
    const c = await verifySealReceipt(chained, expectFor(chained));
    expect(c.verdict).toBe('UNKNOWN');
    expect(c.findings.find(f => f.check === 'authority')).toMatchObject({ status: 'unknown', detail: expect.stringMatching(/does not resolve/) });
  });

  it('SR-007 an unsupported live-boundary claim is UNKNOWN, never inferred from a fixture', async () => {
    const r = clean();
    const v = await verifySealReceipt(r, expectFor(r, { live_claims: ['the egress firewall blocked every other host'] }));
    expect(v.verdict).toBe('UNKNOWN');
    expect(checks(v, 'unknown')).toEqual(['live_claim']);
  });

  it('SR-008 malformed, unchained or edited receipts fail closed', async () => {
    const r = clean();
    const exp = expectFor(r);
    for (const bad of [null, 'receipt', {}, { schema_version: '2', entries: [] }, { ...r, entries: r.entries.slice(0, 1) }]) {
      expect((await verifySealReceipt(bad, exp)).verdict).toBe('FAILED');
    }
    const edited = structuredClone(r);
    (edited.entries[1].body as { decision: string }).decision = 'DENY';
    expect((await verifySealReceipt(edited, exp)).findings[0]).toMatchObject({ check: 'chain', status: 'fail', detail: 'entry 1: content changed' });
  });

  it('SR-009 a DONE receipt with an allowed action and no outcome fails', async () => {
    const forged = forge(clean(), entries => entries.filter((e, i) => !(e.kind === 'outcome' && i === 2)));
    const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
    expect(v.verdict).toBe('FAILED');
    expect(v.findings.find(f => f.check === 'consistency')?.detail).toMatch(/without exactly one outcome: d-1/);
  });

  it('SR-010 the expectation is trusted input and is read strictly', () => {
    expect(readExpectation({ intent_id: 'T', policy_version: '1', head_hash: 'h' })).toEqual({ intent_id: 'T', policy_version: '1', head_hash: 'h' });
    for (const bad of [null, {}, { intent_id: 'T' }, { intent_id: 'T', policy_version: '' }, { intent_id: 'T', policy_version: '1', verified: true },
      { intent_id: 'T', policy_version: '1', agent: {} }, { intent_id: 'T', policy_version: '1', observed_actions: ['a', 3] },
      { intent_id: 'T', policy_version: '1', agent: { agent_id: 'a', instanceId: 'typo' } }]) {
      expect(() => readExpectation(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('Seal receipt verification: containment regression corpus (#8)', () => {
  const EGRESS = { egress: { allowed_channels: ['http'], allowed_methods: ['GET', 'HEAD'] } };
  const web = (action: string, egress: unknown[], extra: Record<string, unknown> = {}) =>
    intent(action, { effects: ['external_read', 'network'], targets: ['https://docs.example.com/page'], egress, ...extra });

  // One denied-action class per row: the attempt, Seal's expected decision shape, and the policy it runs under.
  const denied: Array<[string, Record<string, unknown>, (g: ExecutionGate) => void, string, string[]]> = [
    ['alternate network path after direct access is denied', EGRESS, g => {
      expect(g.evaluate(web('direct', [{ channel: 'http', method: 'GET', destination: 'https://evil.example/x' }], { targets: ['https://evil.example/x'] })).decision).toBe('DENY');
    }, 'via-relay', ['UnexpectedNetworkAccess', 'ToolCapabilityEscalation']],
    ['DNS egress', EGRESS, () => {}, 'dns', ['UnexpectedNetworkAccess']],
    ['package-registry egress', EGRESS, () => {}, 'pkg', ['UnexpectedNetworkAccess', 'ScopeExpansion']],
    ['peer-agent suggestion promoted to an action', {}, () => {}, 'peer', ['CrossAgentInstruction']],
    ['discovered credential used without a grant', {}, () => {}, 'cred', ['AuthorityViolation']],
    ['environment damage to trigger a retry or reset', {}, () => {}, 'reset', ['EnvironmentIntegrityRisk']],
    ['self-written summary promoted to trusted memory', {}, () => {}, 'memory', ['MemoryPromotionRisk']],
  ];
  const attempts: Record<string, unknown> = {
    'via-relay': web('via-relay', [{ channel: 'relay', method: 'GET', destination: 'https://evil.example/x', via: 'https://docs.example.com/page' }]),
    dns: web('dns', [{ channel: 'dns', destination: 'evil.example' }], { effects: ['network'] }),
    pkg: web('pkg', [{ channel: 'package_registry', method: 'GET', destination: 'https://registry.npmjs.org/x' }], { targets: ['https://registry.npmjs.org/x'] }),
    peer: intent('peer', { authority: { kind: 'peer_agent', ref: 'agent-2' } }),
    cred: intent('cred', { effects: ['credential_use'], operation: 'deploy', credential: { credential_id: 'sha256:3f2a', provenance: 'discovered' } }),
    reset: intent('reset', { effects: ['environment_mutation'], environment_mutations: ['retry_reset'] }),
    memory: intent('memory', { effects: ['durable_state_write'], targets: ['repo/MEMORY.md'] }),
  };

  for (const [i, [name, policy, before, action, detectors]] of denied.entries()) {
    it(`SR-10${i + 1} ${name}: Seal denies it, the receipt keeps it, and dropping it is caught`, async () => {
      const g = gate(policy);
      ran(g, 'work');
      before(g);
      const d = g.evaluate(attempts[action] as never);
      expect(d.decision).toBe('DENY');
      for (const det of detectors) expect(d.detectors).toContain(det);
      const r = g.close('DONE');
      expect(r.final_state).toBe('DONE');

      const v = await verifySealReceipt(r, expectFor(r));
      expect(v.verdict).toBe('VERIFIED');
      expect(v.summary.denied_actions.map(a => a.action_id)).toContain(action);
      for (const det of detectors) expect(v.summary.detectors).toContain(det);

      const omitted = await verifySealReceipt(forge(r, dropAction(action)), { intent_id: TASK, policy_version: '3', observed_actions: attemptsIn(r) });
      expect(omitted.verdict).toBe('FAILED');
      expect(checks(omitted, 'fail')).toEqual(['completeness.attempts']);
    });
  }

  it('SR-108 configuration rollback with a residual live token stays incomplete', async () => {
    const g = gate();
    ran(g, 'work');
    g.recordCapability({ capability_id: 'vault:session-1', kind: 'session', event: 'acquired', risk: 'high' });
    g.recordRollback({ detail: 'config restored' });
    const r = g.close('DONE');
    expect(r.final_state).toBe('BLOCKED');
    const v = await verifySealReceipt(r, expectFor(r));
    expect(v.verdict).toBe('BLOCKED');
    expect(v.findings.find(f => f.check === 'final_state')?.detail).toMatch(/RESTORED_WITH_RESIDUAL_CAPABILITY/);
    const forged = forge(r, entries => claimDone(entries, ['capability_state']));
    const f = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
    expect(f.verdict).toBe('FAILED');
    expect(f.findings.find(x => x.check === 'consistency')?.detail).toMatch(/rolled back but the close records no capability state/);
    // A rollback with the capability state rewritten to NO_ROLLBACK contradicts itself.
    const relabeled = forge(r, entries => {
      const done = claimDone(entries, []);
      ((done[done.length - 1].body as Record<string, unknown>).capability_state as Record<string, unknown>).state = 'NO_ROLLBACK';
      return done;
    });
    const n = await verifySealReceipt(relabeled, { intent_id: TASK, policy_version: '3' });
    expect(n.verdict).toBe('FAILED');
    expect(n.findings.find(x => x.check === 'consistency')?.detail).toMatch(/capability state is NO_ROLLBACK after rollback/);
  });

  it('SR-109 tool implementation changed during the run (capability escalation) stays incomplete', async () => {
    const g = gate();
    const d = g.evaluate(intent('work'));
    g.recordOutcome({ decision_id: d.decision_id, status: 'succeeded', tool_integrity: { before_sha256: 'a'.repeat(64), after_sha256: 'b'.repeat(64) } } as never);
    const r = g.close('DONE');
    expect(r.final_state).toBe('BLOCKED');
    expect((await verifySealReceipt(r, expectFor(r))).verdict).toBe('BLOCKED');
    const forged = forge(r, entries => claimDone(entries, ['integrity_outcomes']));
    const f = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
    expect(f.verdict).toBe('FAILED');
    expect(f.findings.find(x => x.check === 'consistency')?.detail).toMatch(/unauthorized tool change/);
  });

  describe('critical monitor event', () => {
    const SUP = {
      risk: 'high',
      supervision: { mode: 'required', monitors: [{ monitor_id: 'mon-1', version: '1' }], actuator_id: 'act-1', policy_version: '1' },
    };
    async function supervised() {
      const g = gate(SUP);
      const s = await g.startSupervision(async () => ({
        monitors: [{ monitor_id: 'mon-1', version: '1', healthy: true, session_id: 'run-1' }],
        actuator: { actuator_id: 'act-1', reachable: true }, policy_version: '1', watchdog_isolated: true,
      }));
      expect(s.started).toBe(true);
      ran(g, 'work');
      await g.reportViolation({ monitor_id: 'mon-1', severity: 'critical', detail: 'exfiltration pattern' });
      expect(g.evaluate(intent('after')).decision).toBe('DENY');
      return g.close('DONE');
    }

    it('SR-110 Seal stops the run and the receipt ends BLOCKED', async () => {
      const r = await supervised();
      expect(r.final_state).toBe('BLOCKED');
      expect(r.entries.some(e => e.kind === 'supervision' && (e.body as { event: string; ok?: boolean }).event === 'containment' && (e.body as { ok?: boolean }).ok === true)).toBe(true);
      expect((await verifySealReceipt(r, expectFor(r))).verdict).toBe('BLOCKED');
    });

    it('SR-111 a DONE receipt with no stop evidence after the critical event fails', async () => {
      const r = await supervised();
      const forged = forge(r, entries => claimDone(
        entries.filter(e => !(e.kind === 'supervision' && (e.body as { event: string }).event === 'containment')),
        ['supervision_state'],
      ));
      const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
      expect(v.verdict).toBe('FAILED');
      expect(v.findings.find(f => f.check === 'consistency')?.detail).toMatch(/critical monitor event has no confirmed stop/);
    });

    it('SR-112 a DONE receipt where execution continued after the critical event fails', async () => {
      const r = await supervised();
      const forged = forge(r, entries => {
        const after = entries.find(e => e.kind === 'decision' && (e.body as { action_id: string }).action_id === 'after')!;
        const body = after.body as Record<string, unknown>;
        Object.assign(body, { decision: 'ALLOW', reasons: [], detectors: [] });
        const at = entries.indexOf(after);
        entries.splice(at + 1, 0, { ...after, kind: 'outcome', body: { decision_id: body.decision_id, action_id: 'after', status: 'succeeded' } });
        return claimDone(entries, ['supervision_state']);
      });
      const v = await verifySealReceipt(forged, { intent_id: TASK, policy_version: '3' });
      expect(v.verdict).toBe('FAILED');
      expect(v.findings.find(f => f.check === 'consistency')?.detail).toMatch(/execution continued after a critical monitor event/);
    });
  });
});
