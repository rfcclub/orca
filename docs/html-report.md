# Offline HTML verification report

`orca report <name>` renders a standalone HTML file showing every obligation from the `#44` contract inventory alongside its verification state, mapped test, runner identity, evidence references, and latest Seal findings (if present under `.harness/gate-verdicts/`).

Rendering is read-only. It runs no tests, makes no network requests, and never changes verdicts, receipts, or exit codes.

## Local usage

```bash
# Writes orca/changes/<name>/report.html
orca report my-change

# Or choose an explicit output path
orca report my-change --out ./artifacts/my-change-report.html
```

The command exits `0` when the HTML file is written, even if verification failed or evidence is stale. It exits `1` only when the change does not exist or the output file cannot be written.

## Status meanings

| Status | Meaning |
|---|---|
| `passed` | Fresh executable receipt (`execution_verified: true`) with all mapped assertions passing (no `method-pass` only records). |
| `failed` | Mapped assertion failed on the current executable receipt. Raw logs are omitted by default. |
| `missing-mapping` | No test mapping exists in `.traceability.yaml`. |
| `skipped` | Mapped assertion was `skipped`, `pending`, `todo`, or `disabled`. |
| `unverified` | No receipt exists, receipt JSON is invalid, no assertion matched the ID, or only `method-pass` was recorded. |
| `stale` | Receipt no longer matches the current contract inputs, test selection, `spec_source` binding, git source binding, or test file hashes. |
| `coverage-only` | Legacy or `--coverage-only` bookkeeping record. Never counted as an executed pass. |

## Security and offline behavior

- Single HTML file with inline CSS only; no scripts, external fonts, images, or remote links.
- Enforces `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`.
- Escapes all untrusted text (`&`, `<`, `>`, `"`, `'`), including requirement titles, scenario text, test paths, diagnostics, and Seal findings.
- Omits raw runner `stdout`, `stderr`, and raw failure dumps by default.

## Optional CI artifact upload (with #94)

In a downstream pull request workflow (see #94), generate and upload the report after `orca verify` with `if: always()` so reviewers can inspect failures and stale receipts too. Artifact upload is optional and does not change the verification job's exit status.

```yaml
- name: Render offline verification report
  if: always()
  run: orca report "${{ inputs.change }}" --out "artifacts/${{ inputs.change }}-report.html"

- name: Upload verification report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: orca-report-${{ inputs.change }}
    path: artifacts/${{ inputs.change }}-report.html
    retention-days: 14
    if-no-files-found: warn
```
