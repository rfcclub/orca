# Merge-decision property example

One scenario states the ordinary behaviour; one Property states the invariant
that the variants share (human-only path, open thread, approval for another head
or another base). Writing those variants as more scenarios would grow the spec
and still miss combinations; the seeded property covers them in one block.

Run from this directory with a Git checkout, local Vitest and the current Orca
package available to test imports:

```sh
orca verify merge-decision
```

`headOnlyMergeDecision` in `decision.mjs` binds the approval to the head SHA
only. The repository test `tests/property/merge-decision.test.ts` shows the
property fails on it with the seed and a shrunk counterexample, while the
fixed-example scenario still passes.
