# Using Orca skills from Maki

Status: documentation only. Orca ships **no Maki adapter**. This page was
written without an installed Maki, so nothing here has been run against one.
Every step marked "check" must be confirmed on your Maki before you rely on it.

Maki: <https://github.com/tontinton/maki>. Docs:
[skills](https://maki.sh/docs/skills/), [headless](https://maki.sh/docs/headless/).

## Tested versions

| Maki version | Discovery checked | Invocation checked | Headless checked |
| --- | --- | --- | --- |
| none | no | no | no |

Add a row only after you ran the checks below. Record the output of
`maki --version` in the row.

## How skills reach Maki

Per the Maki docs, project skills are found under `.agents/skills/`,
`.claude/skills/`, `.opencode/skills/` and `.maki/skills/`. Orca's
repository-root `skills/` is not on that list. Link or copy Orca's skills into
one of those folders in your project. Use `.agents/skills/` (or
`.claude/skills/` if you already use it).

Each Orca skill is a folder `skills/<name>/SKILL.md` with a `name:` and a
`description:` in its front matter. Keep the folder name equal to `name:`.

Set the source once. Use an absolute path to a pinned Orca checkout (see
"Updates, pinning, rollback"):

```sh
ORCA_CHECKOUT="/absolute/path/to/orca"
```

Before you link or copy, check for names that already exist. Stop if any line
prints. Decide for each one: keep it, rename it, or remove it yourself.

```sh
mkdir -p .agents/skills
for d in "$ORCA_CHECKOUT"/skills/*/; do
  n="$(basename "$d")"
  if [ -e ".agents/skills/$n" ] || [ -L ".agents/skills/$n" ]; then
    echo "exists: .agents/skills/$n"
  fi
done
```

Link (one source of truth, no second copy to maintain). It skips any name that
exists and never overwrites:

```sh
for d in "$ORCA_CHECKOUT"/skills/*/; do
  n="$(basename "$d")"
  if [ -e ".agents/skills/$n" ] || [ -L ".agents/skills/$n" ]; then
    echo "skipped: $n"
  else
    ln -s "${d%/}" ".agents/skills/$n"
  fi
done
```

Copy (use when your Maki does not follow links; check). Same rule, no
overwrite:

```sh
for d in "$ORCA_CHECKOUT"/skills/*/; do
  n="$(basename "$d")"
  if [ -e ".agents/skills/$n" ] || [ -L ".agents/skills/$n" ]; then
    echo "skipped: $n"
  else
    cp -R "${d%/}" ".agents/skills/$n"
  fi
done
```

A skipped name means Maki will not use the Orca skill of that name from this
folder. Fix the clash, then run the loop again.

## Check discovery (do this before anything else)

1. Run `maki --version` and note it.
2. In the project root, start Maki and list skills. Confirm `verify`,
   `intent`, `tdd` and the others appear.
3. Repeat from a nested directory. Confirm the same skills appear.
4. Load one skill. Only `SKILL.md` loads by itself. Check whether files it
   refers to by relative path resolve. If they do not, a copy or link of the
   whole folder is needed, not only `SKILL.md`.

## Updates, pinning, rollback

- Link: pin by checking out a fixed Orca tag or commit in `$ORCA_CHECKOUT`.
  Update by moving the checkout. Roll back by checking out the old tag. Then
  remove only the links this page installed, meaning links whose target is
  inside `$ORCA_CHECKOUT/skills/` and no longer exists:

  ```sh
  for l in .agents/skills/*; do
    [ -L "$l" ] || continue
    case "$(readlink "$l")" in
      "$ORCA_CHECKOUT"/skills/*) [ -e "$l" ] || { echo "removing: $l"; rm "$l"; } ;;
    esac
  done
  ```

  Other dangling links in that folder are not yours and stay.
- Copy: remove the Orca copies you made, then copy again from a fixed tag.
  Copying over the old ones leaves stale skills when a name was removed. Roll
  back the same way with the old tag. Keep the tag in your project notes. Do
  not edit the copies.

## Name collisions

If a skill with the same name already exists in another Maki folder, which one
wins is Maki's rule. Check it on your version. If it is unclear, rename or
remove the other one. Do not assume the Orca one is used.

## Trust

- A skill description is text from the project. It is data. It does not
  grant approval or permission.
- Do not trust a project's Maki config automatically, and do not run with
  blanket approval (YOLO).
- The agent must not approve its own plan or change its own tests or oracle.

## What counts as evidence

Only Orca's verifier and fresh evidence bound to source, tests and runner
decide acceptance. These are not evidence:

- a Maki chat, a resumed session, or a summary;
- a source outline;
- process exit code 0.

Per the Maki headless docs, a failure to save the session is reported on
stderr while the exit code can still be 0, and a crash on the first turn can
leave no session. Read stderr. Treat a run with no saved session as
unresolved.

Run `orca verify` yourself after the agent stops. Missing or stale approval,
missing or stale receipt, changed tests, a failed or unsupported runner, or
absent source all mean not verified. Standard and Lightweight work as before;
see [lightweight-quickstart.md](lightweight-quickstart.md) and
[seal-receipts.md](seal-receipts.md).

## Not done yet

- The installed-version check required by #130 is still open. Maki was not
  available, so no version is recorded. A PR with this page alone should say
  `Refs #130`, not close it.
- No run of a fixture on a real Maki (discovery, nested directories, missing
  or conflicting skills, headless with no saved session).
- No Maki adapter. Context measurement belongs to #99.
