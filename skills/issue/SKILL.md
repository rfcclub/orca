---
name: issue
description: Use when an intent should become a GitHub issue, or when preparing a repo to receive orca issues — create one idempotent never-approved issue from a change, or set up labels, workflow and reviewers
---

# Issue

## Overview

A GitHub issue typed `bug` or `enhancement` is the draft intent; a human approves it, then orca freezes it. Agents author issues, they never approve them. Two commands cover the agent side.

## When to Use

- You decided a change deserves tracking as an issue (you choose which; orca does not bulk-import).
- A repo has no `orca-issue.yml` workflow, `orca:*` labels or `openspec/actors.yaml` yet.

## Create one issue from a change

```
orca issue create --from-change <name> --shape <bug|enhancement> [--title "<t>"] [--dry-run] [--public-cleaning=on|off] [--repo owner/name]
```

- Reads `openspec/changes/<name>/intent.md`; the body is that text as written, after public cleaning. Nothing is filled in.
- Public cleaning is on by default (CLI `--public-cleaning=on|off`, config `issue.public_cleaning`). Before any GitHub call it replaces chat attributions and quotes with a neutral sentence that keeps the date and public links, removes message and chat ids, and turns home paths, private directories, private addresses and internal host names into placeholders. If anything private is still detected afterwards, creation fails with the line numbers and nothing is published. Turning it off is explicit and the dry run says so.
- Always run `--dry-run` first: it prints the title, labels, which required sections are missing, the cleaning diff and the cleaned body, with no GitHub call.
- A missing section is reported, not fixed: add it to intent.md yourself, from facts the author stated, or leave it. Never invent success criteria or non-goals.
- Idempotent: the URL is written to `openspec/changes/<name>/.issue`; a second call reports it and creates nothing.
- The issue carries only the shape label. Never add `orca:approved`; only a human reviewer approves.
- The intent text becomes public if the repo is public. Cleaning catches known patterns only; still check the repo's visibility and that the text has no secrets or private content.

## Carry an approved issue

```
orca issue claim <number>
orca issue status <number> <in-development|pr-open|needs-human|done> [--question "<q>"]
orca issue release <number>
```

- `claim` gives an approved issue one owner: it adds `owner:<your gh login>` and `status:in-development`. An issue without `orca:approved`, or whose `orca:approved` was not added by the approval workflow or a reviewer who may approve it, is refused. When two agents claim at once, the claim whose owner label was added first (since any earlier release) wins and the other agent's label is taken back; it is told the issue is taken. If GitHub's label events do not show the order yet, the agent removes its label and is told to retry. Claiming an issue you already own finishes a claim that stopped half way, after the same approval check, and reports the status the issue really has (if it is `status:needs-human`, wait for a reviewer). The winning claim removes any other owner label left behind.
- The issue has one `status:*` label at a time. Move it to `pr-open` when the PR is up and `done` when it merged.
- When a question would change the approved outcome or its risk, run `status <n> needs-human --question "..."` and stop. The question is posted on the issue and your owner label stays. Only a human reviewer moves it back to `in-development`. Do not ask the human anything else.
- `release` is for a human reviewer whose agent disappeared: it removes the owner and status labels so another agent can claim.
- The actor is always your `gh` login; there is no way to act as someone else.

## Prepare a repo

```
orca issue init --reviewer <login> [--reviewer <login>] [--agent <login>] [--force] [--repo owner/name]
```

- Ensures the `orca:*` labels, `orca:approved` and the `status:*` labels, writes `.github/workflows/orca-issue.yml` and `openspec/actors.yaml`. Run it from the repo root.
- At least one human `--reviewer` is required. Put your own login under `--agent`.
- Existing files are kept unless `--force`. Commit the files on a branch and open a PR; actors.yaml is read from the default branch, so changing reviewers needs a reviewed PR.

## Rules

- Create at most what the owner asked for: the owner reviews a few intents a week, not the whole backlog.
- Use English only in intents and issues.
- Report the URL you created, or the reason you did not.
