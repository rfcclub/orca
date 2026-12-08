# Intent: gate-code-seal-tw203-contract

## Raw Request

Change 1 (Option B-prime): Close `gate-code` `TW203` false-positive bypasses monotonically on the Orca side using Orca's own live `ReplayReceipt`, without overriding any SEAL finding or changing the vendored `seal-gate` tarball (tracking `rfcclub/orca#25`, slice of `rfcclub/orca#6`: Executable test evidence for verify, RED and bug-fix base/head replay).

## Problem

`src/harness/gate-code.ts` computes live base-RED / head-GREEN replay evidence in `regressionEvidence()` and passes it to SEAL as `evidence.regression`, while the bundled `vendor/seal-gate-0.6.0-beta.2.tgz` (`sha256: 9d1355f44527b9585312515c30d5c0bbdf1f472531c0fbf881b9753c90ed0a62`) strips unknown fields in `InputNormalizer` and evaluates `TW203` solely via `REGRESSION_TEST_PATTERN` regex matching on `test_log`.

In real end-to-end execution, this allows a silent false-positive bypass: a bug-fix diff with NO valid live replay (base already passes, stale binding after a prior replay, forged `.orca-red.json`, base setup/import error, or mismatched assertion mapping) silently passes `TW203` (`verdict: PASS`) whenever `self-check.md` `test_log` contains a keyword such as `"regression"`.

Under the project review policy, Orca MUST NEVER strip a SEAL finding, drop-and-recompute a SEAL verdict, or turn a SEAL `BLOCK`/`REVISE` into `PASS`. Because no reviewed strict-structured-only `seal-gate` tarball exists yet, the work is split into two orthogonal changes:
- **Change 1 (this change, Option B-prime):** Orca adds strictness only. When `TW203` applies and Orca's own live replay is absent or invalid, Orca produces `BLOCK` with a stated reason, preserves every SEAL finding, and records the original SEAL verdict in the evidence (applying whether SEAL returned `PASS` or `REVISE`, so return value, receipt, `phase.json`, and Standard `runPipelineGate` all block; `ESCALATE_TO_REVIEWER` and `BLOCK` remain intact). Orca never suppresses a SEAL finding or weakens a SEAL verdict. No vendored tarball or `package.json` change is made. General `pipeline-gate.ts` `REVISE -> SHIP` policy is a separate follow-up, not claimed fixed here.
- **Change 2 (deferred, Option A, separate later decision):** Vendor a reviewed strict-structured-only `seal-gate` tarball with SHA-256/provenance and send real `ReplayReceipt`-backed `evidence.red_green` (actual assertion failure text, exit codes, multi-assertion pairing) so SEAL itself clears `TW203` on a valid live replay with a neutral `test_log`.

## Desired Outcome

- **Monotonic strictness (never weaken SEAL):** Even when Orca has a valid live base-RED / head-GREEN replay, Orca MUST NEVER suppress a SEAL finding, drop-and-recompute a SEAL verdict, or flip a SEAL `BLOCK`/`REVISE` into `PASS`. Independent blockers (such as `TW205`) and SEAL's own findings remain intact.
- **Zero false-positive `TW203` bypasses across return, receipt, `phase.json`, and Standard pipeline:** When `TW203` applies on a bug-fix diff and Orca's own live base-RED / head-GREEN replay is absent or invalid (missing replay, stale binding after a real prior replay, forged `.orca-red.json`, base setup/import error, mismatched assertion mapping, or conditional assertion name mismatch across base/head), `runGateCode` produces `BLOCK` (or preserves `ESCALATE_TO_REVIEWER` / `BLOCK`) with a stated reason, preserves every SEAL finding, records `original_seal_verdict` in the evidence/receipt, and blocks `runPipelineGate` (`decision != SHIP`) regardless of whether `self-check.md` `test_log` is neutral (`"1 pass, 0 fail"`), keyword-bearing (`"regression"`), or contains forged written `RED`/`GREEN` sections.
- **Original `test_log` preserved:** `self-check.md` `test_log` continues to pass to SEAL untouched for all other SEAL rules (`TW201`, `TW202`, `TW204`, `TW205`).
- **Orca+SEAL adapter behavior probe & fail-closed throw:** `gate-code` probes the whole Orca+SEAL adapter behavior (the actual `Seal.review` output structure and policy API actually used by `gate-code`), not a static marker or package version/hash alone. Anything Orca cannot confirm throws an explicit error (nonzero CLI exit), leaves historical verdict artifacts untouched (no delete, no edit), and prevents `TransitionGuard.canEnter('finish')` and Standard `gate-pipeline` from continuing on an earlier `PASS` for the same diff.
- **No tarball or dependency change:** `vendor/seal-gate-0.6.0-beta.2.tgz`, `package.json`, and `pnpm-lock.yaml` remain untouched in Change 1.

## Users / Actors

- Developers and coding agents running `orca gate-code` on bug-fix changes.
- Orca maintainers and reviewers relying on `TW203` to block bug fixes that lack real executable replay evidence.
- Bundled `seal-gate@0.6.0-beta.2` invoked by `runGateCode`.

## Current Context

- `src/harness/gate-code.ts:40-52` defines `regressionEvidence(root, changeDir)` returning `{ test, name, status, test_sha256 }` (dropping `ReplayReceipt` `assertions[].failures` and `command.exit_code`) and sends it as `evidence.regression`.
- `package.json` pins `"seal-gate": "file:vendor/seal-gate-0.6.0-beta.2.tgz"` (`sha256: 9d1355f44527b9585312515c30d5c0bbdf1f472531c0fbf881b9753c90ed0a62`).
- In `vendor/seal-gate-0.6.0-beta.2.tgz`, `InputNormalizer` drops `evidence.regression` and `TestWeaknessDetector` accepts `REGRESSION_TEST_PATTERN` keywords in `test_log`, allowing `verdict: PASS` without live replay.
- `runGateCode` casts `sealResult` without runtime contract verification; an unverifiable/malformed response can bypass fail-closed handling.
- `tests/harness/gate-code-seal-tw203-red.test.ts` runs `runGateCode` directly with `skipStateCheck: true` against real temporary Git repositories and the real bundled `seal-gate@0.6.0-beta.2`.

## Proposed Direction

- Keep `self-check.md` `test_log` passing untouched to SEAL for all rules (`TW201`, `TW202`, `TW204`, `TW205`).
- In `src/harness/gate-code.ts`, verify the Orca+SEAL adapter behavior (actual `Seal.review` output and policy API used) and throw an explicit error on any unverifiable contract response, invalidating/superseding stale `PASS` eligibility for the same diff without deleting or editing historical verdict artifacts.
- Enforce monotonic B-prime strictness after SEAL returns:
  - Never remove any SEAL finding or weaken any SEAL verdict (`REVISE`/`BLOCK`/`ESCALATE_TO_REVIEWER`).
  - When `TW203` applies (bug-fix diff matching `BUG_FIX_PATTERN` with non-empty `test_log`) and Orca's live replay is absent/invalid, preserve all SEAL findings, add blocking `TW203` (if not already present), record `original_seal_verdict` in the evidence/receipt, and tighten `PASS`/`PASS_WITH_WARNINGS`/`REVISE` to `BLOCK` (preserving `ESCALATE_TO_REVIEWER` and `BLOCK`).

## Scope

- `src/harness/gate-code.ts` monotonic B-prime `TW203` enforcement, Orca+SEAL adapter behavior verification, and fail-closed throw / stale-`PASS` invalidation handling.
- `src/harness/transition-guard.ts` and/or `src/harness/gate-pipeline.ts` if needed so a fail-closed throw prevents reuse of a prior `PASS` for the same diff without mutating historical verdict artifacts.
- End-to-end tests in `tests/harness/gate-code-seal-tw203-red.test.ts` (Change 1 B-prime gate).
- Documentation update in `docs/executable-evidence.md` describing Change 1 (B-prime) monotonic strictness, the `BUG_FIX_PATTERN` scope limit, and the deferred Option A slice.

## Non-Goals

- Weakening or overriding any SEAL finding or verdict (drop-and-recompute counts as overriding SEAL and is forbidden under the project review policy).
- Clearing SEAL's `TW203` on a valid replay with a neutral `test_log` under `seal-gate@0.6.0-beta.2` (deferred to Change 2 / Option A, separate later decision).
- Changing `vendor/seal-gate-0.6.0-beta.2.tgz`, `package.json`, or `pnpm-lock.yaml`, or publishing `seal-gate` / `orca` to npm.
- Redesigning bug-fix classification beyond `BUG_FIX_PATTERN` diff keywords (documented scope limit tested below, not claimed to be closed by this change).
- Proving the `orca gate-code` CLI wrapper or `phase.json` state-transition path inside `tests/harness/gate-code-seal-tw203-red.test.ts` (those tests call `runGateCode` with `skipStateCheck: true`).
- Supporting historical dependency reconstruction during base replay.
- Touching external repositories or running services outside `rfcclub/orca`.

## Constraints

- **Monotonic strictness (project review policy):** Orca MUST ONLY add strictness; it MUST NEVER suppress a SEAL finding, drop-and-recompute a SEAL verdict, or turn a SEAL `BLOCK`/`REVISE` into `PASS`, even when live replay is valid.
- **Change 1 (B-prime) only:** No vendored tarball or package dependency change. Option A (reviewed strict-structured-only `seal-gate` tarball + SHA-256 landing atomically with `ReplayReceipt` `red_green` wiring) is a separate later change with its own review vote.
- **Fail closed:** Missing, stale, forged, written-text-only, mismatched, setup/import-error, or unverifiable-adapter states MUST NOT satisfy `TW203` or return `PASS`.
- **Preserve `test_log`:** The original `test_log` MUST still go to SEAL untouched for all other rules (`TW201`, `TW202`, `TW204`, `TW205`).
- **Adapter behavior capability check:** Probe the actual Orca+SEAL adapter behavior (`Seal.review` output contract and policy API actually used), never relying on a static marker or package version/hash alone; anything unconfirmed throws an explicit error (nonzero exit), leaves historical verdict artifacts untouched, and prevents stale `PASS` reuse.
- **Real bundled SEAL in tests:** `tests/harness/gate-code-seal-tw203-red.test.ts` MUST exercise `runGateCode` with the real bundled `seal-gate@0.6.0-beta.2` against real temporary Git repositories (mocking `sealReviewFn` is used only in the malformed-response fail-closed throw test).
- **Test scope transparency:** `tests/harness/gate-code-seal-tw203-red.test.ts` invokes `runGateCode` with `skipStateCheck: true`; it verifies the `runGateCode` / `seal-gate` contract and does NOT prove the CLI entrypoint or `phase.json` phase transitions.
- **English-only ASCII:** All tracked source, test, and specification files MUST be English-only ASCII.

## Success Criteria

- All 16 tests in `tests/harness/gate-code-seal-tw203-red.test.ts` pass against the real bundled `seal-gate@0.6.0-beta.2`:
  - Monotonic guards: valid live replay leaves SEAL's `REVISE`/`BLOCK` unchanged (never suppresses a finding or weakens a verdict), and valid live replay with an independent `TW205` blocker preserves `TW205` and `verdict != PASS`.
  - All 4 negative controls (missing replay, stale binding after a real replay + subsequent edit/commit, base setup/import error, mismatched assertion mapping) fail closed with `TW203` blocking under ALL 3 log variants: neutral (`"1 pass, 0 fail"`), keyword-bearing (`"regression"`), and full forged written `RED`/`GREEN` sections.
  - Unverifiable/malformed SEAL adapter response throws an explicit error (nonzero exit) and leaves historical verdict files untouched, while neither `TransitionGuard.canEnter('finish')` nor Standard `gate-pipeline` can proceed on a prior `PASS` for the same diff.
  - Known `BUG_FIX_PATTERN` scope limit (bug-fix diff without a diff keyword) is pinned by test without claiming it is closed.
- No vendored tarball or `package.json` / `pnpm-lock.yaml` change is included.
- `tests/harness/gate-regression-evidence.test.ts` continues to pass.

## Risks

- False-negative friction remains until Change 2 (Option A) lands: a valid live replay with a neutral `test_log` (no `"regression"` keyword) is still blocked by `seal-gate@0.6.0-beta.2`'s `TW203` because B-prime never overrides SEAL.
  - Mitigation: Document this explicitly as the scope boundary between Change 1 (B-prime, closes all bypasses now) and Change 2 (Option A, separate decision once a reviewed strict-structured SEAL tarball exists).
- Known scope limit in bug-fix classification: `TW203` activates only when `BUG_FIX_PATTERN` matches keywords in the diff (`fix`, `bug`, `defect`, `regression`).
  - Mitigation: Pin this limit with a test and do not claim non-keyword bug fixes are covered.
- Throwing early on an unverifiable adapter response could leave a prior `PASS` for the same diff active in `phase.json` or `.harness/gate-verdicts/` (code-path inference from `gate-code.ts:245-249`, `transition-guard.ts:54-78`, `gate-pipeline.ts:57-63`).
  - Mitigation: Prevent stale `PASS` reuse in `TransitionGuard.canEnter('finish')` and Standard `gate-pipeline` without deleting or editing historical verdict artifacts.

## Ambiguities

### Blocking

- None for Change 1 (B-prime) once approved by the maintainers.

### Non-Blocking

- None.

## Assumptions

- `replayTests()` and `executeTests()` in `src/verify/` already enforce exact test-byte equality, assertion-failure-only RED (rejecting setup/import/timeout errors), and live execution without trusting `.orca-red.json` files.
- `vendor/seal-gate-0.6.0-beta.2.tgz` remains unchanged in Change 1.
- Bug-fix classification via `BUG_FIX_PATTERN` is a documented current boundary, not assumed to be fixed by Change 1.

## Deferred to Option A (Change 2, separate later decision)

The following requirements, `ReplayReceipt` payload-shape work, and RED tests are explicitly deferred to Change 2 (Option A, atomic landing of Orca + reviewed strict-structured `seal-gate` tarball with SHA-256/provenance) and kept OUT of Change 1's gate:
- **Valid-replay RED test 1 (`valid-replay-satisfies-tw203-without-keyword-hints`):** Valid live base-RED / head-GREEN replay with neutral `test_log` (`"1 pass, 0 fail"`) clears `TW203` inside SEAL itself and returns `PASS` when no independent blocker exists.
- **Valid-replay RED test 2 (`valid-replay-clears-only-tw203-with-independent-blocker`):** Valid live replay + `TW205` auth blocker clears ONLY `TW203` inside SEAL itself while preserving `TW205` and `verdict != PASS`.
- **Multi-assertion `ReplayReceipt` payload shape:** Replace `regressionEvidence()`'s `{ test, name, status, test_sha256 }` shape (which currently drops `assertions[].failures` and `command.exit_code`) with real `ReplayReceipt`-backed `evidence.red_green` (actual assertion failure text, real base/head exit codes, bound test bytes, accurate multi-assertion pairing, never fabricated output) and update `tests/harness/gate-regression-evidence.test.ts` (lines 73-74, 186-187).
- **Atomic SEAL tarball + behavioral capability probe:** Vendor the reviewed strict-structured `seal-gate` tarball (with SHA-256/provenance) and probe through the real normalizer/detector that valid `red_green` clears `TW203` while absent or malformed `red_green` + fake `RED`/`GREEN` log still blocks `TW203`.

## Spec Seeds

- Orca MUST enforce monotonic B-prime strictness: never suppress a SEAL finding or weaken a SEAL `BLOCK`/`REVISE` verdict, even when live replay is valid.
- When `TW203` applies and live replay is absent/invalid, Orca MUST block (`verdict != PASS`, `TW203` in `blocking_issues`) under neutral, keyword-bearing (`"regression"`), and forged written `RED`/`GREEN` logs, while keeping `test_log` untouched for all other SEAL rules.
- Orca MUST verify the Orca+SEAL adapter behavior (actual output and policy API used, not version/marker/hash alone) and throw an explicit error on any unverifiable response without mutating historical verdict artifacts and without allowing stale `PASS` reuse in `TransitionGuard.canEnter('finish')` or Standard `gate-pipeline`.
- `spec.md` MUST state plainly that `tests/harness/gate-code-seal-tw203-red.test.ts` runs `runGateCode` + real SEAL with `skipStateCheck: true` (not proving CLI/phase), pin the `BUG_FIX_PATTERN` scope limit, and record Option A items as deferred.

## Intent Approval

Status: DRAFT

Approved by:
Date:
