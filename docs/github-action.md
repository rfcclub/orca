# Reusable GitHub Action for downstream PR verification

This repository includes a composite GitHub Action (`action.yml`, `scripts/ci-install-orca.mjs`, and `scripts/ci-verify-action.mjs`) that runs executable `orca verify` for an approved change in a consuming repository without building Orca from source.

Note: publishing a release tag or GitHub Marketplace listing is a separate owner step. Pin the Action to a full commit SHA (or a published release tag once the owner creates one).

## Runner prerequisites

- `node >= 22.5.0` (the Action can run `actions/setup-node@v4` by default).
- `git` with full enough history for `git rev-parse HEAD` (and `--base <sha>` when running Lightweight RED/GREEN replay).
- The consuming repository's own test runner installed before invoking the Action (for example `npm ci` / `pnpm install --frozen-lockfile`).

## Minimal pinned workflow

Use `pull_request` (never `pull_request_target`) and read-only `contents: read` permissions so fork pull requests never run with elevated tokens or secrets.

npm publishing is off for Orca. By default, the Action downloads `gotako-orca-<orca-version>.tgz` and its `.sha256` sidecar from [GitHub Releases](https://github.com/rfcclub/orca/releases), verifies the checksum (and the pinned `orca-sha256` digest when provided or defaulted for `1.7.1`), and installs the tarball into `$RUNNER_TEMP/orca-cli-prefix` outside the consuming repository.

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
          orca-sha256: 78951e403d2355fa256dca105201f3d38d9bfa6831ae269193010cd12ad1c30f
          # Optional for Lightweight changes (local:spec.md or github: issue source):
          # base: ${{ github.event.pull_request.base.sha }}
```

If your runner already has Orca installed, pass `orca-cmd` (and optionally `orca-cli-entry`) to skip downloading from GitHub Releases.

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
4. Open a pull request. The Action installs the checksum-verified release tarball outside the repository, runs `orca verify demo`, confirms `.orca-verify.json` was freshly regenerated and passes schema/hash/source validation, writes a Markdown check summary to `$GITHUB_STEP_SUMMARY`, and writes a machine-readable JSON file to `$RUNNER_TEMP/orca-verify-demo.json`.

## Machine-readable result and enforcement

The Action writes a `schema_version: 1` JSON file (default `${{ runner.temp }}/orca-verify-<change>.json`, outside the repository) with:

- `mode`: `"enforce"` (default) or `"shadow"`.
- `check_identity`: `"orca-verify:enforce"` or `"orca-verify:shadow"`.
- `change`: requested change ID.
- `checked_revision`: checked `git rev-parse HEAD` SHA (or `"unavailable"`).
- `verdict`: `"pass"`, `"fail"`, `"missing-evidence"`, or `"error"` (never rewritten by shadow mode).
- `failure_kind`: `"none"`, `"policy"` (validated assertion-failure RED), `"execution-error"` (runner/compile/inconclusive/config error), `"evidence-invalid"` (stale, forged, incomplete, or coverage-only receipt), or `"missing-evidence"`.
- `would_block`: `true` whenever `verdict !== "pass"`.
- `advisory`: `true` only when `mode === "shadow"`, `verdict === "fail"`, and `failure_kind === "policy"`.
- `execution_outcome`: `"green"`, `"red"`, `"inconclusive"`, `"coverage-only"`, `"stale-receipt"`, `"invalid-receipt"`, or `"not-run"`.
- `exit_code`: underlying runner exit code.
- `action_exit_code`: `0` when `verdict === "pass"` or `advisory === true`; otherwise `1`.
- `rule_ids`: unique Seal rule IDs from the effective code verdict's `blocking_issues`.
- `evidence_refs`: `report_sha256`, `diff_sha256`, `tree_sha256`, and optional `spec_source`, `spec_sha256`, `replay_base`.
- `seal`: effective read-only Seal code verdict matching `readLatestVerdicts` from `.harness/gate-verdicts/` (`status: "present"` with `verdict`, `scope`, `trust_score`, `blocking_issues_count`, `rule_ids`, or `status: "none"`). Plan verdicts (`kind: "plan"`) are ignored; legacy `ESCALATE_TO_HUMAN` and `ESCALATE_TO_REVIEWER` normalize to `REQUEST_REVIEWERS`; a task-only `PASS` never conceals a change-level `BLOCK`; corrupt/unrecognized receipts, pending rechecks, and unwritable `.harness` fail closed to `BLOCK`.
- `failures`: explicit failure reasons.

The Action exits `0` only when `orca verify` exits `0` **and** `.orca-verify.json` was freshly written by this invocation and passes Orca's canonical offline validators (`validateExecutionReceipt`, `methodPassRefusal` respecting `tdd.accept_method_pass: true`, live `sourceBinding` comparison, `compileContract` inputs/selection/`spec_source` comparison, test file hashes, `report_sha256 === sha256(report)`, and passing `replay` when `spec_source` is set). Coverage-only bookkeeping, unchanged prior receipts, missing receipts, runner errors, and invalid inputs always exit `1`.

## Opt-in shadow mode (observation rollout)

Enforcing mode (`mode: enforce`) is the default. To measure how often checks would block pull requests during a trial (for example 14 days), opt in from a separate workflow using a distinct job/check name:

```yaml
name: Orca PR Verify (shadow)
on:
  pull_request:

permissions:
  contents: read

jobs:
  verify-shadow:
    name: Orca PR Verify (shadow)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npm ci
      - uses: rfcclub/orca@<PINNED_COMMIT_SHA>
        with:
          change: my-change
          mode: shadow
```

Shadow-mode trust boundary and guarantees:
- **Workflow protection required:** the Action never reads `mode` from repository config or PR content (`orca/config.yaml`, `intent.md`, `.orca-mode`, etc.). However, on GitHub Actions, a `pull_request` workflow runs `.github/workflows/*.yml` from the pull request head. `check_identity` (`orca-verify:shadow` vs `orca-verify:enforce`) is **metadata**, not GitHub's required-check identity. Repository owners must protect `.github/workflows/` with `CODEOWNERS`, branch rulesets, or org-level required workflows so a pull request cannot change its own required check to `mode: shadow`.
- **Invalid mode fails closed:** any `ORCA_MODE` other than `"enforce"` or `"shadow"` fails with `verdict: "error"`, `failure_kind: "execution-error"`, and exit `1`.
- **Unchanged verdicts:** `verdict`, `rule_ids`, `execution_outcome`, `seal`, `evidence_refs`, and `failures` match `enforce` mode verbatim. The summary marks `[SHADOW]` or `[SHADOW · would-block]` explicitly.
- **Policy failures only:** only validated assertion-failure policy findings (`verdict: "fail"` and `failure_kind: "policy"`) become non-blocking advisories (`advisory: true`, `action_exit_code: 0`). Inconclusive/compile/execution errors (`failure_kind: "execution-error"`), stale/forged/incomplete/coverage-only receipts (`failure_kind: "evidence-invalid"`), and missing evidence (`failure_kind: "missing-evidence"`) always exit `1`.
- **No canonical PASS receipt (not even transiently):** in shadow mode, the Action executes `orca verify` inside a disposable copy of the workspace under `$RUNNER_TEMP` and removes that copy in `finally`. Before invoking the runner, it resolves and checks every component of the workspace, change, receipt, `phase.json`, and `.harness` paths inside the disposable copy and fails closed (`execution-error`) if any symlink escapes it or dangles. Canonical receipts and `phase.json` in the original workspace are never written, so neither a concurrent reader nor a killed run can observe a minted `.orca-verify.json`. For speed, `node_modules` is symlinked to the original tree, so runner cache writes under `node_modules` can still reach it; the disposable copy is not a general sandbox for arbitrary consumer test code.

To switch to enforcement after the trial, review the exported JSON results (`checked_revision`, `verdict`, `would_block`, `rule_ids`, `failures`), change `mode: shadow` to `mode: enforce` (or omit `mode`), rename the job/check to `Orca PR Verify (enforce)`, and require that check in branch protection rules.

### Required-check deployment checklist

A required check name alone is insufficient: a PR can edit its own `pull_request` workflow, retain the expected job name, and switch the Action to shadow mode. The resulting advisory exit code can satisfy GitHub's check even when assertions are RED.

Before relying on the enforce check, a repository administrator should choose and verify an owner-controlled workflow policy:

- For a repository-local workflow, protect `.github/workflows/**` and the ownership policy itself with a trusted CODEOWNERS team and required code-owner approval. Require fresh approval after relevant pushes, and restrict bypass privileges. Protect any caller or reusable workflow that controls the mode, change selection or test command.
- Where available, use an organization or repository ruleset with a required workflow sourced from a protected default branch. Pin the Orca Action to an immutable commit SHA and use enforce mode in that trusted workflow. A distinct shadow job can remain advisory.
- If evaluating `pull_request_target`, use it only for trusted-base policy checks. Do not build, install from, or execute PR-head code in a privileged context with secrets or write permissions. Run untrusted tests separately with read-only permissions and without secrets; bind any evidence to the exact candidate revision.

Validate the policy on a disposable test repository before enabling it for production: submit a PR with a failing assertion and a change from enforce to shadow under the same check name. The required enforcement path must remain blocked, or merging must require trusted workflow-owner approval. Repeat with an unchanged workflow and a passing assertion to establish the positive control. Inspect the actual required-check source and branch policy in addition to the Action's JSON result.

The shadow workspace does not isolate dependency caches because `node_modules` is shared. Use an isolated disposable runner/cache when test code is untrusted or cache mutations must be contained.

## Separate features

- Offline HTML report rendering (`orca report`, see `docs/html-report.md`) is separate from this verification Action.
