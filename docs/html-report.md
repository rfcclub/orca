# Offline HTML verification report

`orca report <name>` renders a standalone HTML file showing every obligation from the `#44` contract inventory alongside its verification state, mapped test, runner identity, evidence references, and latest Seal findings (if present under `.harness/gate-verdicts/`).

Rendering is read-only. It runs no tests, makes no network requests, and never changes verdicts, receipts, or exit codes.

## Local usage

```bash
# Default machine-artifact location: orca/changes/<name>/.harness/report.html
orca report my-change

# Or write outside the repository so sourceBinding stays fresh
orca report my-change --out /tmp/my-change-report.html
```

Avoid writing the report to an ordinary unignored directory inside the repository (such as `artifacts/`). `sourceBinding` hashes all unignored files outside the workspace exclusions (`node_modules`, `dist`, `graphify-out`, `openspec`, `orca`, `loomkit`, `.git`), and Lightweight `reviewedCodeDiff` excludes only the change's machine-artifact paths (including `.harness/`). The default `.harness/report.html` path is excluded by both.

The command exits `0` when the HTML file is written, even if verification failed or evidence is stale. It exits `1` when the change does not exist, the target path is unsafe, or the output file cannot be written.

`--out` refuses to overwrite symlinks, protected evidence/source paths (such as `.orca-verify.json`, `.orca-red.json`, `phase.json`, `plan.json`, `.traceability.yaml`, `intent.md`, `spec.md`, `.harness/**` other than `.harness/report.html`, `src/**`, `tests/**`, `specs/**`, `.git/**`, or any file inside a change directory other than `.harness/report.html`), and any existing file that does not carry the Orca offline report marker.

## Status meanings

| Status | Meaning |
|---|---|
| `passed` | Validated fresh executable receipt with matching `report_sha256`, offline reporter check, source/input/selection/test bindings, and passing mapped assertion (no `method-pass` only records). |
| `failed` | Mapped assertion failed on the current executable receipt (including real `orca verify` failures where `execution_verified` is `false` and `outcome` is `red`). Raw logs are omitted by default. |
| `missing-mapping` | No test mapping exists for a required obligation in `.traceability.yaml`. |
| `skipped` | Mapped assertion was `skipped`, `pending`, `todo`, or `disabled`. |
| `unverified` | No receipt exists, receipt failed offline validation (including missing Git binding, `report_sha256` mismatch, or `inconclusive` outcome), no assertion matched the ID, only `method-pass` was recorded, or the obligation is optional (`SHOULD`/`MAY`) without a mapping. |
| `stale` | Receipt no longer matches the current contract inputs, test selection, `spec_source` binding, git source binding, or test file hashes. |
| `coverage-only` | Legacy or `--coverage-only` bookkeeping record. Never counted as an executed pass. |

## Security and offline behavior

- Single HTML file with inline CSS only; no scripts, external fonts, images, or remote links.
- Enforces `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`.
- Escapes all untrusted text (`&`, `<`, `>`, `"`, `'`), including requirement titles, scenario text, test paths, diagnostics, and Seal findings.
- Omits raw runner `stdout`, `stderr`, and raw failure dumps by default.
- Displays the effective read-only Seal code verdict via `readLatestVerdicts`: ignores `kind: "plan"` records, prevents a task-scoped `PASS` from replacing or concealing a change-level `BLOCK`, and fails closed to `BLOCK` when a recheck is pending, `.harness` is unwritable, or a receipt is corrupt or unrecognized.

## Optional CI artifact upload (with #94)

In a downstream pull request workflow (see #94), write the report to `${{ runner.temp }}` (outside the repository) and upload it after `orca verify` with `if: always()` and `continue-on-error: true` so reviewers can inspect failures and stale receipts without invalidating `sourceBinding` or letting optional artifact failures alter the verification job's result.

```yaml
- name: Render offline verification report
  if: always()
  continue-on-error: true
  run: orca report "${{ inputs.change }}" --out "${{ runner.temp }}/${{ inputs.change }}-report.html"

- name: Upload verification report
  if: always()
  continue-on-error: true
  uses: actions/upload-artifact@v4
  with:
    name: orca-report-${{ inputs.change }}
    path: ${{ runner.temp }}/${{ inputs.change }}-report.html
    retention-days: 14
    if-no-files-found: warn
```
