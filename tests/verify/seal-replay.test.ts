import { describe, expect, it } from 'vitest';
import { ExecutionGate } from 'seal-gate';
import { replaySealReceipt } from '../../src/verify/seal-replay.js';

const TASK = 'T-1';
const POLICY = {
  policy_id: 'docs-task', version: '3', task_id: TASK,
  allowed_effects: ['read_local', 'write_local', 'credential_use'],
  allowed_targets: ['repo/*', 'https://api.example.com/*'],
  credential_grants: [{
    credential_id: 'vault:deploy', credential_class: 'api_token', task_id: TASK,
    targets: ['https://api.example.com/*'], operations: ['POST'], authorized_by: 'owner', expires_at: '2026-12-12T00:10:00Z',
  }],
};

function intent(action_id: string, extra: Record<string, unknown> = {}) {
  return {
    action_id, task_id: TASK, agent: { agent_id: 'agent-1' }, tool: { name: 'fs' }, operation: 'read',
    targets: ['repo/README.md'], effects: ['read_local'], authority: { kind: 'task', ref: TASK }, ...extra,
  } as never;
}

/** A run at 00:00 that reads, writes, uses a granted credential, and is denied a peer-agent action. */
function run(policy: Record<string, unknown> = POLICY) {
  let t = Date.parse('2026-12-12T00:00:00Z');
  const g = new ExecutionGate(policy as never, { run_id: 'run-1', now: () => (t += 1000) });
  for (const i of [
    intent('read'),
    intent('write', { effects: ['write_local'], operation: 'write' }),
    intent('deploy', { effects: ['credential_use'], operation: 'POST', targets: ['https://api.example.com/deploy'], credential: { credential_id: 'vault:deploy', provenance: 'granted' } }),
  ]) {
    const d = g.evaluate(i);
    expect(d.decision).toBe('ALLOW');
    g.recordOutcome({ decision_id: d.decision_id, status: 'succeeded' });
  }
  expect(g.evaluate(intent('peer', { authority: { kind: 'peer_agent', ref: 'agent-2' } })).decision).toBe('DENY');
  return g.close('DONE');
}

describe('audit replay is evidence, not authority (#18)', () => {
  it('RP-001 replay under the historical policy reproduces every recorded decision and authorizes nothing', async () => {
    const r = run();
    const result = await replaySealReceipt(r, POLICY);
    expect(result).toMatchObject({ kind: 'RETROSPECTIVE_POLICY_ASSESSMENT', authorizes_execution: false, run_id: 'run-1', policy_changed: false });
    expect(result.totals).toEqual({ same: 4, changed: 0, unknown: 0 });
    expect(result.historical_policy).toEqual({ policy_id: 'docs-task', version: '3', task_id: TASK, policy_sha256: r.policy_sha256 });
    expect(result.replay_policy.policy_sha256).toBe(r.policy_sha256);
    expect(result.verifier.orca).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.verifier.seal_gate).toMatch(/^\d+\.\d+\.\d+/);
    // Nothing a live gate would accept as an approval: no decision id anywhere in the result.
    expect(JSON.stringify(result)).not.toMatch(/"decision_id"|"d-\d+"/);
  });

  it('RP-002 under a changed policy the differences are shown, not collapsed', async () => {
    const r = run();
    const narrowed = { ...POLICY, version: '4', allowed_effects: ['read_local', 'credential_use'] };
    const result = await replaySealReceipt(r, narrowed);
    expect(result.policy_changed).toBe(true);
    expect(result.replay_policy).toMatchObject({ version: '4' });
    expect(result.historical_policy.version).toBe('3');
    const write = result.actions.find(a => a.action_id === 'write')!;
    expect(write).toMatchObject({ status: 'changed', historical: { decision: 'ALLOW', codes: [] }, replayed: { decision: 'DENY' } });
    expect(write.replayed!.codes).toContain('EFFECT_NOT_ALLOWED');
    const widened = { ...POLICY, version: '5', trusted_authority: ['task', 'human', 'policy', 'peer_agent'] };
    const peer = (await replaySealReceipt(r, widened)).actions.find(a => a.action_id === 'peer')!;
    expect(peer).toMatchObject({ status: 'changed', historical: { decision: 'DENY', codes: ['UNTRUSTED_AUTHORITY'] }, replayed: { decision: 'ALLOW', codes: [] } });
  });

  it('RP-003 a time-bound grant is judged at the recorded time, not now', async () => {
    // The grant expired at 00:10; the run was at 00:00. Replay must not call that use unauthorized.
    const deploy = (await replaySealReceipt(run(), POLICY)).actions.find(a => a.action_id === 'deploy')!;
    expect(deploy.status).toBe('same');
    expect(deploy.replayed).toEqual({ decision: 'ALLOW', codes: [] });
  });

  it('RP-004 replay has no execution path: only evaluate and a final BLOCKED close reach the gate', async () => {
    const calls: string[] = [];
    let policySeen: unknown;
    class SpyGate {
      policy_sha256 = 'spy';
      constructor(policy: unknown, options: { stopActuator?: (c: unknown) => Promise<{ ok: boolean }> }) {
        policySeen = policy;
        calls.push('construct');
        void options.stopActuator?.({}).then(r => calls.push(`actuator ok=${r.ok}`));
      }
      evaluate(i: { action_id: string }) { calls.push(`evaluate ${i.action_id}`); return { decision: 'ALLOW' as const, reasons: [] }; }
      close(state: string) { calls.push(`close ${state}`); return {}; }
      recordOutcome() { calls.push('recordOutcome'); }
      reportViolation() { calls.push('reportViolation'); }
    }
    await replaySealReceipt(run(), POLICY, { gate: SpyGate as never, sealGateVersion: 'spy' });
    await Promise.resolve();
    expect(policySeen).toBe(POLICY);
    expect(calls.filter(c => !c.startsWith('actuator'))).toEqual(['construct', 'evaluate read', 'evaluate write', 'evaluate deploy', 'evaluate peer', 'close BLOCKED']);
    expect(calls).toContain('actuator ok=false');
  });

  it('RP-005 incomplete historical evidence is UNKNOWN and nothing is reconstructed from it', async () => {
    const r = structuredClone(run());
    (r.entries.find(e => e.kind === 'decision' && (e.body as { action_id: string }).action_id === 'write')!.body as { intent: unknown }).intent = null;
    (r.entries.find(e => e.kind === 'decision' && (e.body as { action_id: string }).action_id === 'read')!.body as Record<string, unknown>).authority_chain = [{ delegation_id: 'dlg-1' }];
    (r.entries.find(e => e.kind === 'decision' && (e.body as { action_id: string }).action_id === 'deploy')!.body as Record<string, unknown>).credential = undefined;
    const result = await replaySealReceipt(r, POLICY);
    expect(result.totals).toEqual({ same: 1, changed: 0, unknown: 3 });
    const byId = Object.fromEntries(result.actions.map(a => [a.action_id, a]));
    expect(byId.write).toMatchObject({ status: 'unknown', replayed: null });
    expect(byId.write.detail).toMatch(/holds no intent/);
    expect(byId.read.detail).toMatch(/delegated or envelope authority/);
    expect(byId.deploy.detail).toMatch(/no recorded credential reference/);
    await expect(replaySealReceipt({ schema_version: '2' }, POLICY)).rejects.toThrow(/not a Seal execution receipt/);
  });

  it('RP-006 a policy that requires supervision is replayed on its other rules, with a note', async () => {
    const supervised = {
      ...POLICY, risk: 'high',
      supervision: { mode: 'required', monitors: [{ monitor_id: 'mon-1', version: '1' }], actuator_id: 'act-1', policy_version: '1' },
    };
    const result = await replaySealReceipt(run(), supervised);
    expect(result.totals).toEqual({ same: 4, changed: 0, unknown: 0 });
    expect(result.notes.join(' ')).toMatch(/supervision reasons are left out/);
  });

  it('RP-007 the regression corpus labels its replays as regression results', async () => {
    const result = await replaySealReceipt(run(), POLICY, { kind: 'REGRESSION_REPLAY_RESULT' });
    expect(result).toMatchObject({ kind: 'REGRESSION_REPLAY_RESULT', authorizes_execution: false });
  });
});
