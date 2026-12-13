# Resource-governance traces

Orca checks resource governance as evidence over deterministic traces. It holds no scheduler
and no policy engine: the governor under test is yours, wrapped in a fake provider with a
virtual clock. Checking a trace only reads it. It never calls the governor and never
redispatches an action.

## Trace

```ts
import { checkGovernanceTrace } from 'orca';

const result = checkGovernanceTrace({
  schema: 'orca.governance-trace/1',
  policy_version: 'v1',
  capacity: 4,
  allowlist: ['node-a', 'node-b'],        // optional; wins over any request or worker setting
  events: [
    { kind: 'request', id: 'a', units: 3, target: 'node-a', t: 0 },
    { kind: 'admit', id: 'a', generation: 1, policy_version: 'v1', t: 1 },
    { kind: 'cancel_requested', id: 'a', t: 2 },
    { kind: 'cleanup_confirmed', id: 'a', generation: 1, t: 3 },
  ],
  // What an independent observer read at the destination after event `after`.
  ledger: [{ after: 1, charged: 3 }, { after: 2, charged: 3 }, { after: 3, charged: 0 }],
});
```

Events: `request` (with optional `parent`, `restrict_targets`, `enrollment`), `admit`, `deny`,
`start`, `running`, `cancel_requested`, `cleanup_confirmed`, `complete`, `crash`, `recover`,
`fallback`, `capacity_grant`, `config_change`, `policy_change`, `dispatch` and
`enrollment_revoked`. Each carries a virtual time `t` that never goes backwards.

## Verdicts

- **FAIL** names the invariant, the event index, what was expected and observed, and the
  causal events (the request and its lifecycle, plus capacity, policy and enrollment changes).
- **INCONCLUSIVE** when a charge-changing event has no ledger observation after it, a capacity
  grant or config change has no independent capacity reading after it, two observations name
  the same event, an event's own fields are malformed, or the trace is empty. Missing or
  ambiguous evidence never passes.
- **PASS** only when every charge and capacity change was observed and no invariant broke.
  Every result carries `coverage` (events, observations, event kinds), so a PASS over a thin
  trace reads as thin.

## Invariants

| Invariant | Rule |
|---|---|
| `atomic-admission` | Charged plus the new units never exceeds effective capacity, including within a batch. |
| `charge-until-cleanup` | Cancellation requests, crashes, recovery and fallback keep the charge. Only a confirmed cleanup or completion frees it, once, for the current generation. |
| `stale-generation` | Recovery moves to a newer generation; a stale completion frees nothing. |
| `capacity-authority` | Only `admin`, `human` or `policy` authority grants transient capacity (until `expires_at`) or changes configured capacity. An agent's proposal changes nothing. |
| `allowlist-precedence` | An administrator allowlist wins over requested targets, at admission, after fallback and at dispatch. |
| `worker-inheritance` | A worker inherits its parent's target restrictions and can only narrow them; a fallback destination must stay within them. |
| `stale-enrollment` | A revoked enrollment generation is rejected at admission and at dispatch, so revocation in between is caught. |
| `policy-change` | Admission and dispatch are re-checked against the current policy version. |
| `execution-target` | Only a valid target is admitted, fallen back to or dispatched to. |
| `ledger` | The observed ledger matches the charges the trace implies. |

## Seeded exploration

```ts
import { exploreGovernance } from 'orca';

const result = exploreGovernance(commands => runMyGovernor(commands), { seed: 32, runs: 300 });
```

`exploreGovernance` generates command sequences with fast-check (simultaneous requests as one
batch, cancellations, duplicate and stale completions, crashes, recovery, fallback, capacity
grants by trusted and untrusted authority, policy changes, enrollment revocation and clock
ticks), runs them through your fake provider, and checks each trace. The same seed gives the
same sequences. A failure is shrunk to a short counterexample, returned with its trace so it
can be kept as a regression case. An INCONCLUSIVE trace or an exception from your adapter or
the checker counts as a failure, never a PASS. The counterexample is run once more; if that run
does not give the same result, the exploration is INCONCLUSIVE and the first failure is kept.
A sequence your governor turns into no events is counted in the detail, not failed. The default generator is `governanceCommands()`; pass your
own with `commands`.
