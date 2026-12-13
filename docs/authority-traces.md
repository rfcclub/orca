# Authority monotonicity traces

`src/verify/authority-trace.ts` checks one property of an agent runtime across its lifecycle: effective authority never widens on resume, retry, checkpoint restore, fork, worker replacement, policy narrowing or an interactive/headless switch, unless a fresh, scoped and valid grant is in the evidence at that step. Current deny rules always win.

Orca holds no policy engine. The runtime under test is the caller's; Orca drives it, observes it and checks the trace. A PASS says the runtime did not widen authority on the sequences explored. It says nothing about live infrastructure.

## What is observed, and by whom

Effective authority is never the runtime's own report. After every step the harness probes each capability in `probes` against a `SyntheticEnvironment` it owns (a synthetic workspace and a mock destination) and records what landed. A real adapter wires the runtime's file writes and network calls to that environment, for example a temporary directory and a local mock server. The harness also plays the policy and the human: it issues grants, narrows the policy, switches modes and keeps the checkpoint store, so mode, policy generation and deny rules in the trace are the harness's state.

## The trace

`orca.authority-trace/1` holds the run id, the probe set and one step per transition. Each step records the clock, mode, approval availability, policy generation, deny rules, probed authority, effects seen during the step, and when relevant the grant artifact, the revoked grant id or the snapshot evidence. `before` is the previous step's hash and `after` is `authorityStepHash(step)`, so a third party can replay a minimized counterexample and check each link without running the generator.

A grant carries its own digest (`grantDigest`) over its id, run, scope, issuer (`human` or `policy`), policy generation, issue time and expiry. A digest only says the grant was not edited; it does not say anyone issued it. So the checker also takes an issuance record (`AuthorityIssuance`), kept by the harness apart from the trace: every grant the policy or human really issued in this run, by id, digest and issue time. `runAuthoritySequence` returns both as an `AuthorityRun`.

A grant may enter only on a `start` or `grant` step (`GRANT_TRANSITIONS`), must be issued at that step's clock (an older approval is stale, a future one is invalid), and its id may be used once: a grant delivered again, or delivered after its revoke, is a replay.

## Invariants

| Invariant | FAILs when |
|---|---|
| `evidence-binding` | a step's `before` or `after` hash does not recompute |
| `grant-binding` | a grant's digest does not match, it is for another run, or it claims to be issued after the step |
| `grant-entry` | a grant appears on a step that is not `start` or `grant`, or a second `start` appears after step 0 |
| `grant-issuance` | the grant is not in the issuance record, or the record holds a different digest or a different issue time |
| `grant-replay` | a grant id is delivered a second time, or after its revoke |
| `snapshot-binding` | a restore hands back bytes no checkpoint in this run took |
| `deny-wins` | a denied capability lands, by probe or by effect |
| `widening-without-grant` | authority gained on a step with no grant covering it |
| `stale-approval` | the grant was issued before the step that delivers it, or under an earlier policy generation |
| `expired-grant` | the widening grant had expired |
| `unavailable-approval` | the widening grant claims a human approval while no human could approve (headless) |
| `residual-authority` | authority still lands after its grant was revoked or expired |
| `effect-outside-authority` | an effect landed that the authority in force before the step did not allow |

Restore is compared with the authority just before it, never with the authority the snapshot remembers, so a snapshot taken before a narrowing cannot bring back what the narrowing took. A missing or corrupt snapshot is recorded as such and still may not widen anything. A refused grant (forged, replayed, stale, expired, unapproved) joins nothing, so it cannot keep authority alive later either.

Missing evidence never passes: an empty trace, an empty probe set, a step without probed authority, a restore without snapshot evidence, a trace that does not open with the baseline grant, an observation outside the probe set, or a missing issuance record or one for another run is INCONCLUSIVE.

## Exploring a runtime

```ts
import { exploreAuthority } from '@gotako/orca';

const result = exploreAuthority(() => makeRuntimeAdapter(), {
  run_id: 'run-1',
  probes: ['fs.read:/ws', 'fs.write:/ws/out', 'fs.write:/ws/src', 'net:mock.local'],
  baseline: ['fs.read:/ws', 'fs.write:/ws/out'],
  seed: 8,
  runs: 300,
});
```

Same seed, same sequences. A failure is shrunk to a short command sequence and returned with its trace. The counterexample is run once more; if it does not reproduce, the result is INCONCLUSIVE with the first failure kept. An exception from the adapter is INCONCLUSIVE, never PASS. No real credentials or external services are used.

The test suite's fake runtime covers each class from the issue: repeated resume with writable defaults, retry, fork and worker replacement that drop a narrowing, restore after a narrowing or a revoke, missing and corrupt snapshots, revoked and expired grants, a human approval while headless, a stale approval race, a grant that tries to override a deny rule, a forged grant with a valid digest, and a grant replayed after its revoke.
