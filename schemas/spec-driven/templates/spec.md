## ADDED Requirements

### Requirement: <!-- requirement name -->
<!-- requirement text using SHALL/MUST/SHOULD -->

#### Scenario: <!-- scenario name -->
- **WHEN** <!-- condition -->
- **THEN** <!-- expected outcome with typed assertion (=, !=, contains, matches, >, <, is a) -->

<!-- One Scenario per behaviour. Variants of the same behaviour (other inputs, edge
cases, combinations) go in one Property block, not in more Scenarios: a line
"#### Property: <invariant name>" followed by FOR ALL <generated inputs>,
THEN <relation that holds for every input> and RUNS <count>. A requirement that
decides merging, permissions or policy needs one Property per stated invariant.
See docs/property-evidence.md. -->
