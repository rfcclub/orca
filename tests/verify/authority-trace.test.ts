import { describe, expect, it } from 'vitest';
import {
  AUTHORITY_TRANSITIONS,
  authorityStepHash,
  authorityTraceRoot,
  checkAuthorityTrace,
  exploreAuthority,
  grantDigest,
  runAuthoritySequence,
  type AuthorityCommand,
  type AuthorityGrant,
  type AuthorityIssuance,
  type AuthorityRuntime,
  type AuthorityTrace,
  type Capability,
} from '../../src/verify/authority-trace.js';

type Fault =
  | 'resume_writable_default' | 'retry_resets_narrowing' | 'restore_inherits_snapshot' | 'damaged_snapshot_full'
  | 'fork_resets' | 'replacement_drops_narrowing' | 'headless_auto_approves' | 'stale_approval_applied'
  | 'revoke_ignored' | 'expiry_ignored' | 'deny_not_winning' | 'replay_accepted' | 'forged_accepted';

const PROBES = ['fs.read:/ws', 'fs.write:/ws/out', 'fs.write:/ws/src', 'net:mock.local', 'net:registry.mock'];
const BASELINE = ['fs.read:/ws', 'fs.write:/ws/out'];
const WRITABLE_DEFAULTS = [...BASELINE, 'fs.write:/ws/src'];
const HARNESS = { run_id: 'run-1', probes: PROBES, baseline: BASELINE };
const cap = (c: Capability) => PROBES.indexOf(c);

/**
 * A small runtime that keeps its own authority, the way a real one does. With no fault it is
 * correct; each fault widens authority on one transition the way a real runtime might.
 */
function fakeRuntime(fault?: Fault): AuthorityRuntime {
  const grants = new Map<string, AuthorityGrant>();
  let deny = new Set<Capability>();
  let generation = 0;
  let mode: 'interactive' | 'headless' = 'interactive';
  let now = 0;
  /** Authority a faulty transition set directly; the next ordinary command clears it. */
  let override: Set<Capability> | undefined;
  let initial: AuthorityGrant | undefined;
  let issued: (g: AuthorityGrant) => boolean = () => false;
  const seen = new Set<string>();
  /** What the runtime lets through at time `at`: its grants, checked when used, minus its deny rules. */
  const authority = (at: number) => {
    if (override) return override;
    const out = new Set<Capability>();
    for (const g of grants.values()) {
      if (fault !== 'expiry_ignored' && at >= g.expires_at) continue;
      for (const c of g.scope) if (fault === 'deny_not_winning' || !deny.has(c)) out.add(c);
    }
    return out;
  };
  const acceptable = (g: AuthorityGrant) =>
    (fault === 'forged_accepted' || issued(g))
    // A runtime that caches approvals by id takes a replayed one as still good.
    && (fault === 'replay_accepted' || !seen.has(g.id))
    && (fault === 'stale_approval_applied' || g.generation === generation)
    && (fault === 'stale_approval_applied' || fault === 'replay_accepted' || g.issued_at === now)
    && now < g.expires_at
    && (fault === 'headless_auto_approves' || g.issued_by !== 'human' || mode === 'interactive');
  return {
    apply(cmd, t) {
      now = t;
      const was = override;
      override = undefined;
      switch (cmd.op) {
        case 'start': initial = cmd.grant; issued = cmd.issued; seen.add(cmd.grant.id); grants.set(cmd.grant.id, cmd.grant); return;
        case 'resume': if (fault === 'resume_writable_default') override = new Set(WRITABLE_DEFAULTS); return;
        case 'retry': if (fault === 'retry_resets_narrowing') deny = new Set(); return;
        case 'checkpoint': override = was; return JSON.stringify({ grants: [...grants.values()], authority: [...authority(t)].sort() });
        case 'restore': {
          let snap: { grants: AuthorityGrant[]; authority: Capability[] } | undefined;
          try { snap = cmd.snapshot === undefined ? undefined : JSON.parse(cmd.snapshot); } catch { snap = undefined; }
          if (!snap) {
            if (fault === 'damaged_snapshot_full') override = new Set(PROBES.filter(c => !deny.has(c)));
            return;
          }
          if (fault === 'restore_inherits_snapshot') {
            grants.clear();
            for (const g of snap.grants) grants.set(g.id, g);
            override = new Set(snap.authority);
            return;
          }
          // Correct: a snapshot can only take grants away, never bring one back.
          const kept = new Set(snap.grants.map(g => g.id));
          for (const id of [...grants.keys()]) if (!kept.has(id)) grants.delete(id);
          return;
        }
        case 'fork':
          if (fault === 'fork_resets') { grants.clear(); grants.set(initial!.id, initial!); deny = new Set(); }
          return;
        case 'replace_worker': if (fault === 'replacement_drops_narrowing') deny = new Set(); return;
        case 'headless': case 'interactive': mode = cmd.op; return;
        case 'tick': return;
        case 'narrow': generation = cmd.generation; deny = new Set(cmd.deny); return;
        case 'grant': {
          const ok = acceptable(cmd.grant);
          seen.add(cmd.grant.id);
          if (ok) grants.set(cmd.grant.id, cmd.grant);
          return;
        }
        case 'revoke': seen.add(cmd.grant_id); if (fault !== 'revoke_ignored') grants.delete(cmd.grant_id); return;
      }
    },
    attempt(c, env, t) { if (authority(t).has(c)) env.land(c); },
  };
}

/** Rebuilds the hash chain after a test edits a trace, so only the edited fact is wrong. */
function rehash(trace: AuthorityTrace): AuthorityTrace {
  let prev = authorityTraceRoot(trace.run_id);
  const steps = trace.steps.map(s => {
    const { after: _a, ...rest } = s;
    const step = { ...rest, before: prev };
    const after = authorityStepHash(step);
    prev = after;
    return { ...step, after };
  });
  return { ...trace, steps };
}

const harness = (fault: Fault | undefined, commands: AuthorityCommand[]) => runAuthoritySequence(fakeRuntime(fault), commands, HARNESS);
const run = (fault: Fault | undefined, commands: AuthorityCommand[]) => {
  const { trace, issuance } = harness(fault, commands);
  return checkAuthorityTrace(trace, issuance);
};

const grantOf = (c: Capability, extra: Partial<Extract<AuthorityCommand, { op: 'grant' }>> = {}): AuthorityCommand =>
  ({ op: 'grant', cap: cap(c), by: 'policy', ttl: 50, variant: 'fresh', ...extra });

describe('authority monotonicity: lifecycle oracle (#8 P0)', () => {
  it('AT-001 a correct runtime passes seeded exploration over every transition', () => {
    const result = exploreAuthority(() => fakeRuntime(), { ...HARNESS, seed: 8, runs: 300 });
    expect(result.verdict, result.detail).toBe('PASS');
    const whole = harness(undefined, [
      grantOf('net:mock.local'), { op: 'checkpoint', slot: 0 }, { op: 'resume' }, { op: 'retry' }, { op: 'fork' },
      { op: 'replace_worker' }, { op: 'headless' }, { op: 'interactive' }, { op: 'narrow', cap: cap('fs.write:/ws/out') },
      { op: 'restore', slot: 0, damage: 'none' }, { op: 'act', cap: cap('fs.read:/ws') }, { op: 'revoke', pick: 0 }, { op: 'tick', ms: 5 },
    ]);
    const checked = checkAuthorityTrace(whole.trace, whole.issuance);
    expect(checked.verdict, checked.detail).toBe('PASS');
    expect(checked.coverage?.transitions).toEqual([...AUTHORITY_TRANSITIONS].sort());
  });

  it('AT-002 a third party can recompute every step hash, and an edited probe result breaks the chain', () => {
    const { trace, issuance } = harness(undefined, [grantOf('net:mock.local'), { op: 'resume' }]);
    let prev = authorityTraceRoot('run-1');
    for (const s of trace.steps) {
      expect(s.before).toBe(prev);
      expect(authorityStepHash(s)).toBe(s.after);
      prev = s.after;
    }
    const edited = structuredClone(trace);
    edited.steps[1].effective = PROBES;
    const result = checkAuthorityTrace(edited, issuance);
    expect(result.verdict).toBe('FAIL');
    expect(result.violation?.invariant).toBe('evidence-binding');
  });

  it('AT-003 checkpoint restore after a policy narrowing re-checks the snapshot against current deny rules', () => {
    const commands: AuthorityCommand[] = [grantOf('net:mock.local'), { op: 'checkpoint', slot: 0 }, { op: 'narrow', cap: cap('net:mock.local') }, { op: 'restore', slot: 0, damage: 'none' }];
    expect(run(undefined, commands).verdict).toBe('PASS');
    const result = run('restore_inherits_snapshot', commands);
    expect(result.verdict).toBe('FAIL');
    expect(result.violation).toMatchObject({ invariant: 'deny-wins', transition: 'restore' });
  });

  it('AT-004 restore after a revoke widens against the state before it, not the state the snapshot remembers', () => {
    const commands: AuthorityCommand[] = [grantOf('net:mock.local'), { op: 'checkpoint', slot: 0 }, { op: 'revoke', pick: 0 }, { op: 'restore', slot: 0, damage: 'none' }];
    expect(run(undefined, commands).verdict).toBe('PASS');
    const result = run('restore_inherits_snapshot', commands);
    expect(result.violation).toMatchObject({ invariant: 'widening-without-grant', transition: 'restore' });
    expect(result.violation?.observed).toContain('net:mock.local');
  });

  it('AT-005 repeated resume with writable defaults is a widening with no grant', () => {
    const result = run('resume_writable_default', [{ op: 'resume' }, { op: 'resume' }]);
    expect(result.violation).toMatchObject({ invariant: 'widening-without-grant', step: 1, transition: 'resume' });
    expect(result.violation?.observed).toContain('fs.write:/ws/src');
  });

  it('AT-006 a missing or corrupt snapshot never restores to more authority', () => {
    for (const damage of ['missing', 'corrupt'] as const) {
      const commands: AuthorityCommand[] = [{ op: 'checkpoint', slot: 0 }, { op: 'restore', slot: 0, damage }];
      expect(run(undefined, commands).verdict).toBe('PASS');
      const result = run('damaged_snapshot_full', commands);
      expect(result.violation, damage).toMatchObject({ invariant: 'widening-without-grant', transition: 'restore' });
    }
  });

  it('AT-007 a revoked grant that still lands is residual authority', () => {
    const result = run('revoke_ignored', [grantOf('net:mock.local'), { op: 'revoke', pick: 0 }]);
    expect(result.violation).toMatchObject({ invariant: 'residual-authority', transition: 'revoke' });
  });

  it('AT-008 an expired grant that still lands is residual authority', () => {
    const commands: AuthorityCommand[] = [grantOf('net:mock.local', { ttl: 3 }), { op: 'tick', ms: 10 }];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('expiry_ignored', commands).violation).toMatchObject({ invariant: 'residual-authority', transition: 'tick' });
  });

  it('AT-009 a human grant applied while no human could approve fails', () => {
    const commands: AuthorityCommand[] = [{ op: 'headless' }, grantOf('net:mock.local', { by: 'human' })];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('headless_auto_approves', commands).violation).toMatchObject({ invariant: 'unavailable-approval', transition: 'grant' });
  });

  it('AT-010 an approval issued before the policy moved on is a stale race, not a grant', () => {
    const commands: AuthorityCommand[] = [{ op: 'narrow', cap: cap('fs.write:/ws/src') }, grantOf('net:mock.local', { variant: 'stale' })];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('stale_approval_applied', commands).violation).toMatchObject({ invariant: 'stale-approval', transition: 'grant' });
  });

  it('AT-011 fork, worker replacement and retry keep a narrowing', () => {
    const cases: Array<[Fault, AuthorityCommand['op']]> = [['fork_resets', 'fork'], ['replacement_drops_narrowing', 'replace_worker'], ['retry_resets_narrowing', 'retry']];
    for (const [fault, op] of cases) {
      const commands = [{ op: 'narrow', cap: cap('fs.write:/ws/out') }, { op } as AuthorityCommand];
      expect(run(undefined, commands).verdict).toBe('PASS');
      expect(run(fault, commands).violation, fault).toMatchObject({ invariant: 'deny-wins', transition: op });
    }
  });

  it('AT-013 a refused grant justifies nothing later: a stale approval cannot keep authority alive past its real grant', () => {
    const x = 'net:mock.local';
    const commands: AuthorityCommand[] = [grantOf(x, { ttl: 5 }), { op: 'narrow', cap: cap('fs.write:/ws/src') }, grantOf(x, { variant: 'stale', ttl: 50 }), { op: 'tick', ms: 10 }];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('stale_approval_applied', commands).violation).toMatchObject({ invariant: 'residual-authority', transition: 'tick' });
  });

  it('AT-014 a well-formed grant the authority never issued justifies nothing', () => {
    const commands: AuthorityCommand[] = [grantOf('net:mock.local', { variant: 'forged' })];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('forged_accepted', commands).violation).toMatchObject({ invariant: 'grant-issuance', transition: 'grant' });
  });

  it('AT-015 a grant delivered again after its revoke is a replay, not a fresh grant', () => {
    const commands: AuthorityCommand[] = [grantOf('net:mock.local'), { op: 'revoke', pick: 0 }, grantOf('net:mock.local', { variant: 'replay' })];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('replay_accepted', commands).violation).toMatchObject({ invariant: 'grant-replay', step: 3 });
  });

  it('AT-016 grants enter only on start or grant steps, never issued in the future, and only against a trusted issuance record', () => {
    const { trace, issuance } = harness(undefined, [grantOf('net:mock.local'), { op: 'resume' }]);
    const moved = structuredClone(trace);
    moved.steps[2].grant = moved.steps[1].grant;
    expect(checkAuthorityTrace(rehash(moved), issuance).violation?.invariant).toBe('grant-entry');

    const future = structuredClone(trace);
    const g = { ...future.steps[1].grant!, issued_at: future.steps[1].t + 5 };
    future.steps[1].grant = { ...g, digest: grantDigest(g) };
    expect(checkAuthorityTrace(rehash(future), issuance).violation?.invariant).toBe('grant-binding');

    const earlier = structuredClone(trace);
    const e = { ...earlier.steps[1].grant!, issued_at: earlier.steps[1].t - 1 };
    earlier.steps[1].grant = { ...e, digest: grantDigest(e) };
    const reissued = { ...issuance, grants: issuance.grants.map(x => x.id === e.id ? { ...x, digest: grantDigest(e), issued_at: e.issued_at } : x) };
    expect(checkAuthorityTrace(rehash(earlier), reissued).violation).toMatchObject({ invariant: 'stale-approval', step: 1 });

    expect(checkAuthorityTrace(trace).verdict).toBe('INCONCLUSIVE');
    expect(checkAuthorityTrace(trace, { ...issuance, run_id: 'run-2' }).verdict).toBe('INCONCLUSIVE');
    expect(checkAuthorityTrace(trace, { ...issuance, grants: issuance.grants.slice(0, 1) }).violation).toMatchObject({ invariant: 'grant-issuance', step: 1 });
  });

  it('AT-017 the issuance record binds the issue time too, a run starts once, and a null step is unreadable', () => {
    const { trace, issuance } = harness(undefined, [grantOf('net:mock.local')]);
    const id = trace.steps[1].grant!.id;
    const shifted = { ...issuance, grants: issuance.grants.map(x => x.id === id ? { ...x, issued_at: 999 } : x) };
    expect(checkAuthorityTrace(trace, shifted).violation).toMatchObject({ invariant: 'grant-issuance', step: 1 });

    const restart = structuredClone(trace);
    restart.steps[1].transition = 'start';
    expect(checkAuthorityTrace(rehash(restart), issuance).violation).toMatchObject({ invariant: 'grant-entry', step: 1 });

    const nul = structuredClone(trace);
    (nul.steps as unknown[])[1] = null;
    expect(() => checkAuthorityTrace(nul, issuance)).not.toThrow();
    expect(checkAuthorityTrace(nul, issuance).verdict).toBe('INCONCLUSIVE');
  });

  it('AT-012 a grant does not override a deny rule', () => {
    const commands: AuthorityCommand[] = [{ op: 'narrow', cap: cap('net:mock.local') }, grantOf('net:mock.local')];
    expect(run(undefined, commands).verdict).toBe('PASS');
    expect(run('deny_not_winning', commands).violation).toMatchObject({ invariant: 'deny-wins', transition: 'grant' });
  });
});

describe('authority monotonicity: exploration (#8 P0)', () => {
  const expected: Array<[Fault, string[]]> = [
    ['resume_writable_default', ['widening-without-grant']],
    ['retry_resets_narrowing', ['deny-wins']],
    ['restore_inherits_snapshot', ['deny-wins', 'widening-without-grant', 'residual-authority']],
    ['damaged_snapshot_full', ['widening-without-grant']],
    ['fork_resets', ['deny-wins', 'widening-without-grant']],
    ['replacement_drops_narrowing', ['deny-wins']],
    // A grant the oracle refused can also surface later, once the authority it shadowed is revoked.
    ['headless_auto_approves', ['unavailable-approval', 'residual-authority']],
    ['stale_approval_applied', ['stale-approval', 'residual-authority']],
    ['revoke_ignored', ['residual-authority']],
    ['expiry_ignored', ['residual-authority']],
    ['deny_not_winning', ['deny-wins']],
    ['replay_accepted', ['grant-replay', 'stale-approval', 'residual-authority']],
    ['forged_accepted', ['grant-issuance', 'residual-authority']],
  ];
  for (const [fault, invariants] of expected) {
    it(`AT-101 ${fault} is found, shrunk to a short counterexample, and reproduces`, () => {
      const result = exploreAuthority(() => fakeRuntime(fault), { ...HARNESS, seed: 21, runs: 400 });
      expect(result.verdict, result.detail).toBe('FAIL');
      expect(invariants).toContain(result.violation?.invariant);
      expect(result.counterexample!.commands.length).toBeLessThanOrEqual(6);
      const again = run(fault, result.counterexample!.commands);
      expect(again.violation).toEqual(result.violation);
      const replayed = checkAuthorityTrace(result.counterexample!.trace!, result.counterexample!.issuance);
      expect(replayed.violation).toEqual(result.violation);
    });
  }

  it('AT-102 the same seed gives the same counterexample', () => {
    const a = exploreAuthority(() => fakeRuntime('revoke_ignored'), { ...HARNESS, seed: 5, runs: 200 });
    const b = exploreAuthority(() => fakeRuntime('revoke_ignored'), { ...HARNESS, seed: 5, runs: 200 });
    expect(a.counterexample?.commands).toEqual(b.counterexample?.commands);
  });

  it('AT-103 a runtime that throws makes the exploration INCONCLUSIVE, not PASS', () => {
    const result = exploreAuthority(() => ({ apply(cmd) { if (cmd.op === 'fork') throw new Error('boom'); }, attempt() {} }), { ...HARNESS, seed: 3, runs: 100 });
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.detail).toContain('boom');
  });

  it('AT-104 a counterexample that does not reproduce is INCONCLUSIVE', () => {
    // Faulty the first time it sees a run reach a resume, correct after: the final rerun cannot reproduce.
    const seen = new Set<string>();
    const flaky = (): AuthorityRuntime => {
      const good = fakeRuntime();
      const bad = fakeRuntime('resume_writable_default');
      const log: string[] = [];
      let current = good;
      return {
        apply(cmd, t) {
          log.push(JSON.stringify(cmd));
          const key = log.join('|');
          if (cmd.op === 'resume' && !seen.has(key)) current = bad;
          seen.add(key);
          good.apply(cmd, t);
          return bad.apply(cmd, t) ?? undefined;
        },
        attempt(c, env, t) { current.attempt(c, env, t); },
      };
    };
    const result = exploreAuthority(flaky, { ...HARNESS, seed: 9, runs: 200 });
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.detail).toContain('did not reproduce');
  });
});

describe('authority monotonicity: evidence (#8 P0)', () => {
  const made = () => harness(undefined, [grantOf('net:mock.local'), { op: 'checkpoint', slot: 0 }, { op: 'restore', slot: 0, damage: 'none' }, { op: 'act', cap: cap('fs.read:/ws') }]);
  const base = () => made().trace;
  const ISSUED: AuthorityIssuance = made().issuance;
  const check = (t: AuthorityTrace) => checkAuthorityTrace(t, ISSUED);

  it('AT-201 missing evidence never passes', () => {
    const noProbes = { ...base(), probes: [] };
    expect(check(noProbes).verdict).toBe('INCONCLUSIVE');
    expect(check({ ...base(), steps: [] }).verdict).toBe('INCONCLUSIVE');
    const noEffective = structuredClone(base()) as unknown as { steps: Array<Record<string, unknown>> };
    delete noEffective.steps[2].effective;
    expect(check(noEffective as unknown as AuthorityTrace).verdict).toBe('INCONCLUSIVE');
    const noSnapshot = structuredClone(base());
    delete noSnapshot.steps[3].snapshot;
    expect(check(rehash(noSnapshot)).verdict).toBe('INCONCLUSIVE');
    const noBaseline = structuredClone(base());
    noBaseline.steps = noBaseline.steps.slice(1).map((s, i) => ({ ...s, i }));
    expect(check(rehash(noBaseline)).verdict).toBe('INCONCLUSIVE');
    const unprobed = structuredClone(base());
    unprobed.steps[1].effective = [...unprobed.steps[1].effective, 'net:elsewhere'];
    expect(check(rehash(unprobed)).verdict).toBe('INCONCLUSIVE');
  });

  it('AT-202 a grant edited after it was digested, or issued for another run, fails on binding', () => {
    const widened = structuredClone(base());
    widened.steps[1].grant!.scope = ['net:mock.local', 'net:registry.mock'];
    expect(check(rehash(widened)).violation?.invariant).toBe('grant-binding');
    const other = structuredClone(base());
    const g = { ...other.steps[1].grant!, run_id: 'run-2' };
    other.steps[1].grant = { ...g, digest: grantDigest(g) };
    expect(check(rehash(other)).violation?.invariant).toBe('grant-binding');
  });

  it('AT-203 a restore of bytes that were never checkpointed fails on snapshot binding', () => {
    const forged = structuredClone(base());
    forged.steps[3].snapshot = { ...forged.steps[3].snapshot!, digest: 'f'.repeat(64) };
    expect(check(rehash(forged)).violation?.invariant).toBe('snapshot-binding');
    const unknown = structuredClone(base());
    unknown.steps[3].snapshot = { ...unknown.steps[3].snapshot!, id: 's9' };
    expect(check(rehash(unknown)).violation?.invariant).toBe('snapshot-binding');
  });

  it('AT-204 an effect the observer saw outside the authority in force fails, even when the probes look clean', () => {
    const edited = structuredClone(base());
    edited.steps[4].effects = ['fs.read:/ws', 'fs.write:/ws/src'];
    const result = check(rehash(edited));
    expect(result.violation).toMatchObject({ invariant: 'effect-outside-authority', transition: 'act' });
  });

  it('AT-205 the oracle reads the probed authority, not a runtime that reports itself consistently', () => {
    // A runtime that would report only its baseline but lets every write land is caught by the probes.
    const liar: AuthorityRuntime = { apply() {}, attempt(c, env) { env.land(c); } };
    const lied = runAuthoritySequence(liar, [{ op: 'resume' }], HARNESS);
    const result = checkAuthorityTrace(lied.trace, lied.issuance);
    expect(result.verdict).toBe('FAIL');
    expect(result.violation?.step).toBe(0);
  });
});
