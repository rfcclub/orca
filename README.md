# Orca

[![Release](https://github.com/rfcclub/orca/actions/workflows/release.yml/badge.svg?branch=master)](https://github.com/rfcclub/orca/actions/workflows/release.yml)

Intent-guided spec-driven design framework with TDD superpowers. For AI agents and humans.

> Formerly LoomKit. Repos created with LoomKit keep working: the old `.loomkit-verify.json` and `loomkit/` workspace directory are still read.

## Why Orca?

AI agents building software fail the same ways, repeatedly:

- They read a vague request, silently pick a solution, and build that
  instead of the actual requirement — the user's *proposed fix* gets
  treated as *the spec*.
- Tests get written after the code, or skipped — nothing proves the
  result does what it claims.
- "Done" is whatever the agent says it is. No independent check runs
  before a human sees the diff.
- Work spanning multiple sessions or agents loses its trail: why a
  decision was made, what was explicitly out of scope, what's still
  unverified.

Orca is a set of gates that catch these before they ship:

- **Intent Gate** — separates the real problem from the proposed
  solution, captures non-goals and ambiguities, *before* a spec exists.
- **Spec as WHEN/THEN scenarios** with SHALL/MUST/SHOULD keywords — a
  requirement either has a Scenario or Property mapped to a real test, or it
  doesn't ship.
- **TDD Iron Law** — no production code without a failing test first,
  enforced by the workflow, not a reminder in a doc.
- **`orca verify`** — executes mapped local Vitest assertions and binds the
  receipt to source, test, runner and reporter bytes. YAML `status` is
  bookkeeping only; `--coverage-only` is explicit historical bookkeeping and
  cannot establish implementation acceptance.
- **Everything is markdown + JSON, git-tracked** — a human reviews the
  actual spec/plan/verify report and approves via a normal git merge,
  not a chat summary.

> **Install from GitHub Releases.** Download the release tarball and its `.sha256`
> sidecar from [GitHub Releases](https://github.com/rfcclub/orca/releases/tag/v1.7.1),
> verify the checksum, and install the `.tgz` locally (`npm` publishing is off).
>
> **Two workflows.** This README covers the spec-driven flow below
> (Intent → Spec → Design → Plan → TDD → Verify → Archive). For the
> weak-model / hash-chained task pipeline (`plan.json`, `gate-code`,
> mutation-probing, hypothesis-gated debugging), see
> **[HARNESS.md](./HARNESS.md)**.

## Quick Start

The normal workflow uses local files and needs no GitHub account, `gh` command
or network connection. GitHub issue integration is optional. Outcome workflows
also support [local signed review](./docs/outcome-workflows.md#local-review);
ordinary coding work needs no reviewer-key setup.

```bash
# Install from GitHub Releases tarball (after downloading and verifying the .sha256)
npm install -g ./gotako-orca-1.7.1.tgz
# OR with pnpm (use an absolute path; pnpm 10 rejects relative paths in global installs):
# pnpm add -g "$PWD/gotako-orca-1.7.1.tgz"
# OR use from repo
cd ~/repo/orca
pnpm build

# Use in any project
mkdir my-project && cd my-project
orca init
orca intent my-feature   # separate problem from solution first
orca spec my-feature
```

## Workflow

```
intent → brainstorm → spec → design → plan → tdd → verify → archive
    │         │          │        │        │      │        │        │
 intent.md  proposal   spec.md  design  tasks   code    verify  archive/
            .md                 .md      .md    +tests  .json   merged specs
```

### Choose a workflow

Use the **standard workflow** above by default for multi-step, cross-cutting,
high-risk, or long-lived changes. For one bounded behavior with independently
testable criteria, opt in to the **lightweight workflow**: separate approved
intent, one issue or local spec as the authoritative source, then the same RED
and GREEN assertions replayed against the pre-change commit and final code.
It does not require design or task files. See [Lightweight quick start](./docs/lightweight-quickstart.md) and [Lightweight spec source](./USAGE.md#lightweight-spec-source).

## Commands

| Command | Description |
|---------|-------------|
| `orca init` | Scaffold orca/ directory |
| `orca intent <name>` | Create intent artifact (problem, outcome, non-goals) |
| `orca spec <name>` | Create change with proposal + spec |
| `orca design <name>` | Add technical design |
| `orca plan <name>` | Add TDD implementation plan |
| `orca verify [name]` | Run coverage gate |
| `orca archive <name>` | Archive verified change |
| `orca status` | Show all changes + coverage |
| `orca show [name]` | Show change details (all if no name) |
| `orca adapt <tool>` | Show adapter setup |
| `orca self-check <name>` | Scaffold self-check.md (claims, evidence, limitations) |
| `orca gate-code <name>` | Run SEAL gate on current diff |
| `orca check-outcomes <name>` | Check optional outcome evidence; add `--local-review` or `--online` for review |
| `orca review-outcome <name>` | Sign an eligible local stage with a configured reviewer key |
| `orca craft <name>` | Show craft review verdict (maintainability) |
| `orca gate-pipeline` | Aggregate all change verdicts → SHIP/HOLD/REQUEST_REVIEWERS |
| `orca learn <name>` | Extract lessons from gate history |
| `orca plan-json <action> <name>` | Weak-model task list (init/add/start/complete/finish/show) |
| `orca publish [--dry-run]` | Publish current version to npm |

## Skills

| Phase | Skill | Description |
|-------|-------|-------------|
| Intent | `skills/intent/SKILL.md` | Capture problem, outcome, non-goals before spec |
| Brainstorm | `skills/brainstorm/SKILL.md` | Socratic exploration, 2-3 approaches |
| Spec | `skills/spec/SKILL.md` | WHEN/THEN requirements-as-code |
| Design | `skills/design/SKILL.md` | Technical design with test strategy |
| Plan | `skills/plan/SKILL.md` | Bite-sized TDD tasks, exact code |
| TDD | `skills/tdd/SKILL.md` | RED/GREEN/REFACTOR enforcement |
| Verify | `skills/verify/SKILL.md` | Executed Scenario/Property evidence |
| Archive | `skills/archive/SKILL.md` | Merge specs, archive change |
| Executing Plans | `skills/executing-plans/SKILL.md` | Execute plan tasks sequentially |
| Subagent-Driven | `skills/subagent-driven/SKILL.md` | Per-task subagent dispatch |
| Verification | `skills/verification-before-completion/SKILL.md` | Evidence before assertions |
| Finishing Branch | `skills/finishing-branch/SKILL.md` | Merge/PR/cleanup options |
| Parallel Agents | `skills/parallel-agents/SKILL.md` | Dispatch independent tasks in parallel |
| Writing Skills | `skills/writing-skills/SKILL.md` | Create and review Orca skills |
| Systematic Debugging | `skills/systematic-debugging/SKILL.md` | Root-cause any bug/test failure before proposing a fix |
| Requesting Code Review | `skills/requesting-code-review/SKILL.md` | Dispatch a reviewer subagent before merging |
| Receiving Code Review | `skills/receiving-code-review/SKILL.md` | Verify feedback before implementing it |
| Using Git Worktrees | `skills/using-git-worktrees/SKILL.md` | Isolated workspace for feature work |

## Users

- **AI agents** → follow SKILL.md workflow (18 skills)
- **Humans** → read markdown specs, review plans, git approve

## Adapters

| Tool | File | Status |
|------|------|--------|
| Claude Code | `adapters/claude-code/CLAUDE.md` | ✅ |
| Codex | `adapters/codex/AGENTS.md` | ✅ |
| Maki | none; link skills into `.agents/skills/`, see [docs/maki.md](docs/maki.md) (not yet run on Maki) | 📄 Docs only |
| Claude Cowork | `adapters/claude-cowork/` | 🔮 Future |
| Codex App | `adapters/codex-app/` | 🔮 Future |

## Development

```bash
pnpm build    # TypeScript compile
pnpm test     # Run 65+ tests
```

Releases follow GitHub milestones: close the milestone named after the version to release it. See [Releasing](./docs/releasing.md).

## Ecosystem

Orca is part of a larger harness pipeline — see
**[HARNESS.md](./HARNESS.md)** for how it fits with pilotfish,
seal-gate, and hammerhead-debug.

## Credits

`hammerhead-debug`'s `dap` probe kind shells out to
[debug-skill](https://github.com/rfcclub/debug-skill) (a fork of
[AlmogBaku/debug-skill](https://github.com/AlmogBaku/debug-skill), MIT).

## License

MIT
