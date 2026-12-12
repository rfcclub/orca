## ADDED Requirements

### Requirement: Merge decision
The merge decision MUST return MERGE only for a pull request that a human may let merge without looking again.

#### Scenario: current approval merges
- **WHEN** no human-only path changed, no review thread is open and an approval names the current head and base SHA
- **THEN** the decision is MERGE

#### Property: never-unsafe-merge
- **FOR ALL** pull requests: changed files that may touch human-only paths, open thread counts, approvals for any head and base SHA
- **THEN** a MERGE decision implies no human-only path changed, no open thread and an approval for the exact current head and base SHA
- **RUNS** 1000
- **DISCARDS** <= 0%
- **COVERAGE** human-only-path >= 5%
- **COVERAGE** stale-base-approval >= 5%
- **COVERAGE** current-approval >= 5%
