---
name: apfs-cow-sisters
description: Colony sisters-only APFS Copy-on-Write (CoW) workspace workflow and zero-folder issue-pr verification gate
---

# APFS CoW + Sisters-Only Colony Workflow

Shared internal workflow for Colony sisters working on `rfcclub/*` repositories on macOS without external public-repo overhead or SSD wear from redundant `node_modules` installs.

## The 5-Step Flow

1. **Read Issue AC directly** (`--issue owner/repo#n` or local `--spec issue.md`) — skip creating throwaway `openspec/` change folders for straightforward bugfixes and enhancements unless running a multi-agent formal OpenSpec change.
2. **Isolate in an APFS CoW clone** (macOS):
   ```bash
   git fetch origin
   D=$("$HOME/scripts/apfs-checkout" /path/to/repo <sister>-<task> origin/master)
   cd "$D"
   ```
   - Reuses existing `node_modules` instantly via APFS clonefile (run `pnpm`/`bun`/`npm install` only if `lockfile` changed).
   - Never run `git worktree` inside an APFS CoW clone or develop on dirty `master`/`main` or legacy `ovnfs` `/checkouts/` mounts.
3. **Implement + Formalize Stateful Rules (`gdp-wired`):**
   Whenever your code touches `budget`, `quota`, `cap`, `rateLimit`, `allowance`, `transition`, `entitlement`, `permission`, `cooldown`, or `balance`:
   - Write an explicit invariant annotation right above or beside the rule:
     ```ts
     // gdp: law balance_never_negative: balance >= 0
     ```
   - Run `orca check` with dynamic profile escalation (`--profile auto` escalates stateful/auth diffs to `helium` rigor and runs `gdp-wired`).
4. **Gate with `orca check` (zero-folder `issue-pr` gate):**
   ```bash
   ORCA_ACTOR=alice \
   ORCA_TRUSTED_ROSTER_PATH=/absolute/path/to/host-roster.yaml \
   orca check --sisters-only --profile auto --require-isolation \
     --spec issue.md --test-cmd "npm test" --build-cmd "npm run build"
   ```
   - `--sisters-only` has no built-in identity list. Point `ORCA_TRUSTED_ROSTER_PATH` to a host-owned absolute YAML path outside the checkout (listing every allowed `agents` and `reviewers` login, including any harness aliases you use).
   - Host identity precedence is `ORCA_ACTOR` > `AGENT_ID` > variables named in comma-separated `ORCA_ACTOR_ENV` (empty default).
   - Repo-local `openspec/actors.yaml` and `.orca/sisters.json` are used in advisory mode only (without `--sisters-only`). See `docs/sisters-apfs-workflow.md` for the roster schema and migration example.
   - Adapts rigor (`carbon` fast-path on docs-only/trivial changes, `neon` balanced, `helium` strict + `gdp-wired` on stateful/auth code) while keeping all anti-confabulation gates active (no `0 tests ran`, no `.only()`, no filtered `--grep`/`-t`/`-k` runs).
5. **PR, Merge & Cleanup:**
   - Open PR on the Colony branch (`agora-colony-bot` / sister identity, `--auto --squash`), cap review back-and-forth at `<= 2` rounds, and remove only your clone once merged:
     ```bash
     rm -rf "$D"
     ```
