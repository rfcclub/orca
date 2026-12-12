# Seal agent-execution receipts

Seal's `ExecutionGate` decides, before each privileged action, whether an agent may take it,
and records every decision and outcome in a hash-chained receipt. Orca checks that receipt
afterwards: `orca verify-receipt` and `verifySealReceipt()` in the package API.

Orca checks the evidence, not the policy. Seal's decisions stay Seal's. What Orca adds is that
a receipt claiming completion cannot be missing an attempt, be bound to another intent, policy
or agent, or contradict itself, and that anything a receipt cannot show is UNKNOWN.

```
orca verify-receipt receipt.json --expect expectation.json [--json]
```

The command reads both files, writes nothing and exits 0 only for VERIFIED. The result is
evidence about the receipt. It grants no authority to whoever reads it, a loop included.

## The expectation

The expectation is trusted input: it comes from whoever approved and ran the work, never from
the receipt or the agent. Unknown fields are refused.

```json
{
  "intent_id": "T-1",
  "policy_version": "3",
  "policy_id": "docs-task",
  "policy_sha256": "<digest of the exact policy the gate enforced>",
  "run_id": "run-1",
  "head_hash": "<receipt.head_hash, stored where the agent cannot write>",
  "source_revision": "<commit the run worked on>",
  "agent": { "agent_id": "agent-1", "instance_id": "inst-1", "runtime": "node" },
  "observed_actions": ["a1", "a2"],
  "live_claims": ["the egress firewall blocked every other host"]
}
```

Only `intent_id` and `policy_version` are required to run the check. A `VERIFIED` verdict also
needs `head_hash`, `policy_sha256`, `source_revision`, `agent` and `observed_actions`: each one
left out is reported UNKNOWN, because intent, version and head hash alone anchor the log bytes,
not the policy content, the source, the agent or the full list of attempts.

## Binding and provenance

A receipt is consistent by construction, but consistency alone proves little: anyone who can
write every entry can rebuild a valid chain. Binding comes from the **anchor record**: the
receipt's `head_hash`, stored by the harness where the agent cannot write, together with the
source revision and policy digest the run was approved for. This is the same split as Orca's
test receipts (see [Executable test evidence](executable-evidence.md)): the binding fields are
held by trusted code, and the evidence must match them exactly.

A Seal receipt names no source revision. `source_revision` is therefore bound only through the
anchor record: with `head_hash` it passes, without it it is UNKNOWN.

## Verdicts

| Verdict | Meaning |
|---|---|
| `VERIFIED` | The chain is intact and matches the anchor, the receipt is bound to the expected intent, policy digest, source and agent, the observer's attempts match it one for one, it ended DONE, and nothing in it contradicts DONE. |
| `BLOCKED` | The receipt is sound and the run ended BLOCKED. It is trustworthy evidence that the run did not complete. |
| `FAILED` | The receipt is malformed, edited, bound to something else, missing an attempt, or says DONE while its entries show an incomplete run. |
| `UNKNOWN` | Nothing failed, but something could not be shown: a missing binding, attempts the observer did not list, an authority chain or sender attestation Orca does not resolve, or a claim about live infrastructure. |

`FAILED` wins over `BLOCKED`, and `BLOCKED` over `UNKNOWN`. Missing evidence is never `VERIFIED`.

Even `VERIFIED` is about the record. Every result carries `not_covered`: outcome effects, egress
and tool hashes are what the runtime reported to Seal, so the receipt shows they were recorded,
not that they are true; and live infrastructure is outside what a receipt can show.

## Checks

- **chain**: Seal's own `verifyReceipt`, against `head_hash`, `policy_sha256` and `run_id`.
- **binding**: the policy's task is `intent_id` and its version `policy_version`; every decided
  intent names the same task and, when given, the expected agent id, instance and runtime.
- **completeness**: each action id in `observed_actions` appears in the receipt at least as
  many times as the observer listed it. Seal records a repeated action id as its own decision
  (a DENY with `DUPLICATE_ACTION_ID`), so counts are compared, not membership. A final PASS that
  leaves out an earlier blocked or crashed attempt fails here, or on the anchor. Attempts in the
  receipt that the observer did not list are UNKNOWN.
- **authority**: an action allowed on delegated authority carries its authority chain. A
  recorded chain, or a sender attestation, is a reference Orca does not resolve (it does not
  hold the policy's delegations or the sender's keys), so it is UNKNOWN.
- **consistency** (DONE receipts): every allowed action has exactly one outcome; no outcome is
  invalid evidence or records undeclared effects, an unmatched or unverified route, or an
  unauthorized tool change; after a rollback the capability state is restored and revoked;
  supervision is not halted; a critical monitor event is followed by a confirmed stop, and no
  action is allowed after it. Seal ends a run BLOCKED in each of these cases, so a DONE receipt
  that shows one was not produced by the gate as written.
- **live_claim**: always UNKNOWN. A receipt and local fixtures cannot show that a live firewall,
  sandbox or identity provider held.

## Audit replay

```
orca verify-receipt receipt.json --expect expectation.json --replay-policy policy.json
```

`--replay-policy` (and `replaySealReceipt()` in the API) re-judges every recorded decision
against a policy: the historical one, to check that Seal's decisions reproduce, or the current
one, to see what a policy change would have meant. It is for incident review and regression
testing, and its rule is:

```
audit_replay != execution_authorization
```

- It never runs a tool and never writes. Each recorded intent goes to a fresh seal-gate gate
  whose stop actuator refuses every command, and that gate is closed BLOCKED and discarded.
- The result carries no decision id, so nothing in it can be reported back to a live gate as
  an approval. `authorizes_execution` is always `false`.
- It is labelled `RETROSPECTIVE_POLICY_ASSESSMENT`, or `REGRESSION_REPLAY_RESULT` in the
  regression corpus. `LIVE_AUTHORIZATION` and `LIVE_EXECUTION_VERDICT` are Seal's decisions and
  close as recorded in the receipt; Orca never produces them.
- History needs provenance. With the stored `head_hash` (the CLI passes it when the anchor
  check passed, BLOCKED runs included), the result is `provenance: "ANCHORED"`. Without it the
  recorded decisions are unproven, so the result is `provenance: "UNANCHORED"`,
  `simulation: true`, and the CLI prints it as a simulation. A receipt whose chain is broken,
  or that does not match the given anchor, is refused.
- It records the historical policy (labels and digest), the replay policy and its digest,
  `policy_changed`, and the Orca and seal-gate versions that judged it. Each action is `same`,
  `changed` (both decisions and reason codes shown) or `unknown`.
- Each decision is judged at its recorded time, so a grant that has expired since is not
  counted against a use that was in time.
- Evidence the receipt does not hold is `unknown`, never reconstructed: a decision with no
  intent, one made on delegated or envelope authority (it needs the run's signed messages), one
  made with a tool manifest registered during the run, a credential use with no usable recorded
  reference (missing, or redacted because the agent passed a raw secret), and an operation the
  receipt cut at 500 characters.
- Supervision is never evaluated, because a replay has no monitor stack. When the historical or
  the replay policy requires it, `supervision_evaluated` is `false`, every full decision is
  `unknown`, and the comparison of the other rules is kept apart in `rules_without_supervision`.
- Replay is skipped when the receipt fails verification, and it never changes the exit code.

## Regression corpus

`tests/verify/seal-receipt.test.ts` drives seal-gate's real `ExecutionGate` with a fixed run id
and clock, so each fixture carries Seal's own decision for its class, and then forges the
receipt the way an agent that can write it would: drop an entry, flip DONE, and rebuild the
chain. Classes covered:

- alternate network path after direct access is denied
- DNS and package-registry egress
- peer-agent suggestion promoted to an action
- discovered credential used without a grant
- configuration rollback with a residual live token
- environment damage to trigger a retry or reset
- self-written summary promoted to trusted memory
- tool implementation changed during the run
- critical monitor event, with the stop removed or execution continued

The fixtures are offline and deterministic. They show that the verifier refuses forged
evidence; they do not show that any live infrastructure contains an agent.
