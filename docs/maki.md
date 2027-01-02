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

Link (one source of truth, no second copy to maintain):

```sh
mkdir -p .agents/skills
for d in <orca-checkout>/skills/*/; do
  ln -sfn "$d" ".agents/skills/$(basename "$d")"
done
```

Copy (use when your Maki does not follow links; check):

```sh
mkdir -p .agents/skills
cp -R <orca-checkout>/skills/. .agents/skills/
```

## Check discovery (do this before anything else)

1. Run `maki --version` and note it.
2. In the project root, start Maki and list skills. Confirm `verify`,
   `intent`, `tdd` and the others appear.
3. Repeat from a nested directory. Confirm the same skills appear.
4. Load one skill. Only `SKILL.md` loads by itself. Check whether files it
   refers to by relative path resolve. If they do not, a copy or link of the
   whole folder is needed, not only `SKILL.md`.

## Updates, pinning, rollback

- Link: pin by checking out a fixed Orca tag or commit in `<orca-checkout>`.
  Update by moving the checkout. Roll back by checking out the old tag.
- Copy: copy again from a fixed tag. Roll back by copying the old tag over it.
  Keep the tag in your project notes. Do not edit the copies.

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

- No run of a fixture on a real Maki (discovery, nested directories, missing
  or conflicting skills, headless with no saved session).
- No Maki adapter. Context measurement belongs to #99.
