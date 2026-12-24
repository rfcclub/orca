# Reusable GitHub Action for downstream PR verification

This repository includes a composite GitHub Action (`action.yml` + `scripts/ci-verify-action.mjs`) that runs executable `orca verify` for an approved change in a consuming repository without building Orca from source.

Note: publishing a release tag or GitHub Marketplace listing is a separate owner step. Pin the Action to a full commit SHA (or a published release tag once the owner creates one).

## Runner prerequisites

- `node >= 22.5.0` (the Action can run `actions/setup-node@v4` by default).
- `git` with full enough history for `git rev-parse HEAD` (and `--base <sha>` when running Lightweight RED/GREEN replay).
- The consuming repository's own test runner installed before invoking the Action (for example `npm ci` / `pnpm install --frozen-lockfile`).

## Minimal pinned workflow

Use `pull_request` (never `pull_request_target`) and read-only `contents: read` permissions so fork pull requests never run with elevated tokens or secrets.

```yaml
name: Orca PR Verify
on:
  pull_request:

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # Full history is required when passing base for Lightweight replay.
          fetch-depth: 0

      - name: Install consumer dependencies
        run: npm ci

      - name: Run Orca executable verification
        id: orca
        uses: rfcclub/orca@<PINNED_COMMIT_SHA>
        with:
          change: my-change
          orca-version: 1.7.1
          # Optional for Lightweight changes (local:spec.md or github: issue source):
          # base: ${{ github.event.pull_request.base.sha }}
```

The Action installs `@gotako/orca@<orca-version>` into `$RUNNER_TEMP/orca-cli-prefix` so it never modifies the consuming repository's `package.json`, `node_modules`, or `sourceBinding`.

## Change selection

Pass the approved change ID through `inputs.change`. The ID must match `[A-Za-z0-9][A-Za-z0-9._-]*`. To check multiple approved changes, run a matrix over change IDs.

For Lightweight changes that bind `Spec Source`, pass `base: ${{ github.event.pull_request.base.sha }}` so `orca verify` executes the RED/GREEN replay against the pull request base commit.

## Sample repository walkthrough (under 15 minutes)

With Node 22+, Git, and Vitest installed:

1. Create a change folder under `orca/changes/demo/` (or `openspec/changes/demo/` if your repository already uses OpenSpec):
   - `intent.md` with `## Intent Approval` and `Status: APPROVED`.
   - `specs/sample/spec.md` with one requirement (`SHALL`) and one scenario (`WHEN`/`THEN`).
   - `.traceability.yaml` mapping the scenario ID to a test file and assertion name.
2. Add the test file under `tests/` and commit everything to your pull request branch.
3. Add the minimal workflow above with `change: demo` and a pinned Action SHA.
4. Open a pull request. The Action runs `orca verify demo`, checks the `.orca-verify.json` receipt, writes a Markdown check summary to `$GITHUB_STEP_SUMMARY`, and writes a machine-readable JSON file to `$RUNNER_TEMP/orca-verify-demo.json`.

## Machine-readable result and enforcement

The Action writes a `schema_version: 1` JSON file (default `${{ runner.temp }}/orca-verify-<change>.json`, outside the repository) with:

- `change`: requested change ID.
- `checked_revision`: checked `git rev-parse HEAD` SHA (or `"unavailable"`).
- `verdict`: `"pass"`, `"fail"`, `"missing-evidence"`, or `"error"`.
- `execution_outcome`: `"green"`, `"red"`, `"inconclusive"`, `"coverage-only"`, `"invalid-receipt"`, or `"not-run"`.
- `exit_code`: runner exit code.
- `evidence_refs`: `report_sha256`, `diff_sha256`, `tree_sha256`, and optional `spec_source`, `spec_sha256`, `replay_base`.
- `seal`: effective read-only Seal code verdict from `.harness/gate-verdicts/` (`status: "present"` with `verdict`, `scope`, `trust_score`, `blocking_issues_count`, or `status: "none"`). Plan verdicts (`kind: "plan"`) are ignored; a task-only `PASS` never conceals a change-level `BLOCK`; corrupt receipts, pending rechecks, and unwritable `.harness` fail closed to `BLOCK`.
- `failures`: explicit failure reasons.

The Action exits `0` only when `orca verify` exits `0` **and** `.orca-verify.json` is an executable, validated `green` receipt (`passed: true`, `execution_verified: true`, `execution.outcome: "green"`). Coverage-only bookkeeping, missing receipts, runner errors, and invalid change IDs always exit `1`.

## Separate features

- Offline HTML report rendering (`orca report`, see `docs/html-report.md`) is separate from this enforcing verification step.
- Opt-in shadow / non-blocking rollout (`#96`) is tracked separately.
