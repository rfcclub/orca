# Contract inventory

`orca check-contract <name> [--json] [--resolve-github]` compiles one change's
contract without executing it. `orca verify` reads the same compiled contract
before it runs any test, so an obligation, a selection or a blocking problem
means the same thing in both.

The check is read-only. It writes no file, runs no test, makes no network
request unless `--resolve-github` is given, and never approves anything. A
draft Lightweight intent produces a draft inventory that authorizes nothing.

## Result (`--json`)

| Field | Meaning |
| --- | --- |
| `schema_version` | Version of this result format (`"1"`). |
| `compiler_version` | Version of the contract rules (`"1"`). |
| `change` | Change name. |
| `workflow` | `standard` (Requirement/Scenario/Property spec files) or `lightweight` (an approved criteria source). |
| `contract_valid` | `true` when no diagnostic has severity `error`. It says nothing about tests. |
| `status.structure` | `valid` or `invalid`: spec source and structure. |
| `status.mapping` | `valid`, `invalid` or `not_checked` (a global error stopped the check before mappings). |
| `status.approval` | `approved`, `draft`, `none` or `invalid` (malformed binding or changed digest). |
| `execution` | Always `NOT_RUN`. |
| `obligations` | Every Scenario, Property or criterion, in source order. |
| `diagnostics` | Every problem found, in the order found. |
| `inputs` | SHA-256 of each input file read (`null` when absent), in a stable order. |
| `spec_source` | For an approved Lightweight change, the source and its current digest. |

Each obligation has `kind` (`scenario`, `property` or `criterion`), `id`,
`strength`, `mandatory` (SHALL/MUST and every criterion), `source`
(`file` and `line`), `text`, and for Standard obligations `requirement` and
`then`. `then` clauses are kept as prose: they are bound to tests, never
evaluated. A mandatory obligation has a `selection` with the test file, an
optional assertion name and `mapping: explicit` (from `.traceability.yaml`)
or `mapping: default` (the conventional path verify would use). A Property
also carries its `runs`, `max_discard_ratio`, `coverage` and, once mapped, its
`generators` and `corpus`.

Each diagnostic has `code`, `severity` (`error`, `warning` or `info`), `phase`
(`source`, `structure`, `mapping` or `approval`), `message`, and where known
`location`, `related` locations, `obligation_id`, `expected`, `observed` and a
`repair_kind` naming the kind of fix.

When two spec files reuse an id, both records stay in the inventory and the
test selection binds to the required one. A selected test, mapped or by
convention, must be a readable file inside the project; the check reads no
test and runs nothing.

The output is deterministic: the same input bytes give the same JSON.

## Diagnostic codes

| Code | Severity | Blocks verify |
| --- | --- | --- |
| `ORCA_SOURCE_BINDING_INVALID` | error | yes (global; no inventory) |
| `ORCA_APPROVAL_DRAFT` | info | yes |
| `ORCA_SOURCE_NOT_NAMED` | error | — (draft only) |
| `ORCA_SOURCE_UNRESOLVED` | error | no (verify reads GitHub itself) |
| `ORCA_SOURCE_UNREADABLE` | error | yes |
| `ORCA_SOURCE_DIGEST_MISMATCH` | error | yes |
| `ORCA_SPEC_NOT_FOUND` | error | yes |
| `ORCA_CRITERION_MALFORMED` | error | yes |
| `ORCA_CRITERIA_EMPTY` | error | yes |
| `ORCA_DUPLICATE_ID` | error | yes for two required records; no for a collision across strengths |
| `ORCA_SCENARIO_OR`, `ORCA_SCENARIO_MISSING_THEN`, `ORCA_PROPERTY_*`, `ORCA_SPEC_INVALID` | error | yes |
| `ORCA_SPEC_SCHEMA_UNSUPPORTED` | error | no (verify only warns) |
| `ORCA_BLOCK_IN_LITERAL` | error | no (verify still counts the heading) |
| `ORCA_REQUIREMENT_NO_KEYWORD` | warning | no |
| `ORCA_MAPPING_FILE_INVALID`, `ORCA_MAPPING_ENTRY_INVALID`, `ORCA_MAPPING_DUPLICATE` | error | yes |
| `ORCA_MAPPING_UNKNOWN_ID` | warning | no (never counted as coverage) |
| `ORCA_CRITERION_MAPPING_MISSING`, `ORCA_LIGHTWEIGHT_PROPERTY_MAPPING` | error | yes |
| `ORCA_PROPERTY_GENERATOR_MAPPING_MISSING`, `ORCA_PROPERTY_CORPUS_PATH_INVALID`, `ORCA_PROPERTY_GENERATOR_UNREADABLE` | error | yes |
| `ORCA_TEST_FILE_UNREADABLE` | error | no (verify fails when it runs the test) |

## Compatibility

Verify keeps its earlier behavior and messages: it throws the first blocking
problem with the same wording as before. Two checks are stricter than verify on
purpose and do not block it: an unsupported spec `schema_version`, which verify
has always only warned about, and a Scenario/Property heading inside a code
fence or HTML comment, which verify still reads as an obligation. The check
reports them as errors so a contract that verify would read differently from a
human reader is never called valid.
