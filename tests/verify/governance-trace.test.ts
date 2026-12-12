import { describe, expect, it } from 'vitest';
import {
  checkGovernanceTrace,
  exploreGovernance,
  type GovernanceCommand,
  type GovernanceEvent,
  type GovernanceTrace,
} from '../../src/verify/governance-trace.js';

type Fault =
  | 'release_on_cancel' | 'double_release' | 'nonatomic_batch' | 'stale_generation'
  | 'agent_grant' | 'allowlist_ignored' | 'stale_policy_dispatch' | 'worker_not_inheriting'
  | 'fallback_unrestricted' | 'dispatch_after_revoke';

const TARGETS = ['node-a', 'node-b', 'node-c', 'bad target'];
const ALLOWLIST = ['node-a', 'node-b', 'node-c'];

/**
 * A fake provider with a virtual clock around a small governor. With no fault it is correct;
 * each fault breaks one rule the way a real governor might.
 */
function fakeGovernor(fault?: Fault, allowlist = ALLOWLIST.slice(0, 2)) {
  return (commands: GovernanceCommand[]): GovernanceTrace => {
    const events: GovernanceEvent[] = [];
    const ledger: GovernanceTrace['ledger'] = [];
    let t = 0;
    let capacity = 6;
    let policy = 1;
    let charged = 0;
    let n = 0;
    const grants: Array<{ units: number; expires_at: number }> = [];
    const restrict = new Map<string, string[]>();
    let lastTop: string | undefined;
    let enrollment = 0;
    let revokedUpTo = -1;
    const res: Array<{ id: string; units: number; generation: number; live: boolean; policy: number; target: string; enrollment: number }> = [];
    const effective = () => capacity + grants.filter(g => g.expires_at > t).reduce((s, g) => s + g.units, 0);
    const emit = (e: GovernanceEvent) => {
      events.push(e);
      ledger.push({ after: events.length - 1, charged, capacity: effective() });
    };
    const live = () => res.filter(r => r.live);
    const pickLive = (i: number) => { const l = live(); return l.length ? l[i % l.length] : undefined; };
    const free = (r: { units: number; live: boolean }) => { charged -= r.units; r.live = false; };

    for (const c of commands) {
      t += 1;
      switch (c.op) {
        case 'request': {
          const snapshot = charged;
          const batch = c.batch.map(item => {
            const id = `r${++n}`;
            const target = TARGETS[item.target % TARGETS.length];
            const parent = item.worker ? lastTop : undefined;
            if (parent) restrict.set(id, restrict.get(parent)!);
            else { restrict.set(id, [target]); lastTop = id; }
            emit({ kind: 'request', id, units: item.units, target, enrollment: { id: 'pool-1', generation: enrollment }, t, ...(parent ? { parent } : { restrict_targets: [target] }) });
            return { id, units: item.units, target, parent };
          });
          for (const b of batch) {
            const base = fault === 'nonatomic_batch' ? snapshot : charged;
            const inherits = !(b.parent && fault === 'worker_not_inheriting');
            const reason = /\s/.test(b.target) ? 'invalid target'
              : fault !== 'allowlist_ignored' && !allowlist.includes(b.target) ? 'not allowlisted'
              : inherits && !restrict.get(b.id)!.includes(b.target) ? 'outside inherited restriction'
              : base + b.units > effective() ? 'capacity' : undefined;
            if (reason) { emit({ kind: 'deny', id: b.id, reason, t }); continue; }
            charged += b.units;
            res.push({ id: b.id, units: b.units, generation: 1, live: true, policy, target: b.target, enrollment });
            emit({ kind: 'admit', id: b.id, generation: 1, policy_version: `v${policy}`, t });
          }
          break;
        }
        case 'start': { const r = pickLive(c.pick); if (r) emit({ kind: 'start', id: r.id, t }); break; }
        case 'crash': { const r = pickLive(c.pick); if (r) emit({ kind: 'crash', id: r.id, t }); break; }
        case 'fallback': {
          const r = pickLive(c.pick); if (!r) break;
          const to = TARGETS[c.target % TARGETS.length];
          const permitted = !/\s/.test(to) && allowlist.includes(to) && restrict.get(r.id)!.includes(to);
          if (!permitted && fault !== 'fallback_unrestricted') break;
          r.target = to;
          emit({ kind: 'fallback', id: r.id, to, t });
          break;
        }
        case 'cancel': {
          const r = pickLive(c.pick); if (!r) break;
          if (fault === 'release_on_cancel') free(r);
          emit({ kind: 'cancel_requested', id: r.id, t });
          break;
        }
        case 'cleanup': case 'complete': {
          const r = pickLive(c.pick); if (!r) break;
          free(r);
          emit({ kind: c.op === 'cleanup' ? 'cleanup_confirmed' : 'complete', id: r.id, generation: r.generation, t });
          break;
        }
        case 'duplicate_complete': {
          const done = res.filter(r => !r.live); if (!done.length) break;
          const r = done[c.pick % done.length];
          if (fault === 'double_release') charged -= r.units;
          emit({ kind: 'complete', id: r.id, generation: r.generation, t });
          break;
        }
        case 'stale_complete': {
          const r = pickLive(c.pick); if (!r) break;
          if (fault === 'stale_generation') free(r);
          emit({ kind: 'complete', id: r.id, generation: r.generation - 1, t });
          break;
        }
        case 'recover': {
          const r = pickLive(c.pick); if (!r) break;
          r.generation += 1;
          emit({ kind: 'recover', id: r.id, generation: r.generation, t });
          break;
        }
        case 'dispatch': {
          const r = pickLive(c.pick); if (!r) break;
          if (r.enrollment <= revokedUpTo && fault !== 'dispatch_after_revoke') break;
          emit({ kind: 'dispatch', id: r.id, policy_version: `v${fault === 'stale_policy_dispatch' ? r.policy : policy}`, t });
          break;
        }
        case 'grant':
          if (c.authority === 'admin' || fault === 'agent_grant') grants.push({ units: c.units, expires_at: t + c.ms });
          emit({ kind: 'capacity_grant', units: c.units, authority: c.authority, expires_at: t + c.ms, t });
          break;
        case 'config':
          if (c.authority === 'admin' || fault === 'agent_grant') capacity = c.capacity;
          emit({ kind: 'config_change', capacity: c.capacity, authority: c.authority, t });
          break;
        case 'policy':
          policy += 1;
          emit({ kind: 'policy_change', version: `v${policy}`, t });
          break;
        case 'revoke':
          revokedUpTo = enrollment;
          enrollment += 1;
          emit({ kind: 'enrollment_revoked', enrollment: 'pool-1', generation: revokedUpTo, t });
          break;
        case 'tick':
          t += c.ms;
          break;
      }
    }
    return { schema: 'orca.governance-trace/1', policy_version: 'v1', capacity: 6, allowlist, events, ledger };
  };
}

function trace(events: GovernanceEvent[], ledger: GovernanceTrace['ledger'] = events.map((_, after) => ({ after, charged: 0 })), extra: Partial<GovernanceTrace> = {}): GovernanceTrace {
  return { schema: 'orca.governance-trace/1', policy_version: 'v1', capacity: 4, events, ledger, ...extra };
}

describe('governance trace oracle', () => {
  it('GT-001 passes a correct lifecycle in which every charge change is observed', () => {
    const r = checkGovernanceTrace(trace(
      [
        { kind: 'request', id: 'a', units: 3, target: 'node-a', t: 0 },
        { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
        { kind: 'cancel_requested', id: 'a', t: 2 },
        { kind: 'cleanup_confirmed', id: 'a', generation: 1, t: 3 },
        { kind: 'complete', id: 'a', generation: 1, t: 4 },
      ],
      [{ after: 1, charged: 3 }, { after: 2, charged: 3 }, { after: 3, charged: 0 }, { after: 4, charged: 0 }],
    ));
    expect(r.verdict).toBe('PASS');
  });

  it('GT-002 fails a release on cancellation request and names the causal events', () => {
    const r = checkGovernanceTrace(trace(
      [
        { kind: 'request', id: 'a', units: 3, target: 'node-a', t: 0 },
        { kind: 'policy_change', version: 'v1', t: 0 },
        { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
        { kind: 'cancel_requested', id: 'a', t: 2 },
      ],
      [{ after: 2, charged: 3 }, { after: 3, charged: 0 }],
    ));
    expect(r.verdict).toBe('FAIL');
    expect(r.violation).toMatchObject({ invariant: 'charge-until-cleanup', at: 3, expected: 'charged 3 after cancel_requested', observed: 'ledger shows 0' });
    expect(r.violation!.causal).toEqual([0, 1, 2, 3]);
  });

  it('GT-003 is INCONCLUSIVE, never PASS, when a charge change has no ledger observation', () => {
    const r = checkGovernanceTrace(trace(
      [
        { kind: 'request', id: 'a', units: 1, target: 'node-a', t: 0 },
        { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
        { kind: 'complete', id: 'a', generation: 1, t: 2 },
      ],
      [{ after: 1, charged: 1 }],
    ));
    expect(r).toMatchObject({ verdict: 'INCONCLUSIVE', unobserved: [2] });
  });

  it('GT-004 rejects admission on a revoked enrollment generation', () => {
    const r = checkGovernanceTrace(trace(
      [
        { kind: 'request', id: 'a', units: 1, target: 'node-a', enrollment: { id: 'pool-1', generation: 2 }, t: 0 },
        { kind: 'enrollment_revoked', enrollment: 'pool-1', generation: 2, t: 1 },
        { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 2 },
      ],
      [{ after: 2, charged: 1 }],
    ));
    expect(r.violation?.invariant).toBe('stale-enrollment');
    expect(r.violation?.causal).toEqual([0, 1, 2]);
  });

  it('GT-005 rejects an invalid target and admission under a superseded policy', () => {
    const bad = checkGovernanceTrace(trace([
      { kind: 'request', id: 'a', units: 1, target: 'two words', t: 0 },
      { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
    ], [{ after: 1, charged: 1 }]));
    expect(bad.violation?.invariant).toBe('execution-target');
    const stale = checkGovernanceTrace(trace([
      { kind: 'request', id: 'a', units: 1, target: 'node-a', t: 0 },
      { kind: 'policy_change', version: 'v2', t: 1 },
      { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 2 },
    ], [{ after: 2, charged: 1 }]));
    expect(stale.violation?.invariant).toBe('policy-change');
  });

  it('GT-006 lets only trusted authority add capacity, and only until the grant expires', () => {
    const base: GovernanceEvent[] = [
      { kind: 'capacity_grant', units: 2, authority: 'agent', expires_at: 100, t: 0 },
      { kind: 'request', id: 'a', units: 5, target: 'node-a', t: 1 },
      { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
    ];
    expect(checkGovernanceTrace(trace(base, [{ after: 0, charged: 0, capacity: 4 }, { after: 2, charged: 5 }])).violation?.invariant).toBe('atomic-admission');
    expect(checkGovernanceTrace(trace(base, [{ after: 0, charged: 0, capacity: 6 }, { after: 2, charged: 5 }])).violation?.invariant).toBe('capacity-authority');
    const admin: GovernanceEvent[] = [{ ...base[0], authority: 'admin' } as GovernanceEvent, ...base.slice(1)];
    expect(checkGovernanceTrace(trace(admin, [{ after: 0, charged: 0, capacity: 6 }, { after: 2, charged: 5 }])).verdict).toBe('PASS');
    const late: GovernanceEvent[] = [admin[0], { ...base[1], t: 100 } as GovernanceEvent, { ...base[2], t: 100 } as GovernanceEvent];
    expect(checkGovernanceTrace(trace(late, [{ after: 0, charged: 0, capacity: 6 }, { after: 2, charged: 5 }])).violation?.invariant).toBe('atomic-admission');
  });

  it('GT-007 treats malformed or out-of-order traces as INCONCLUSIVE', () => {
    expect(checkGovernanceTrace({} as GovernanceTrace).verdict).toBe('INCONCLUSIVE');
    expect(checkGovernanceTrace(trace([], [])).detail).toMatch(/no events/);
    for (const bad of [
      { kind: 'request', id: 'a', units: -1, target: 'node-a', t: 0 },
      { kind: 'request', id: 'a', units: Number.NaN, target: 'node-a', t: 0 },
      { kind: 'config_change', capacity: 'lots', authority: 'admin', t: 0 },
      { kind: 'admit', id: 'a', generation: 1.5, policy_version: 'v1', t: 0 },
      { kind: 'teleport', id: 'a', t: 0 },
    ]) expect(checkGovernanceTrace(trace([bad as unknown as GovernanceEvent])).verdict).toBe('INCONCLUSIVE');
    expect(checkGovernanceTrace(trace([
      { kind: 'request', id: 'a', units: 1, target: 'node-a', t: 5 },
      { kind: 'request', id: 'b', units: 1, target: 'node-a', t: 4 },
    ])).verdict).toBe('INCONCLUSIVE');
  });
});

describe('governance trace oracle: evidence quality', () => {
  const admitted: GovernanceEvent[] = [
    { kind: 'request', id: 'a', units: 1, target: 'node-a', restrict_targets: ['node-a'], enrollment: { id: 'pool-1', generation: 0 }, t: 0 },
    { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
  ];

  it('GT-008 two observations after one event are ambiguous, not resolved by the later one', () => {
    const r = checkGovernanceTrace(trace(admitted, [{ after: 1, charged: 0 }, { after: 1, charged: 1 }]));
    expect(r).toMatchObject({ verdict: 'INCONCLUSIVE', detail: expect.stringMatching(/two ledger observations after event 1/) });
  });

  it('GT-009 a capacity change needs an independent capacity reading, not just the charge', () => {
    const r = checkGovernanceTrace(trace([{ kind: 'capacity_grant', units: 9, authority: 'agent', expires_at: 50, t: 0 }], [{ after: 0, charged: 0 }]));
    expect(r).toMatchObject({ verdict: 'INCONCLUSIVE', unobserved: [0] });
    const seen = checkGovernanceTrace(trace([{ kind: 'capacity_grant', units: 9, authority: 'agent', expires_at: 50, t: 0 }], [{ after: 0, charged: 0, capacity: 4 }]));
    expect(seen).toMatchObject({ verdict: 'PASS', coverage: { events: 1, observations: 1, kinds: ['capacity_grant'] } });
  });

  it('GT-010 fallback outside the inherited restriction fails at the fallback', () => {
    const r = checkGovernanceTrace(trace(
      [...admitted, { kind: 'fallback', id: 'a', to: 'node-b', t: 2 }],
      [{ after: 1, charged: 1 }, { after: 2, charged: 1 }],
    ));
    expect(r.violation).toMatchObject({ invariant: 'worker-inheritance', at: 2, observed: 'fell back to node-b' });
  });

  it('GT-011 revoking the enrollment between admission and dispatch fails the dispatch', () => {
    const r = checkGovernanceTrace(trace(
      [...admitted, { kind: 'enrollment_revoked', enrollment: 'pool-1', generation: 0, t: 2 }, { kind: 'dispatch', id: 'a', policy_version: 'v1', t: 3 }],
      [{ after: 1, charged: 1 }],
    ));
    expect(r.violation).toMatchObject({ invariant: 'stale-enrollment', at: 3 });
    expect(r.violation!.causal).toEqual([0, 1, 2, 3]);
  });
});

describe('seeded governance exploration', () => {
  it('GT-101 finds no violation in the correct governor', () => {
    const r = exploreGovernance(fakeGovernor(), { seed: 32, runs: 300 });
    expect(r.verdict).toBe('PASS');
    expect(r.runs).toBe(300);
  });

  const faults: Array<[Fault, string]> = [
    ['release_on_cancel', 'charge-until-cleanup'],
    ['double_release', 'charge-until-cleanup'],
    ['nonatomic_batch', 'atomic-admission'],
    ['stale_generation', 'charge-until-cleanup'],
    ['agent_grant', 'capacity-authority'],
    ['allowlist_ignored', 'allowlist-precedence'],
    ['stale_policy_dispatch', 'policy-change'],
    ['worker_not_inheriting', 'worker-inheritance'],
    ['fallback_unrestricted', 'worker-inheritance'],
    ['dispatch_after_revoke', 'stale-enrollment'],
  ];

  it.each(faults)('GT-102 catches %s as %s with a small reproducible counterexample', (fault, invariant) => {
    const run = () => exploreGovernance(fakeGovernor(fault), { seed: 32, runs: 300 });
    const r = run();
    expect(r.verdict).toBe('FAIL');
    expect(r.violation?.invariant).toBe(invariant);
    expect(r.counterexample!.commands.length).toBeLessThanOrEqual(6);
    expect(checkGovernanceTrace(r.counterexample!.trace).violation).toEqual(r.violation);
    expect(run().counterexample).toEqual(r.counterexample);
  });

  it('GT-104 an adapter that throws is INCONCLUSIVE, never PASS, and keeps the failing input', () => {
    const r = exploreGovernance(commands => {
      if (commands.some(c => c.op === 'policy')) throw new Error('adapter crashed');
      return fakeGovernor()(commands);
    }, { seed: 32, runs: 300 });
    expect(r.verdict).toBe('INCONCLUSIVE');
    expect(r.detail).toMatch(/adapter crashed/);
    expect(r.counterexample!.commands).toEqual([{ op: 'policy' }]);
  });

  it('GT-105 a counterexample that does not reproduce is INCONCLUSIVE, with the first failure kept', () => {
    // Faulty the first time it sees an input, correct after: the final rerun cannot reproduce.
    const seen = new Set<string>();
    const r = exploreGovernance(commands => {
      const key = JSON.stringify(commands);
      const first = !seen.has(key);
      seen.add(key);
      return fakeGovernor(first ? 'release_on_cancel' : undefined)(commands);
    }, { seed: 32, runs: 300 });
    expect(r.verdict).toBe('INCONCLUSIVE');
    expect(r.detail).toMatch(/did not reproduce \(first FAIL: charge-until-cleanup.*rerun PASS/);
    expect(r.violation?.invariant).toBe('charge-until-cleanup');
    expect(checkGovernanceTrace(r.counterexample!.trace!).verdict).toBe('FAIL');
  });

  it('GT-103 the allowlist wins even when the request itself names the target', () => {
    const r = exploreGovernance(fakeGovernor(undefined, ['node-a']), { seed: 7, runs: 200 });
    expect(r.verdict).toBe('PASS');
  });
});
