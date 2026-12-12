## Why

The bundled `vendor/seal-gate-0.6.0-beta.2.tgz` drops `evidence.regression` and evaluates `TW203` purely by regex keyword matching in `test_log`, allowing bug-fix diffs without any live base-RED / head-GREEN replay to bypass `TW203` via `"regression"` in `test_log`. Because the project review policy forbids Orca from overriding or weakening a SEAL `BLOCK`/`REVISE` verdict and no reviewed strict-structured `seal-gate` tarball exists yet, Change 1 implements **Option B-prime**: monotonic Orca-side strictness that closes all `TW203` false-positive bypasses without modifying SEAL findings or changing the vendored tarball. Option A (clearing `TW203` on valid replay with a neutral log via a reviewed strict-structured `seal-gate` tarball) is deferred to Change 2 as a separate later decision.

## What Changes

- Enforce monotonic B-prime `TW203` strictness in `src/harness/gate-code.ts`:
  - Never suppress a SEAL finding, drop-and-recompute a SEAL verdict, or turn a SEAL `BLOCK`/`REVISE` into `PASS`, even when live replay is valid.
  - When `TW203` applies on a bug-fix diff and Orca's live replay is absent or invalid, enforce blocking `TW203` (`verdict != PASS`) under neutral, keyword-bearing (`"regression"`), and forged written `RED`/`GREEN` logs.
  - Keep original `test_log` untouched for all other SEAL rules (`TW201`, `TW202`, `TW204`, `TW205`).
- Probe the whole Orca+SEAL adapter behavior (actual `Seal.review` output and policy API used by `gate-code`, not a marker or version/hash alone); throw an explicit error on anything unconfirmed, leave historical verdict artifacts untouched, and prevent `TransitionGuard.canEnter('finish')` and Standard `gate-pipeline` from continuing on a prior `PASS` for the same diff.
- Update `tests/harness/gate-code-seal-tw203-red.test.ts` to cover Change 1 (B-prime) against real temporary Git repositories and the real bundled `seal-gate@0.6.0-beta.2` (with `skipStateCheck: true`), while recording Option A RED tests in `intent.md` under `Deferred to Option A`.

## Capabilities

### New Capabilities

- `gate-code-seal-tw203`: Change 1 (Option B-prime) monotonic Orca-side `TW203` bypass closure and adapter behavior verification against the existing bundled `seal-gate@0.6.0-beta.2`.

### Modified Capabilities

## Impact

- `src/harness/gate-code.ts`
- `src/harness/transition-guard.ts`, `src/harness/gate-pipeline.ts` (if needed for stale-`PASS` prevention on throw)
- `tests/harness/gate-code-seal-tw203-red.test.ts`
- `docs/executable-evidence.md`
- No changes to `vendor/`, `package.json`, or `pnpm-lock.yaml` (Option A is Change 2, separate later decision).

## Change 2 (Option A): done

- `vendor/seal-gate-0.6.0-beta.2-951e4e4.tgz` replaces the old tarball. It is built from Seal master `951e4e4` (sha256 `a736b3ac076fd1eda705c39192f6209fa9148a81e38e2370a9c2e0b53c6a13b7`). Its TW203 reads `evidence.red_green` and fires only on a bug-fix claim (Seal #61).
- `gate-code` maps a valid live replay to `evidence.red_green` (`{ red: { test, exit_code, output }, green: { test, exit_code, output } }`) after the installed Seal's `assessRegressionEvidence` accepts the record. A Seal without the contract, or one that refuses the record, gets none and the verdict says why.
- B-prime stays: without a valid replay, Orca still adds TW203 on a bug-fix diff, so a written RED/GREEN log or a keyword cannot clear it.
- The Level 2b mutation probe runs the project's configured runner instead of `bun test` for every project.
