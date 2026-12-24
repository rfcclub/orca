# Colony Sisters Workflow: APFS CoW + Dynamic Profiles + `gdp-wired`

This guide documents how Colony sisters run the streamlined `issue-pr` workflow on macOS without bypassing technical verification.

## 1. Workspace Isolation (`apfs-cow` first on macOS)

Instead of `git worktree` (which shares `.git` state) or legacy `ovnfs` mounts (`/checkouts/`), clone via APFS Copy-on-Write:

```bash
D=$("$HOME/scripts/apfs-checkout" "$HOME/work/<repo>" <sister>-<task> <sha-or-ref>)
cd "$D"
```

- `node_modules` comes with the APFS clone when present; only reinstall if the lockfile changed.
- `orca check` automatically records `workspace_isolation.kind` (`apfs-cow`, `worktree`, `isolated-branch`, `ovnfs-legacy`, or `shared-main`) in its SHA-bound receipt. Pass `--require-isolation` to block non-isolated worktrees/shared-main checkouts.
- Clean up after PR merge with `rm -rf "$D"`.

## 2. Dynamic Rigor Profiles (`auto | helium | neon | carbon`)

`orca check --profile <mode>` and `seal --profile <mode>` adapt ceremony to diff risk and model tier without ever disabling safety or anti-confabulation gates (`E001`, `TW201`, `TW206`, `TW207`, `FM-*`, `AX501`):

| Profile | When `auto` picks it | What changes |
|---|---|---|
| `carbon` | Docs-only or low-risk non-stateful diffs | Skips formal prover & L2/wording ceremony (`CL402`); anti-confabulation checks still enforce real tests |
| `neon` | Regular bugfixes and non-stateful code | Balanced `auto` formal + `auto` test/build checks |
| `helium` | Stateful (`budget`, `cap`, `quota`, `rateLimit`, `transition`, `permission`) or auth/security changes | Escalates formal verification (`gdp-wired` `required` when stateful rules appear) + full rigor |

## 3. Sisters-Only Verification (`--sisters-only`)

Use `--sisters-only` (optionally `--actor <actor-id>`) so `orca check` verifies the host identity (`ORCA_ACTOR`, `AGENT_ID`, or any variable named in `ORCA_ACTOR_ENV`) against the configured roster file (`ORCA_TRUSTED_ROSTER_PATH`) before emitting `SHIP`. Orca ships with no built-in deployment identities; with no roster configured, `--sisters-only` refuses. Advisory mode (without `--sisters-only`) also checks repo-local `openspec/actors.yaml` and `.orca/sisters.json`.

## 4. Formal Invariant Laws (`gdp-wired@0.73.0`)

Whenever adding or modifying stateful logic, annotate the invariant directly in source:

```ts
// gdp: law daily_quota_non_negative: used >= 0 && used <= limit
```

Then verify locally:

```bash
orca check --sisters-only --profile auto --test-cmd "npm test" --build-cmd "npm run build"
```
