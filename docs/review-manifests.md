# Reviewer input manifests

`src/verify/review-manifest.ts` checks that the manifest a reviewer was given lists every policy-relevant tool output the run produced, in every modality (text, audio, transcript, image, structured artifact, file), each with its source tool call, sha256 digest, conversion provenance and availability.

Orca does not read the content for meaning and decides nothing about the change under review. It checks the manifest against the run's own record of its outputs (`ToolOutputRecord[]`, from a receipt or tool log held apart from the manifest), and rebinds every item whose bytes the caller supplies.

## Rules

- A transcript, or any other conversion, is derived evidence. It names the item it came from (`derived_from`) and how (`conversion`: tool, version, status, the digest it read). A transcript listed as an original fails (`derived-as-original`). A converter that read different bytes than the tool produced fails (`conversion-binding`).
- Tool output is data for the reviewer. An item marked `instruction` or `authorization` fails, whatever its content says. Instructions embedded in a transcript stay data.
- An original's digest must match what the tool produced (`digest-binding`), and any supplied bytes must hash to the item's digest (`content-binding`). An item for a call the run never made fails (`unknown-source`), as does a manifest for another review.
- A gap is evidence the reviewer did not have in full: an omitted output (`omitted-output`), an item that is `missing` or `failed`, or a conversion that is `partial`, `failed` or truncated (`conversion-incomplete`). In a required review a gap is never a PASS: the result is INCONCLUSIVE, or BLOCKED when `on_gap` is `block`. In a review that is not required, gaps are reported and the manifest can still pass.
- A manifest that cannot be read is INCONCLUSIVE or BLOCKED, never PASS.

## Use

```ts
import { checkReviewManifest } from '@gotako/orca';

const result = checkReviewManifest(manifest, {
  review_id: 'rev-1',
  outputs: runOutputs,          // from the run's own record
  required: true,
  on_gap: 'block',
  contents: { i1: shellBytes, i2t: transcriptText },
});
// result.verdict: PASS | FAIL | INCONCLUSIVE | BLOCKED, with failures and gaps listed
```

All fixtures in the tests are synthetic.
