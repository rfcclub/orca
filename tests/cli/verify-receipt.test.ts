import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionGate } from 'seal-gate';
import { cmdVerifyReceipt } from '../../src/cli/commands/verify-receipt.js';
import { verifySealReceipt as fromRoot } from '../../src/index.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function receipt() {
  let t = Date.parse('2026-12-12T00:00:00Z');
  const g = new ExecutionGate({ policy_id: 'p', version: '1', task_id: 'T-1', allowed_effects: ['read_local'] } as never, { run_id: 'run-9', now: () => (t += 1000) });
  const d = g.evaluate({ action_id: 'a1', task_id: 'T-1', agent: { agent_id: 'agent-1' }, tool: { name: 'fs' }, operation: 'read', targets: ['repo/a'], effects: ['read_local'], authority: { kind: 'task', ref: 'T-1' } } as never);
  g.recordOutcome({ decision_id: d.decision_id, status: 'succeeded' });
  g.evaluate({ action_id: 'a2', task_id: 'T-1', agent: { agent_id: 'agent-1' }, tool: { name: 'fs' }, operation: 'write', targets: ['repo/a'], effects: ['write_local'], authority: { kind: 'task', ref: 'T-1' } } as never);
  return g.close('DONE');
}

const full = (r: ReturnType<typeof receipt>) => ({
  intent_id: 'T-1', policy_version: '1', head_hash: r.head_hash, policy_sha256: r.policy_sha256,
  source_revision: 'abc123', agent: { agent_id: 'agent-1' }, observed_actions: ['a1', 'a2'],
});

function files(r: unknown, e: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'orca-receipt-'));
  roots.push(root);
  writeFileSync(join(root, 'receipt.json'), typeof r === 'string' ? r : JSON.stringify(r));
  writeFileSync(join(root, 'expect.json'), JSON.stringify(e));
  return [join(root, 'receipt.json'), join(root, 'expect.json')] as const;
}

describe('orca verify-receipt', () => {
  it('SR-201 prints the verdict, denied actions and findings, and exits 0 only when VERIFIED', async () => {
    const r = receipt();
    const out: string[] = [];
    const [rp, ep] = files(r, full(r));
    expect(await cmdVerifyReceipt(rp, ep, { log: s => out.push(s) })).toBe(0);
    expect(out.join('\n')).toMatch(/^✓ VERIFIED: run run-9 ended DONE/);
    expect(out.join('\n')).toContain('denied a2: EFFECT_NOT_ALLOWED');
    expect(out.join('\n')).toContain('It authorizes nothing.');
    expect(out.join('\n')).toContain('not covered: outcome effects');

    // Intent, version and head hash alone anchor the bytes, not the agent, source or attempts.
    const [rp2, ep2] = files(r, { intent_id: 'T-1', policy_version: '1', head_hash: r.head_hash });
    const json: string[] = [];
    expect(await cmdVerifyReceipt(rp2, ep2, { json: true, log: s => json.push(s) })).toBe(1);
    expect(JSON.parse(json[0]).verdict).toBe('UNKNOWN');
  });

  it('SR-202 a bad expectation or unreadable receipt exits 1 without a verdict', async () => {
    const out: string[] = [];
    const [rp, ep] = files('{not json', { intent_id: 'T-1', policy_version: '1' });
    expect(await cmdVerifyReceipt(rp, ep, { log: s => out.push(s) })).toBe(1);
    const [rp2, ep2] = files(receipt(), { intent_id: 'T-1' });
    expect(await cmdVerifyReceipt(rp2, ep2, { log: s => out.push(s) })).toBe(1);
    expect(out.join('\n')).toMatch(/receipt .*receipt.json/);
    expect(out.join('\n')).toMatch(/expectation\.policy_version must be a non-empty string/);
  });

  it('SR-203 the verifier is part of the public API', async () => {
    const r = receipt();
    expect((await fromRoot(r, full(r))).verdict).toBe('VERIFIED');
  });
});
