## ADDED Requirements

### Requirement: Monotonic strictness preserves all SEAL findings and verdicts (Change 1 / Option B-prime)
`runGateCode` MUST ONLY add strictness and MUST NEVER suppress a SEAL finding, drop-and-recompute a SEAL verdict, or weaken a SEAL `BLOCK`/`REVISE`/`ESCALATE_TO_REVIEWER` verdict into `PASS`, even when Orca has a valid live base-RED / head-GREEN replay. The original `test_log` from `self-check.md` MUST continue to go to SEAL untouched for all other rules (`TW201`, `TW202`, `TW204`, `TW205`).

Scope note for verification: the contract tests in `tests/harness/gate-code-seal-tw203-red.test.ts` execute `runGateCode` directly against the real bundled `seal-gate@0.6.0-beta.2` with `skipStateCheck: true`; they verify the `runGateCode` / `seal-gate` contract and do NOT prove the `orca gate-code` CLI entrypoint or `phase.json` state-transition path. Clearing SEAL's `TW203` on a valid replay with a neutral `test_log` (and carrying `ReplayReceipt` failure text/exit codes in `evidence.red_green`) is deferred to Change 2 (Option A, separate later decision).

#### Scenario: Valid live replay leaves SEAL REVISE or BLOCK unchanged
- **WHEN** a bug-fix diff has valid live base-RED / head-GREEN replay evidence (exact same test bytes failing by `AssertionError` at `HEAD` and passing on the current tree) and the real bundled `seal-gate@0.6.0-beta.2` returns `REVISE` (or `BLOCK`) with a blocking finding (such as `TW203` on a neutral `test_log`)
- **THEN** `runGateCode` (with `skipStateCheck: true`) leaves SEAL's finding and non-`PASS` verdict completely unchanged (never drops the finding or weakens the verdict to `PASS`)

#### Scenario: Valid live replay with an independent blocker preserves SEAL verdict and blocker
- **WHEN** a bug-fix diff has valid live base-RED / head-GREEN replay evidence AND triggers an independent SEAL blocker (such as an auth-related change triggering `TW205` without unauthorized/forbidden test evidence)
- **THEN** `runGateCode` invoked against the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`) preserves `TW205` in `blocking_issues` and returns `verdict != PASS`

### Requirement: Missing, stale, setup-error, and mismatched runs produce BLOCK on TW203 across return, receipt, phase, and pipeline
When `TW203` applies on a bug-fix diff and Orca's own live base-RED / head-GREEN replay is absent or invalid (missing replay, stale binding after a prior real replay followed by a commit or edit, forged `.orca-red.json`, base setup/import error, mismatched assertion mapping, or conditional assertion name mismatch across base/head), `runGateCode` MUST preserve every SEAL finding, record `original_seal_verdict` in the evidence/receipt, and produce `BLOCK` (tightening `PASS`, `PASS_WITH_WARNINGS`, and `REVISE` to `BLOCK`, while preserving `ESCALATE_TO_REVIEWER` and `BLOCK`) with a stated reason so that return value, receipt, `phase.json`, and Standard `runPipelineGate` (`decision != SHIP`) all block. Neither keyword-bearing `test_log` strings (such as `"regression"`) nor forged written `RED`/`GREEN` sections in `self-check.md` MUST bypass `TW203`. General `pipeline-gate.ts` `REVISE -> SHIP` policy for non-`TW203` cases is out of scope and tracked separately.

#### Scenario: Missing replay blocks TW203 under neutral, keyword, and fake RED/GREEN logs
- **WHEN** `HEAD` already passes the mapped test and `self-check.md` contains a neutral `test_log` (`"1 pass, 0 fail"`), a keyword-bearing `test_log` (`"regression"`), or a forged written `RED`/`GREEN` `test_log`
- **THEN** live replay is absent and `runGateCode` against the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`) returns `verdict != PASS` with `TW203` in `blocking_issues` for all three log variants

#### Scenario: Stale binding after a real replay blocks TW203 under neutral, keyword, and fake RED/GREEN logs
- **WHEN** a repo first establishes a real live base-RED / head-GREEN replay and then commits the fix or modifies source/test so the current tree no longer has a valid base-RED / head-GREEN pair (with or without a forged/stale `.orca-red.json`), and `self-check.md` contains a neutral, keyword-bearing (`"regression"`), or forged written `RED`/`GREEN` `test_log`
- **THEN** live replay is re-checked, returns absent, and `runGateCode` against the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`) returns `verdict != PASS` with `TW203` in `blocking_issues` for all three log variants

#### Scenario: Base setup or import error blocks TW203 under neutral, keyword, and fake RED/GREEN logs
- **WHEN** the base commit fails during module load or setup with a non-assertion error, the current working tree passes, and `self-check.md` contains a neutral, keyword-bearing (`"regression"`), or forged written `RED`/`GREEN` `test_log`
- **THEN** live replay is absent and `runGateCode` against the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`) returns `verdict != PASS` with `TW203` in `blocking_issues` for all three log variants

#### Scenario: Mismatched assertion mapping blocks TW203 under neutral, keyword, and fake RED/GREEN logs
- **WHEN** `.traceability.yaml` maps the scenario to an assertion name not executed by the test file and `self-check.md` contains a neutral, keyword-bearing (`"regression"`), or forged written `RED`/`GREEN` `test_log`
- **THEN** live replay is absent and `runGateCode` against the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`) returns `verdict != PASS` with `TW203` in `blocking_issues` for all three log variants

### Requirement: Orca+SEAL adapter behavior check fails closed on every adapter failure
`runGateCode` MUST verify the whole Orca+SEAL adapter behavior actually used by `gate-code` (confirming `Seal.review` is a function, catching any rejected/thrown review call, and validating the returned `verdict`, `blocking_issues` array, and finite numeric `trust_score`), never relying solely on a static marker or package version/hash. Every adapter failure (missing `Seal.review`, thrown/rejected call, or malformed payload) MUST take the same fail-closed path: write a strictly-newer `BLOCK` verdict file (ordered numerically across digit-width boundaries in both writer and `readLatestVerdicts` without deleting or editing historical files), update `phase.json` to `BLOCK` (never silently swallowing an error when `phase.json` already exists), and throw an explicit error (nonzero exit in CLI usage).

#### Scenario: Unverifiable or malformed SEAL adapter response throws an explicit error
- **WHEN** `runGateCode` receives a SEAL review result whose `verdict` or `blocking_issues` contract cannot be confirmed by Orca (e.g. missing `blocking_issues` array or invalid `verdict`)
- **THEN** `runGateCode` writes a strictly-newer `BLOCK` verdict, updates `phase.json` to `BLOCK`, and throws an explicit error without returning `PASS`

#### Scenario: Rejected or thrown SEAL review call supersedes prior PASS across digit-width boundaries
- **WHEN** an earlier `PASS` verdict exists in `phase.json` and `.harness/gate-verdicts/999.json` for the same diff, and `runGateCode` is rerun and the SEAL review call rejects/throws
- **THEN** `999.json` remains untouched (no delete, no edit), a strictly-newer `BLOCK` verdict supersedes it under numeric timestamp ordering in `readLatestVerdicts`, `TransitionGuard.canEnter('finish')` throws, and both `runPipelineGate` and the actual `orca gate-pipeline` CLI command refuse to ship (nonzero exit)

### Requirement: Fail-closed throw prevents reuse of a prior PASS for the same diff without mutating historical artifacts
Code-path inference (not yet run as a full end-to-end workflow): in current source, `recordGateVerdict` runs only after review (`src/harness/gate-code.ts:245-249`), `TransitionGuard.canEnter('finish')` checks the `PASS` verdict and bound diff hash in `phase.json` (`src/harness/transition-guard.ts:54-78`), and Standard `gate-pipeline` reads the latest verdict file (`src/harness/gate-pipeline.ts:57-63`). Therefore, throwing early without invalidating or superseding prior state would allow `finish` or `gate-pipeline` to continue on an earlier `PASS` for the same diff. When `runGateCode` throws on an unverifiable adapter response, historical verdict artifacts MUST remain untouched (neither deleted nor edited), and neither `TransitionGuard.canEnter('finish')` nor Standard `gate-pipeline` MUST be allowed to proceed using that prior `PASS`.

#### Scenario: Prior PASS for the same diff cannot authorize finish or Standard pipeline after fail-closed throw
- **WHEN** an earlier `PASS` verdict exists in `phase.json` and `.harness/gate-verdicts/` for the same diff (including across a numeric digit-width boundary such as a 12-digit historical filename starting with `9`), and `runGateCode` is rerun and fails because `Seal.review` is missing, throws/rejects, or returns an unverifiable response
- **THEN** all existing historical verdict artifacts remain untouched (no delete, no edit), `readLatestVerdicts` resolves the newer numeric `BLOCK` verdict (including task-scoped `BLOCK` receipts on nested task failures), `TransitionGuard.canEnter('finish')` throws (covering both `BLOCK` and `ESCALATE_TO_REVIEWER`), and Standard `gate-pipeline` refuses to `SHIP` (nonzero exit)

Known limit on read-only `phase.json`: when `phase.json` is read-only (`EACCES`), the `BLOCK` receipt is still written to `.harness/gate-verdicts/` and fail-closed holds across `finish` and `gate-pipeline`, but the final thrown error is `EACCES` rather than the original review error.

Pending-recheck markers: each `gate-code` run writes its own file under `.harness/.gate-code-recheck-pending/` and removes only that file, so an overlapping run cannot clear another run's signal. While any marker exists, `finish` and `gate-pipeline` treat the change as `BLOCK`. A successful publication also removes markers whose recorded process no longer exists (a crashed run); a marker of a live process, an unreadable marker or an uninspectable marker path is kept.

Known limit on an unwritable `.harness`: if `.harness` itself is not writable before the marker is created, `gate-code` exits with the filesystem error before the review runs and cannot invalidate a verdict that was already recorded. No new verdict is produced in that case, so a prior `PASS` still stands until the directory is writable again.

Note on `readLatestVerdicts` severity ordering: change-level records (no `task_id`) always supersede `latest.code` in numeric timestamp order. Before any change-level record exists, only a task `BLOCK` may set `latest.code` (task-only `PASS`, `PASS_WITH_WARNINGS`, or `REVISE` leaves `latest.code` undefined so `gate-pipeline` holds as ungated). Once a change-level record exists, a nested `task_id` record replaces `latest.code` only when its verdict is strictly more severe (`PASS < PASS_WITH_WARNINGS < REVISE < ESCALATE_TO_REVIEWER < BLOCK`, derived from `pipeline-gate.ts`). Known limitation (not fixed here): when a stricter record replaces `latest.code`, findings from the other record are not merged into it.

Note on `readLatestVerdicts` severity ordering: a change-level record (no `task_id`) always sets `latest.code`; before any change-level record exists, a nested task record sets `latest.code` only if its verdict is `BLOCK` (so task-only `PASS`/`PASS_WITH_WARNINGS`/`REVISE` stays ungated/`HOLD`); once a change-level record exists, a nested task record replaces `latest.code` only when strictly more severe (`PASS < PASS_WITH_WARNINGS < REVISE < ESCALATE_TO_REVIEWER < BLOCK`). Known limitation (out of scope here): when a stricter record replaces `latest.code`, findings from the replaced record are not merged into it.

### Requirement: Known scope limit on diff-keyword bug classification is documented and pinned
`TW203` currently activates only when `BUG_FIX_PATTERN` matches a bug-fix keyword in the reviewed diff (`fix`, `bug`, `defect`, `regression`). This change does NOT claim to classify bug fixes that contain no matching diff keyword.

#### Scenario: Bug-fix diff without diff keyword is outside current TW203 classification
- **WHEN** a diff changes production code without any `BUG_FIX_PATTERN` keyword and has no base-RED / head-GREEN replay
- **THEN** `TW203` does not trigger under the current classifier (documented scope limit; reliable non-keyword bug classification is out of scope for this slice)
