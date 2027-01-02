# Orca — Usage Guide

Intent-guided spec-driven design framework with TDD superpowers. Built for AI agents and humans working together.

For investigation, decision and migration outcomes, see
[Outcome workflows](./docs/outcome-workflows.md). Use
`orca check-outcomes <change> [--local-review | --online]` to check scoped receipts and authenticate
human review. Findings, decision acceptance, tested code and live migration have
separate completion boundaries. Executable verify runs the local Vitest runner;
the explicit `--coverage-only` mode remains historical bookkeeping.

For approved plans executed through Pilotfish with bounded attempts, local ready
polling and durable resume, see [Bounded execution loop](./docs/loop-evidence.md).
Configure the model driver explicitly; ordinary file workflows require no GitHub account.

> Current as of v1.6.1. For the harness/debug-pipeline side (install
> across all four packages, seal-gate/pilotfish/hammerhead-debug
> integration, full walkthrough), see [HARNESS.md](./HARNESS.md).

---

## Table of Contents

1. [What is Orca?](#what-is-orca)
2. [Install](#install)
3. [Workflow Overview](#workflow-overview)
4. [Using the CLI](#using-the-cli)
5. [Detailed Agent Workflow](#detailed-agent-workflow)
6. [Skills Reference](#skills-reference)
7. [Workflow for Humans](#workflow-for-humans)
8. [Adapter: Claude Code](#adapter-claude-code)
9. [Adapter: Codex](#adapter-codex)
10. [Project Structure](#project-structure)
11. [Config](#config)
12. [FAQ & Troubleshooting](#faq--troubleshooting)

---

## What is Orca?

Orca is a collaboration framework between AI agents and humans, combining:

- **OpenSpec** — the propose → spec → design → tasks → apply → archive workflow, living specs, delta spec merge
- **Superpowers** — the TDD Iron Law (RED/GREEN/REFACTOR), bite-sized tasks with exact code, a verification gate
- **Intent Gate** — separates the problem from the proposed solution before writing a spec (Orca original)

**Core idea:** Everything is markdown, git-trackable. Humans read the spec, review the plan, approve via git merge. Agents execute each phase according to a SKILL.md.

**Tagline:** Intent → Spec → TDD → Trust

### When to use Orca?

- A feature has a complex spec and needs human review before code
- A project has multiple agents collaborating and needs a standard workflow
- TDD enforcement is required — no code before a test
- A feature needs traceability from intent → requirement → scenario → test
- You want to prevent an agent from confusing the user's proposed solution with the actual requirement

### When not to use it?

- Quick fixes / hotfixes (running the full workflow costs too much time)
- One-shot scripts, quick prototypes
- Agent decides the implementation on its own, no human review needed

---

## Install

### Global Install (GitHub Releases tarball)

Download `gotako-orca-1.7.1.tgz` and `gotako-orca-1.7.1.tgz.sha256` from
[GitHub Releases](https://github.com/rfcclub/orca/releases/tag/v1.7.1), verify
the checksum, and install the tarball:

```bash
shasum -a 256 -c gotako-orca-1.7.1.tgz.sha256
npm install -g ./gotako-orca-1.7.1.tgz
# or with pnpm (use an absolute path; pnpm 10 rejects relative paths in global installs):
# pnpm add -g "$PWD/gotako-orca-1.7.1.tgz"
```

### From Source

```bash
git clone <repo-url>
cd orca
pnpm install
pnpm build        # TypeScript compile
pnpm test         # run the test suite
```

### Verify Installation

```bash
orca --help
# Output: Orca — Intent-Guided Spec-Driven Design Framework with TDD Superpowers
```

---

## Workflow Overview

```
Human: idea / bug report
  │
  ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  INTENT → BRAINSTORM → SPEC → DESIGN → PLAN → TDD → VERIFY → ARCHIVE   │
└──────────────────────────────────────────────────────────────────────────┘
  │          │           │       │        │      │       │        │
  ▼          ▼           ▼       ▼        ▼      ▼       ▼        ▼
intent.md  proposal.md  spec.md design  tasks   code   verify   archive/
                                  .md      .md    +tests  .json    merged specs
```

| Phase | Agent Does | Human Does | Output |
|-------|-----------|-----------|--------|
| **Intent** | Separate problem from solution, capture outcome, non-goals, constraints | Review + approve intent | `intent.md` |
| **Brainstorm** | Socratic dialogue, explore context, propose 2-3 approaches | Review proposal, pick a direction | `proposal.md` |
| **Spec** | Write requirements as WHEN/THEN | Review spec, approve | `specs/<name>/spec.md` |
| **Design** | Architecture, data model, test strategy | Review design | `design.md` |
| **Plan** | Bite-sized tasks with exact code, TDD cycle | Review plan, approve | `tasks.md` |
| **TDD** | RED → GREEN → REFACTOR — code + tests | (wait for result) | Code + `.traceability.yaml` |
| **Verify** | Scenario coverage gate + run test suite + intent coverage | Review verify report | `.orca-verify.json` |
| **Archive** | Merge delta spec into living spec, validate before merge | Git merge + tag | Archive metadata |

---

## Using the CLI

**Workspace directory naming:** every command resolves its workspace
dir the same way (`getWorkspaceDir()` in `src/cli/utils.ts`): if a
directory named `openspec/` already exists in the project root, it's
used — this is intentional, for compatibility with the OpenSpec CLI's
own convention. Otherwise Orca falls back to `orca/`, which is
what `orca init` scaffolds on a brand-new project. This repo's own
workspace lives in `openspec/` (its old `orca/` was retired). Every
`orca/...` path below reads as `<orca/ or openspec/>/...`
depending on which one exists in your project.

### orca init

Creates the workspace structure (`orca/` by default) in a project:

```bash
cd my-project
orca init
```

Produces:
```
orca/
├── config.yaml              # default config
└── schemas/                 # schema files
```

### orca intent <name>

Creates the intent artifact — required for a workflow with the Intent Gate:

```bash
orca intent user-auth [--phase-json]
```

Creates `orca/changes/user-auth/intent.md` with 15 sections: Raw Request, Problem, Desired Outcome, Users/Actors, Current Context, Proposed Direction, Scope, Non-Goals, Constraints, Success Criteria, Risks, Ambiguities (Blocking + Non-Blocking), Assumptions, Spec Seeds, Intent Approval.

**Intent Gate:** `orca spec <name>` will:
- **Warn** (default) if intent.md doesn't exist yet
- **Hard block** if config has `intent.enforce: true`

### orca phase init <name>

Creates `phase.json` for a change, which turns phase-order enforcement on for it. `orca intent <name> --phase-json` does the same when the change is created. A change without `phase.json` (every change created before this command, and any created by plain `orca intent`) keeps working in degraded mode: commands warn `phase.json not found — running in degraded mode (no state enforcement)` and the transition guard does not check phase order.

```bash
orca phase init user-auth
```

Once `phase.json` exists the guard refuses a phase whose prior phase is not complete: `record-red` and `plan-json start` need the phases before `apply` complete, `gate-code` needs `apply` complete (`plan-json finish`, or `orca loop`), and `verify` needs `gate-code` complete. Recording the earlier phases (`intent`, `plan`, `branch`) is done by the operator or the loop setup, not by a plain workflow command, so enable enforcement only for a change driven that way. The command refuses to replace an existing `phase.json` and has no effect on the guard itself (`--skip-state-check` is unchanged).

### orca spec <name>

Creates a new change:

```bash
orca spec user-auth
```

Produces:
```
orca/changes/user-auth/
├── proposal.md              # proposal template
└── specs/
    └── auth/
        └── spec.md          # spec template
```

### orca design <name>

Adds a design to an existing change:

```bash
orca design user-auth
```

Creates `orca/changes/user-auth/design.md`

### orca plan <name>

Adds an implementation plan:

```bash
orca plan user-auth
```

Creates `orca/changes/user-auth/tasks.md`

### orca show [name]

View change details:

```bash
orca show                    # list all changes with I/P/D/T/V flags
orca show user-auth          # view details of one change
```

### orca verify [name]

Executes every mapped SHALL/MUST Scenario or Property with local Vitest.
Property execution uses the seeded fast-check helper and actual run/discard/category
receipts; see [Property evidence](docs/property-evidence.md).
The receipt binds assertion, source, test, runner and reporter hashes; YAML
`status` is never test proof:

```bash
orca verify                    # verify all changes
orca verify user-auth          # verify one change
orca verify user-auth --coverage-only  # legacy bookkeeping; non-executable
orca verify user-auth --base <commit>  # fail at base, pass at current source
```

Output: `.orca-verify.json` in the change directory.

### orca check-contract <name>

Reads one change's spec (Standard `spec.md` files or a Lightweight criteria
source) and its `.traceability.yaml`, and prints the obligation inventory with
every problem it finds in one pass. It runs no tests, writes no file and
approves nothing; a GitHub Spec Source is read only with `--resolve-github`:

```bash
orca check-contract user-auth                  # human-readable inventory
orca check-contract user-auth --json           # machine-readable result
orca check-contract value-fix --resolve-github # also read a github: source
```

Exit code 0 means no error-severity diagnostic. `execution` is always
`NOT_RUN`: a valid contract is not test evidence; run `orca verify` for that.
`orca verify` reads the same compiled contract, so both apply one set of
rules. Fields and diagnostic codes: [Contract inventory](docs/contract-inventory.md).

### orca verify-receipt <receipt.json>

Checks a Seal agent-execution receipt against a trusted expectation file: the
approved intent and policy version, plus the stored head hash, policy digest,
source revision, agent and the attempts an independent observer saw. Each of
those left out is UNKNOWN, so VERIFIED needs all of them. It writes nothing and
authorizes nothing:

```bash
orca verify-receipt receipt.json --expect expectation.json
orca verify-receipt receipt.json --expect expectation.json --json
orca verify-receipt receipt.json --expect expectation.json --replay-policy policy.json
```

`--replay-policy` re-judges the recorded actions against a policy for audit. It
runs nothing, grants nothing and never changes the exit code.

Exit code 0 means VERIFIED. BLOCKED, FAILED and UNKNOWN exit 1. Fields, checks
and verdicts: [Seal agent-execution receipts](docs/seal-receipts.md).

### orca archive <name>

Archives a verified change:

```bash
orca archive user-auth
orca archive user-auth --force --reason="minor doc update"
```

Gate: verify must pass. Pre-merge validation checks the merged spec before writing. If validation fails, the archive is blocked.

### orca status

View the status of all changes + coverage:

```bash
orca status
```

### orca adapt <tool>

View adapter instructions:

```bash
orca adapt claude-code
orca adapt codex
```

### orca self-check <name>

Scaffolds `self-check.md` — declare claims, evidence, known limitations, and unresolved assumptions before the code gate runs:

```bash
orca self-check user-auth
```

### orca gate-plan <name>

Runs the SEAL plan review with the success criteria locked from the intent. It needs an intent with an approval record (`Status: APPROVED`). The one exception is an approval-exempt bug intent exactly as `orca issue open` generates it for a bug issue (the `Issue:` line, the generated bug preamble and the final `Status: NOT REQUIRED (bug fix: the PR approval is the gate)` approval section); any other wording, hand-written status or edited marker is refused. The exemption only admits plan review, grants no approval, and the verdict file records `intent_approval: "bug-exempt"`. The intent still needs a `## Success Criteria` section with bullets.

```bash
orca gate-plan user-auth
```

### orca gate-code <name>

Runs the SEAL gate on the current diff — deterministic + optional LLM review, produces a trust score and a PASS/REVISE/BLOCK-style verdict:

```bash
orca gate-code user-auth [--skip-state-check] [--llm [provider]]
```

The reviewed diff is collected from `git diff HEAD` with an explicit ceiling of 64 MiB of git output. If the complete diff cannot be collected (it exceeds the ceiling, git exits non-zero, or git is missing) the gate stops with a `diff_collection_failed` diagnosis, records no verdict, and never reviews an empty diff or the self-check claims instead.

Test evidence: every self-check command record whose command contains `test` is used, not just the first. Records are put in a canonical order (sorted by command, then raw record order), so reordering distinct commands changes nothing. With one matching record, the review, mutation probe and bound `test_log_sha256` use that record's raw output exactly as in earlier releases, so historical receipts are unchanged. With several, they use a framed aggregate that carries each record's command, exit code, output size, output hash and raw output, plus a count of records with a non-zero or missing exit code, so a failing record cannot hide behind a passing one. The verdict also records each bound record under `evidence_bound.test_records`. Aggregated output above 16 MiB, or a malformed record (non-string output, non-integer exit code), stops the gate with `test_evidence_invalid`; nothing is truncated.

### orca craft <name>

Shows the craft review verdict (maintainability) for a change — if none exists yet, prints the prompt to generate one:

```bash
orca craft user-auth
```

### orca gate-pipeline

Aggregates every change's gate verdicts into one SHIP/HOLD/REQUEST_REVIEWERS pipeline decision:

```bash
orca gate-pipeline
```

`REQUEST_REVIEWERS` means the work is done as far as the author can judge and
independent reviewers are asked to check it: commit, push and open or update
the pull request; the push requests review. It exits non-zero and never counts
as SHIP or permission to merge. The old names `ESCALATE_TO_HUMAN` and
`ESCALATE_TO_REVIEWER` are read as `REQUEST_REVIEWERS`, in stored files too.
For a Lightweight change the review request counts only while its verdict is
bound to the approved spec, the current revision and diff, and the executable
evidence is valid; otherwise the change holds.

### orca learn <name>

Extracts lessons from a change's gate history (what tripped the gate, how it was resolved):

```bash
orca learn user-auth
```

### orca plan-json <action> <name> [options]

Weak-model task list, nested inside `phase.json`'s apply phase — the mechanical alternative to hand-writing `tasks.md` for models that need small, hash-chained, individually gated tasks. Phase order is enforced only for a change that has `phase.json` (`orca phase init <name>`); otherwise it runs in degraded mode:

```bash
orca plan-json init user-auth --trace INTENT-ID --resolved-by <name>
orca plan-json add user-auth --id TASK-1 --behavior "..." --acceptance "..." --files a.ts,b.ts --test tests/a.test.ts [--consumes ...]
orca plan-json start user-auth TASK-1 [--skip-state-check]  # executes task.test and records RED
orca plan-json complete user-auth TASK-1 [--debug-session ... --debug-cycle ... --root-cause ...] [--escalated]
orca plan-json finish user-auth   # closes the "apply" phase once every task is complete
orca plan-json show user-auth     # no options
```

### orca publish [--dry-run]

Publishes the current package version to npm — `--dry-run` packs and reports size without actually publishing:

```bash
orca publish --dry-run
orca publish
```

---

## Detailed Agent Workflow

### Phase 0: Intent

**Goal:** Separate the desired outcome from the proposed solution. Guards against a common mistake: the user hands over a solution, and the agent mistakes it for the requirement.

**How:**
1. Read the raw request, capture it verbatim
2. Separate: Problem (the real issue) ≠ Proposed Direction (the solution the user suggested)
3. Identify Non-Goals — what's explicitly excluded
4. Detect hidden implications: security, data, migration, compatibility
5. Classify ambiguity: Blocking (must resolve) vs Non-Blocking (can proceed with an assumption)
6. Write Spec Seeds — candidate requirements, NOT yet binding
7. Set status DRAFT, wait for human approval

**Output:** `intent.md`

### Phase 1: Brainstorm

**Goal:** Explore the problem, produce a proposal.

**How:**
1. Socratic dialogue — one question at a time with the human
2. Explore: problem, constraints, existing solutions
3. Generate at least 2-3 approaches
4. Each approach has: idea, trade-offs, risks

**Output:** `proposal.md`

### Phase 2: Spec

**Goal:** Write requirements-as-code with WHEN/THEN scenarios.

**Format:**
```markdown
### Requirement: <title> (SHALL|MUST|SHOULD|MAY)

<description>

#### Scenario: <title>

WHEN <condition>
THEN <expected outcome>
```

**Rules:**
- Every requirement has an RFC 2119 keyword: `SHALL` / `MUST` / `SHOULD` / `MAY`
- SHALL and MUST are mandatory — a test is required
- A scenario doesn't use OR (split into 2 scenarios if needed)
- AND clauses are fine within the same scenario

**Output:** `specs/<capability>/spec.md`

### Phase 3: Design

**Goal:** Technical design + test strategy.

**Contents:**
- Architecture decisions + rationale
- Test strategy: map scenarios → test files
- File structure changes
- Data model changes (if any)

**Output:** `design.md`

### Phase 4: Plan

**Goal:** Bite-sized tasks with exact code, TDD cycle.

**Rules:**
- Every task has a **Files** section (Create/Modify/Test + paths)
- Every step is bite-sized (2-5 minutes)
- Every step has exact code — **no placeholders, no TBD**
- TDD cycle: RED → GREEN → REFACTOR → COMMIT

**Output:** `tasks.md`

### Phase 5: TDD (Apply)

**Goal:** Implement following the TDD Iron Law.

**Iron Law:** No production code without a failing test first.

**Output:** Code + `.traceability.yaml`

### Phase 6: Verify

**Goal:** Coverage gate.

**Output:** `.orca-verify.json`

### Phase 7: Archive

**Goal:** Merge the spec, close out the change.

**Gate:** Verify passes. Pre-merge validation blocks if the merged spec fails.

---

## Skills Reference

Orca ships 18 skills — each one corresponds to a phase or a cross-cutting concern:

| Phase | Skill Directory | Trigger |
|-------|----------------|---------|
| Intent | `skills/intent/SKILL.md` | `/lk:intent` |
| Brainstorm | `skills/brainstorm/SKILL.md` | `/lk:brainstorm` |
| Spec | `skills/spec/SKILL.md` | `/lk:spec` |
| Design | `skills/design/SKILL.md` | `/lk:design` |
| Plan | `skills/plan/SKILL.md` | `/lk:plan` |
| TDD | `skills/tdd/SKILL.md` | `/lk:apply` |
| Verify | `skills/verify/SKILL.md` | `/lk:verify` |
| Archive | `skills/archive/SKILL.md` | `/lk:archive` |
| Executing Plans | `skills/executing-plans/SKILL.md` | Execute plan tasks sequentially |
| Subagent-Driven | `skills/subagent-driven/SKILL.md` | Per-task subagent dispatch |
| Verification | `skills/verification-before-completion/SKILL.md` | Evidence before assertions |
| Finishing Branch | `skills/finishing-branch/SKILL.md` | Merge/PR/cleanup |
| Parallel Agents | `skills/parallel-agents/SKILL.md` | Dispatch independent tasks |
| Writing Skills | `skills/writing-skills/SKILL.md` | Create new Orca skills |
| Systematic Debugging | `skills/systematic-debugging/SKILL.md` | Any bug/test failure/unexpected behavior — find root cause before proposing a fix |
| Requesting Code Review | `skills/requesting-code-review/SKILL.md` | Completing tasks or major features — dispatches a reviewer subagent |
| Receiving Code Review | `skills/receiving-code-review/SKILL.md` | Before implementing review feedback — requires verification, not just agreement |
| Using Git Worktrees | `skills/using-git-worktrees/SKILL.md` | Starting feature work that needs isolation from the current workspace |

---

## Workflow for Humans

Humans don't write code (that's the agent's job). Humans:

1. **Review & Approve** — read the intent, proposal, spec, design, plan
2. **Git merge** — approve changes
3. **Catch what agents miss** — edge cases, business logic, design flaws
4. **Decide direction** — pick an approach from the brainstorm, approve the intent

| Phase | File to Read | What to Check |
|-------|-------------|-----------|
| Intent | `intent.md` | Is the problem right? Are non-goals sufficient? Is ambiguity resolved? |
| Brainstorm | `proposal.md` | Is the direction right? |
| Spec | `spec.md` | Are requirements sufficient? Any missing edge case? |
| Design | `design.md` | Is the architecture reasonable? |
| Plan | `tasks.md` | Are tasks feasible? Anything missed? |
| Verify | `.orca-verify.json` | Is coverage sufficient? Do tests pass? |

---

## Adapter: Claude Code

### Install

```bash
cd ~/repo/orca
bash adapters/claude-code/generate-skills.sh
```

### Slash Commands

| Command | Phase |
|---------|-------|
| `/lk:intent` | Intent Gate |
| `/lk:brainstorm` | Brainstorm |
| `/lk:spec` | Spec |
| `/lk:design` | Design |
| `/lk:plan` | Plan |
| `/lk:apply` | TDD |
| `/lk:verify` | Verify |
| `/lk:archive` | Archive |

---

## Adapter: Codex

```bash
cd ~/repo/orca
bash adapters/codex/generate-instructions.sh
```

See `adapters/codex/AGENTS.md` for details.

---

## Project Structure

```
my-project/
├── orca/
│   ├── config.yaml
│   ├── changes/
│   │   └── user-auth/
│   │       ├── intent.md              # Intent artifact
│   │       ├── proposal.md
│   │       ├── specs/auth/spec.md
│   │       ├── design.md
│   │       ├── tasks.md
│   │       ├── .traceability.yaml
│   │       └── .orca-verify.json
│   ├── specs/                         # Living specs
│   │   └── auth/spec.md
│   ├── archive/                       # Completed changes
│   └── schemas/                       # Templates + schemas
├── src/
└── tests/
```

---

## Config

`orca/config.yaml`:

```yaml
schema: spec-driven

tdd:
  framework: vitest
  enforce: true
  coverage_threshold: 100

intent:
  enforce: false                       # true = hard block spec without intent
  require_approval_before_spec: false   # true = intent must be APPROVED
  require_no_blocking_ambiguities: false # true = no blocking ambiguities allowed

context: |
  Project: my-project
  Stack: TypeScript, Bun

rules:
  intent:
    - Separate outcome from solution
    - Include scope and non-goals
    - Status must be APPROVED before spec phase (when enforced)
  proposal:
    - Include motivation and non-goals
  specs:
    - Every requirement needs ≥1 Scenario or Property
    - Scenarios use WHEN/THEN format
  design:
    - Include test strategy section
  tasks:
    - Bite-sized steps with exact code
    - No placeholders
```

---

## FAQ & Troubleshooting

### "orca: command not found"?

```bash
export PATH="$(pnpm bin):$PATH"
# or use npx
npx orca <command>
```

### Intent Gate blocking spec?

Add intent.md first:
```bash
orca intent <name>
# Or disable the gate:
# config: intent.enforce: false
```

### Verify failing?

Check `.traceability.yaml` — every SHALL/MUST scenario needs a test mapping.

### Archive blocked by validation?

Fix the spec to match the expected format (needs a Purpose section, scenarios need a THEN clause), verify again, then archive.

### Want to cancel a change?

```bash
rm -rf orca/changes/<name>
```

---

*Intent → Spec → TDD → Trust*

## Lightweight spec source

Choose this opt-in workflow for one bounded behavior. Leave the standard
OpenSpec workflow in place for changes with cross-cutting design, task
dependencies, mandatory Properties or a durable contract. Lightweight mode
does not replace any gate on an existing full-workflow change.

Before opting in, the reviewer should be able to answer **yes** to all three:

- Can we agree on the observable behavior before coding and map each criterion
  to an assertion that should fail on the pre-change code?
- Is this one independent change we can revert without a coordinated rollback?
- Does it leave stored schemas, permissions and shared contracts unchanged?

When any answer is no or unknown, use Standard. File count and model choice
do not decide the mode. If implementation reveals a wider contract, stop and
return to Standard for review. This checklist is guidance, not an automatic classifier.

1. Keep the problem, desired outcome and scope in a separate `intent.md`. Put
   observable, stable-ID criteria under one `## Acceptance Criteria` heading
   in **either** `spec.md` beside the intent (no GitHub needed) **or** a chosen issue:

   ```markdown
   ## Acceptance Criteria
   - AC-1: WHEN the value is read THEN it is two.
   ```

   Use one line per criterion. This is not the full Requirement/Scenario/
   Property grammar. If you need that grammar, use the standard workflow.
2. Run `orca spec-digest value-fix local:spec.md` or
   `orca spec-digest value-fix 'github:owner/repo#123'`. The command is read-only.
   The reviewer reviews the criteria and puts the two output lines in the
   existing `## Intent Approval` section next to its `Status: APPROVED` record.
   Trailing HTML annotations on those approval lines do not change the
   binding. Keep notes outside the criteria section itself.
   This records the source and digest, not a copy of the criteria. For local
   mode the digest binds the entire file; for issue mode it binds the exact
   section body. Issue mode uses your existing `gh` sign-in and reopens the
   selected issue read-only each time it checks the binding. An edit to the
   approved bytes needs a new approval; unavailable GitHub access does not pass.
   The recorded approval and hash are repository text, not proof of the
   approver's identity. The reviewer should run `spec-digest` against the
   selected source and compare it with the record. Orca does not treat the GitHub
   issue's state or labels as approval.
3. Map each ID in the existing `.traceability.yaml` file to a test, for example:

   ```yaml
   scenarios:
     - scenario: AC-1
       test: tests/value.test.ts
   ```

   Use the ID in the assertion name (for example, `[AC-1] reads the value`) or
   an explicit `assertion` mapping. Run `orca record-red value-fix` before
   implementing. RED must be a failing mapped assertion, not a timeout,
   missing or skipped test, or a setup or unrelated test failure.
4. Implement and run `orca verify value-fix --base <pre-change-commit>`.
   Executable verification requires the same test bytes to establish RED on
   the pre-change code and GREEN on the final code. The receipt includes the
   approved source binding; coverage-only status is not verification. Replay
   verifies behavior against that base; it is not proof of when edits were made.

On this path `orca gate-plan <name>` checks the approved binding and reports
that plan review is not applicable; it does not emit a plan PASS. Run
`orca self-check <name>` and `orca gate-code <name>` for code review against
the approved criteria. Stage new source and test files before code review,
but do not commit the change first: the gate reviews the non-empty diff
against Git HEAD. Non-ignored untracked files outside generated review
artifacts must be staged or removed before the code or pipeline gate. `orca gate-pipeline` requires a current passing code
verdict bound to the Git revision and diff, plus executable RED/GREEN evidence
for Lightweight. Bare `orca verify`
rechecks existing Lightweight evidence without replacing its receipt; use the
named command with `--base` to generate or refresh that receipt. The
task-driven `orca loop` is for Standard plans.

On SIGINT, SIGTERM or SIGHUP, `orca loop` kills every model, reviewer and suite process
group it started and waits for them to exit (SIGTERM, then SIGKILL after 5 s). The
worker stops its own model process group on the same signal. Only after exit is confirmed does
it write state `stopped`, release its lock and exit non-zero (128 plus the signal number). If
exit cannot be confirmed, it keeps the project lock with a custody record inside it, and the next `orca loop` run
refuses to start until those processes are gone. The record is written as pending as soon as a stop
begins, so a failed later write still blocks a new owner. The lock is
`orca-loop.lock` in the repository's git directory (usually `.git/orca-loop.lock`). When the
record cannot be written into the lock, in place or by replacing the file, it goes to a separate
file beside it, `orca-loop.lock.custody`, bound to the same lock owner. The next run reads that
file only when the lock itself holds no record, and ignores one bound to another owner. If the
file exists but cannot be read, or does not parse, the next run refuses with
`Custody record unreadable; operator recovery required` or
`Custody record malformed; operator recovery required`.

To recover from any custody refusal: make sure the earlier loop process (the `pid` in the lock)
and its model, reviewer and suite processes no longer run, and that no other `orca loop` is
starting in the same repository, then remove `orca-loop.lock` and, if it exists,
`orca-loop.lock.custody`.

A stop is unrecorded when its outcome cannot be written: the loop exits with status 1, the
saved state is left as it was (it may still say `running`), and the lock is kept. If the pending
record was written when the stop began, it still blocks the next run, which refuses with
`Previous loop could not confirm its processes stopped; operator recovery required` until an
operator recovers as above. Only if nothing could be written at all, neither into the lock nor
into the `.custody` file, does the lock stay with no record; the next run then treats it like a
lock left by a crash and takes it over once its owner is dead, so check for stray processes
before starting again.

A worker that the parent had to force down, or whose completion receipt has not arrived
within 2 s after its group is gone, counts as unconfirmed. An attempt already counted stays
counted, and the next `orca loop` run resumes from the saved state. Limit: SIGKILL (and a
crash or power loss) cannot be handled, so the loop cannot clean up. The model's process
group may keep running, the state may still say `running`, and the lock stays until the
next run finds its owner dead.

Do not add `proposal.md`, `design.md`, `tasks.md`, `plan.json`, `phase.json`,
or a nested `specs/` tree to this lightweight change; mixed artifacts are
rejected rather than silently ignored. Archive revalidates the executable
receipt but does not promote a lightweight spec to the living specifications.
Force archive can skip the executable receipt check, but a Lightweight change
still needs a valid approved source and cannot contain mixed workflow artifacts.

### Lightweight grammar limits

Orca reads the opt-in fields the way Markdown renders them, and only that much:

- `## Intent Approval`, `## Acceptance Criteria`, `Status:`, `Spec Source:`,
  `Spec SHA-256:` and `- AC-n: WHEN ... THEN ...` lines may be indented by up
  to three spaces. Four spaces or a tab make a code block, which is ignored.
- Text inside fenced code blocks and HTML comments is ignored. A line that
  starts with `<!--` shows no metadata, even after the comment closes. An
  inline comment after visible text is dropped and the text on both sides is
  kept, so `Status: <!-- reviewed --> APPROVED` reads as `Status: APPROVED`.
- Inside `## Acceptance Criteria` every non-blank line must be one criterion.
  Notes, comments or wrapped lines there are an error, not ignored.
- An approval section with neither `Spec Source:` nor `Spec SHA-256:` is a
  Standard change. When either field is present, both must appear exactly once
  and the status must be `APPROVED`, or the commands fail instead of falling
  back to Standard.
- `github:owner/repo#n` reads github.com through `gh`. GitHub Enterprise hosts
  need a new source syntax and are not supported.
- Trust memory: the Standard code gate saves Seal's trust memory before the
  mutation probe; the Lightweight gate saves it only after the approved
  binding and the reviewed diff are confirmed, so a failed binding check never
  changes it. The difference is intentional.
