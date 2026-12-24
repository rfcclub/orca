# Offline HTML verification report

`orca report <name>` renders a standalone HTML file showing every obligation from the `#44` contract inventory alongside its verification state, mapped test, runner identity, evidence references, and latest Seal findings (if present under `.harness/gate-verdicts/`).

Rendering is read-only. It runs no tests, makes no network requests, and never changes verdicts, receipts, or exit codes.

## Local usage

```bash
# Default excluded location: orca/changes/<name>/report.html
orca report my-change

# Or write outside the repository so sourceBinding stays fresh
orca report my-change --out /tmp/my-change-report.html
```

Avoid writing the report to an ordinary unignored directory inside the repository (such as `artifacts/`). `sourceBinding` hashes all unignored files outside the workspace exclusions (`node_modules`, `dist`, `graphify-out`, `openspec`, `orca`, `loomkit`, `.git`), so a report written there will mark the receipt `stale` on the next render.

The command exits `0` when the HTML file is written, even if verification failed or evidence is stale. It exits `1` when the change does not exist, the target path is unsafe, or the output file cannot be written.

`--out` refuses to overwrite symlinks, protected evidence/source paths (such as `.orca-verify.json`, `.orca-red.json`, `phase.json`, `plan.json`, `.traceability.yaml`, `intent.md`, `spec.md`, `.harness/**`, `src/**`, `tests/**`, `specs/**`, `.git/**`, or any file inside a change directory other than `report.html`), and any existing file that does not carry the Orca offline report marker.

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
- Selects only the newest numeric code-verdict file under `.harness/gate-verdicts/` (`<number>.json`), ignoring `*-plan.json` records, and fails closed to `BLOCK` when a recheck is pending or the newest file cannot be parsed.

## Optional CI artifact upload (with #94)

In a downstream pull request workflow (see #94), write the report to `${{ runner.temp }}` (outside the repository) and upload it after `orca verify` with `if: always()` so reviewers can inspect failures and stale receipts without invalidating `sourceBinding`. Artifact upload is optional and does not change the verification job's exit status.

```yaml
- name: Render offline verification report
  if: always()
  run: orca report "${{ inputs.change }}" --out "${{ runner.temp }}/${{ inputs.change }}-report.html"

- name: Upload verification report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: orca-report-${{ inputs.change }}
    path: ${{ runner.temp }}/${{ inputs.change }}-report.html
    retention-days: 14
    if-no-files-found: warn
```
