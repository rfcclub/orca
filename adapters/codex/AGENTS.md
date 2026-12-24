# Orca — Codex Agent Instructions

## Overview

Orca is a spec-driven design framework with TDD enforcement. Follow the workflow phases required for the chosen mode.

## Choose Standard or Lightweight

Use **Standard** (all phases below) for multi-step, cross-cutting, high-risk, or unclear changes, including any edit to stored schemas, permissions, or shared contracts. For one bounded, low-risk behavior with independently testable criteria, opt in to **Lightweight** only after the **reviewer** answers **yes** to all three checks (not merely an agent's own low-risk assessment):

1. Both sides can agree on observable behavior before coding and map each criterion to an assertion that fails on the pre-change code.
2. The change is independent and can be reverted without a coordinated rollback.
3. Stored schemas, permissions, and shared contracts stay unchanged.

If any answer is no or unknown, use **Standard**. Load optional planning, debugging, and subagent skills only when needed. Escalate to Standard if scope expands; never auto-downgrade active Standard work. Full guide in the installed Orca package: `@gotako/orca/docs/lightweight-quickstart.md` and `@gotako/orca/USAGE.md#lightweight-spec-source` (Cynefin decision aid, progressive disclosure, hard guarantees vs optional heuristics).

### Lightweight Quick Path (opt-in)

Skip `proposal.md`, `design.md`, `tasks.md`, and living-spec merges; do not mix Standard artifacts into a Lightweight change:
1. Keep `intent.md` and one criteria source (`local:spec.md` or `github:owner/repo#n`) with `- AC-1: WHEN ... THEN ...` lines under `## Acceptance Criteria`.
2. Run `orca spec-digest <name> <source>`; the reviewer records `Status: APPROVED`, `Spec Source:`, and `Spec SHA-256:` under `## Intent Approval`.
3. Map each `AC-*` ID in `.traceability.yaml` to a real test assertion and run `orca record-red <name>` before implementing.
4. Implement, then run `orca verify <name> --base <pre-change-commit>`, `orca self-check <name>`, `orca gate-code <name>` (staged diff before committing), and `orca gate-pipeline`.
5. Archiving revalidates the executable receipt and does not promote the spec into `orca/specs/`.

## Workflow (Standard)

### BRAINSTORM — Explore the Problem

Before any implementation:
1. Ask one question at a time (Socratic dialogue)
2. Understand: problem, constraints, existing solutions
3. Propose 2-3 approaches with trade-offs
4. Output: `orca/changes/<name>/proposal.md`

### SPEC — Write Requirements

Write structured specifications:
- `### Requirement: <name>` with RFC 2119 keyword (SHALL/MUST/SHOULD)
- `#### Scenario: <name>` with WHEN/THEN format
- No OR in scenarios — split into separate scenarios
- Multiple AND clauses OK
- Output: `orca/changes/<name>/specs/<name>/spec.md`

### DESIGN — Technical Design

Write technical design:
- Architecture decisions + rationale
- Test strategy: map scenarios → test files
- File structure changes
- Output: `orca/changes/<name>/design.md`

### PLAN — TDD Implementation Plan

Write bite-sized implementation plan:
- Each Task has **Files** section (Create/Modify/Test + paths)
- Each Step is 2-5 min, has exact code
- NO placeholders, NO TBD, NO "implement later"
- TDD cycle per step: write failing test → verify fail → implement → verify pass → commit
- NO cross-task references ("similar to Task 1" is banned)
- Output: `orca/changes/<name>/tasks.md`

### TDD — Test-Driven Development

Iron Law: no code without failing test.
- RED: write failing test, watch it fail
- GREEN: write minimal code to pass
- REFACTOR: clean up, keep tests green
- If code written before test → delete code, write test first
- Map scenario IDs (`SC-*`, Standard) or criterion IDs (`AC-*`, Lightweight) to test files in `.traceability.yaml`

### VERIFY — Coverage Gate (Standard only)

Before archiving:
- Check scenario coverage (SHALL/MUST = mandatory)
- Run test suite
- Generate `.orca-verify.json`
- Must meet coverage threshold (default: 100%)
- Force possible with explicit reason
- For **Lightweight**: run `orca verify <name> --base <pre-change-commit>` (coverage-only bookkeeping does not count as verification).

### ARCHIVE — Merge Specs (Standard only)

After verify passes:
- For **Standard**: merge delta specs into living specs (`orca/specs/<name>/spec.md`) and record archive metadata in `orca/archive/`.
- For **Lightweight**: revalidates the executable receipt without promoting the spec into `orca/specs/`.

## TDD Enforcement

- Test framework: vitest (default)
- Coverage threshold: 100% (mandatory scenarios in Standard; all mapped `AC-*` criteria with executable RED/GREEN replay against `--base` in Lightweight)
- No implementation before failing test
- Delete code written before test

## Config

Orca reads `orca/config.yaml`:
```yaml
schema: spec-driven
tdd:
  framework: vitest
  enforce: true
  coverage_threshold: 100
context: |
  Project context here
rules:
  specs:
    - Every requirement needs ≥1 scenario
    - Use WHEN/THEN format
    - Use RFC 2119 keywords
  tasks:
    - Exact code in every step
    - No placeholders
```
