# Lightweight workflow quick start

Orca has two spec-driven workflows: **Standard** and **Lightweight**. There is no third mode, automatic classifier, or new CLI. This guide helps an agent pick between the two existing modes and load only the skills and artifacts the change requires.

For grammar limits and full command details, see [Lightweight spec source](../USAGE.md#lightweight-spec-source).

## Choose Standard or Lightweight

Use **Standard** by default for multi-step, cross-cutting, high-risk, or long-lived changes. Offer opt-in **Lightweight** only when the reviewer can answer yes to all three checks from `USAGE.md`:

1. Both sides can agree on observable behavior before coding and map each criterion to an assertion that fails on the pre-change code.
2. The change is independent and can be reverted without a coordinated rollback.
3. Stored schemas, permissions, and shared contracts stay unchanged.

If any answer is no or unknown, use Standard. File count and model choice do not decide eligibility. Never auto-downgrade an active Standard change.

### Cynefin decision aid

Use [Cynefin](https://en.wikipedia.org/wiki/Cynefin_framework) to classify what is known about the change before picking a mode. Scope, risk, dependencies, and independent tests decide eligibility.

| Situation | Recommendation |
|---|---|
| Clear (known fix) | Offer opt-in **Lightweight** when intent is approved, scope is bounded, risk is low, dependencies are understood, and an independent executable test can demonstrate the change. A routine edit to a shared authorization rule still goes to **Standard**. |
| Complicated (analysis needed) | Recommend **Standard** for unresolved design trade-offs or cross-cutting work. If analysis before selection isolates a change meeting all Lightweight criteria, offer **Lightweight**. |
| Complex (experiments needed) | Recommend **Standard**. Use bounded, reversible probes to clarify behavior. A successful probe alone cannot verify the fix. |
| Chaotic (active incident) | Follow existing incident authority for containment. Recommend **Standard** for corrective work. Urgency grants no extra permissions. |
| Confusion (unclear intent or impact) | Recommend **Standard** and surface the missing decision or evidence. Keep implementation blocked while required intent or approval is missing. |

Reassess when evidence changes. If a Lightweight reconnect fix turns out to touch shared session ownership, stop and escalate to Standard under existing review rules.

## Minimal Lightweight path

Use existing commands and keep one authoritative criteria source:

1. Write `intent.md` with problem, desired outcome, and scope.
2. Put one-line `- AC-1: WHEN ... THEN ...` criteria under `## Acceptance Criteria` in either `spec.md` beside `intent.md` or a GitHub issue. Do not copy the criteria into a second file.
3. Run `orca spec-digest <name> local:spec.md` (or `github:owner/repo#n`). The reviewer verifies the digest and records `Status: APPROVED`, `Spec Source:`, and `Spec SHA-256:` under `## Intent Approval`.
4. Map each criterion ID in `.traceability.yaml` to a real test assertion, then run `orca record-red <name>` before implementing.
5. Implement, then run `orca verify <name> --base <pre-change-commit>` to replay the exact test bytes as RED on the base commit and GREEN on the final code.
6. Run `orca self-check <name>` and `orca gate-code <name>` against the staged non-empty Git diff (before committing). `orca gate-pipeline` verifies both the passing code verdict and the executable RED/GREEN receipt.

Do not add `proposal.md`, `design.md`, `tasks.md`, `plan.json`, `phase.json`, or a nested `specs/` tree inside a Lightweight change; mixed artifacts are rejected. `orca gate-plan <name>` reports that plan review is not applicable on an approved Lightweight spec.

## Progressive disclosure

Load only the required contract up front; load optional skills when the task needs them.

| Category | Skills / Artifacts | When to load |
|---|---|---|
| Required (Lightweight) | `intent`, `tdd`, `verify`; `intent.md`, one criteria source (`local:spec.md` or GitHub issue), `.traceability.yaml`, `self-check.md` (for `gate-code`) | Every Lightweight change. |
| Optional on demand | `archive`, `systematic-debugging`, `requesting-code-review`, `receiving-code-review`, `verification-before-completion`, `finishing-branch`, `apfs-cow-sisters`, `using-git-worktrees`, `subagent-driven`, `parallel-agents` | Load only when archiving, debugging, delegating, or managing isolated checkouts. |
| Standard only | `brainstorm`, `spec`, `design`, `plan`, `executing-plans`; `proposal.md`, `specs/<cap>/spec.md`, `design.md`, `tasks.md` | Cross-cutting, high-risk, ambiguous, or multi-task changes. |

## Hard guarantees vs optional heuristics

An agent may pick its own reasoning strategy, debug sequence, or subagent split. It may not skip or weaken any mandatory obligation.

- Hard guarantees (unchanged in both modes): approved intent and digest binding, independent acceptance mapping, real executable RED/GREEN replay against the pre-change commit, no worker-controlled oracle, no skipped/unmapped/stale tests passing, and existing Seal authority.
- Optional heuristics: whether to brainstorm multiple options, draft a prose design note, write a step-by-step task list, or split work across subagents.

## Static baseline measured on this repository

Measured on `master` (`55d97027`) with no paid LLM calls. Runtime token usage, elapsed time, and rework rate depend on model/provider settings and were not measured here.

| Metric | Standard | Lightweight (existing) | Delta |
|---|---:|---:|---|
| Core phase skill files | 8 (`intent`, `brainstorm`, `spec`, `design`, `plan`, `tdd`, `verify`, `archive`) | 4 with `archive` (`intent`, `tdd`, `verify`, `archive`) / 3 without | -4 to -5 files |
| Core phase skill text | 505 lines / 3,095 words / 20,982 bytes | 257 lines / 1,458 words / 10,042 bytes (3-skill: 196 / 1,206 / 8,212) | -52.1% bytes (-60.9% without `archive`) |
| All repository `skills/*/SKILL.md` | 20 files / 1,592 lines / 9,027 words / 59,918 bytes | Load required subset only (progressive disclosure) | Up to -86.3% bytes when loading 3 core skills |
| Authored change files | `intent.md`, `proposal.md`, `specs/<cap>/spec.md`, `design.md`, `tasks.md`, `.traceability.yaml`, `self-check.md` (7) | `intent.md`, `.traceability.yaml`, `self-check.md`, plus `spec.md` for local source (3 issue / 4 local) | -3 to -4 files (no duplicate spec or task list) |
| Typical CLI gate sequence | `intent`, `spec`, `design`, `plan`, `gate-plan`, `record-red`, `verify`, `self-check`, `gate-code`, `gate-pipeline`, `archive` (11) | `spec-digest`, `record-red`, `verify --base`, `self-check`, `gate-code`, `gate-pipeline` (6; `gate-plan` and `archive` optional) | -5 required commands |

## Comparison scenarios to check

These three scenarios from #99 verify mode selection and escalation without adding required artifacts or prompts for eligible work:

1. Bounded known fix (Clear, low risk, isolated test): offer Lightweight; skip `proposal.md`, `design.md`, and `tasks.md`; require approved `spec-digest`, `.traceability.yaml`, RED/GREEN `--base` replay, and `gate-code`/`gate-pipeline`.
2. Clear but high-risk edit (for example, shared authorization logic): recommend Standard even though the edit looks small or familiar; do not offer Lightweight.
3. Lightweight task whose scope expands (for example, a reconnect fix that touches shared session ownership): stop and escalate to Standard under existing review rules.

Negative gate checks already covered by `tests/cli/lightweight-spec.test.ts`, `tests/contract/compile.test.ts`, and `tests/verify/spec-source.test.ts` remain unchanged: draft intent refused, duplicate/malformed criteria refused, mixed Lightweight and Standard artifacts refused (even on force archive), untracked files outside the Lightweight diff refused, stale Git revision refused, and missing `--base` refused.

## Related work (out of scope here)

- #44 owns the obligation inventory contract.
- #98 FPL import is an optional future source, not a mandatory artifact.
- #97 formal verification remains optional/deferred.
- #100 owns `gate-plan` behavior; this guide does not modify `gate-plan`.
