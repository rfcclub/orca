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

## 3. Configured Actor Verification (`--sisters-only`)

Orca ships with no built-in deployment identities or rosters. Under `--sisters-only`, `orca check` enforces two host inputs:

1. **Host identity precedence:** `ORCA_ACTOR` > `AGENT_ID` > any variable listed in comma-separated `ORCA_ACTOR_ENV` (empty by default). Repo-local `git config user.name` and unverified `--actor` flags never supply identity under `--sisters-only`.
2. **Host-owned roster (`ORCA_TRUSTED_ROSTER_PATH`):** an absolute path outside the candidate checkout pointing to a YAML file using the `openspec/actors.yaml` schema. List every identity you want trusted, including any harness-qualified aliases (for example, `alice-cli` alongside `alice`). A missing file or omitted name refuses with `COLONY-ACTOR-REJECTED`.

Example host roster (`/abs/path/to/host-roster.yaml`):

```yaml
agents:
  - alice
  - alice-cli
reviewers:
  - login: reviewer-bot
    kind: agent
```

Migration smoke example (using generic identities):

```bash
ORCA_ACTOR=alice \
ORCA_TRUSTED_ROSTER_PATH=/abs/path/to/host-roster.yaml \
orca check --sisters-only --profile auto --require-isolation \
  --test-cmd "npm test" --build-cmd "npm run build"
```

If an existing launcher sets a custom env variable instead of `ORCA_ACTOR` or `AGENT_ID`, opt it in explicitly with `ORCA_ACTOR_ENV=MY_AGENT_VAR`. Without `--sisters-only`, advisory mode also checks repo-local `openspec/actors.yaml` and `.orca/sisters.json`, which are never trusted for enforcement.

## 4. Formal Invariant Laws (`gdp-wired@0.77.0`)

Whenever adding or modifying stateful logic, annotate the invariant directly in source:

```ts
// gdp: law daily_quota_non_negative: used >= 0 && used <= limit
```

Then verify locally:

```bash
ORCA_ACTOR=alice \
ORCA_TRUSTED_ROSTER_PATH=/abs/path/to/host-roster.yaml \
orca check --sisters-only --profile auto --test-cmd "npm test" --build-cmd "npm run build"
```

C and C++: gdp-wired 0.77 reads a stated law on a class's methods (for example
`// gdp: law spent never passes the limit: spent_ <= limit_` over the method) and
proves or breaks it, as `scripts/test-gdp-wired.sh` shows. It writes no
certificate for a C or C++ proof, so the formal gate cannot check one: it reports
such a law as unknown and fails, never as proven. A broken C or C++ law fails the
gate too.
