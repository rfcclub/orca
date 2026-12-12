# Task graphs (issue #17)

Status: slice 1 implemented (graph plan, validation, one-at-a-time scheduling, optional-task skip).
Slices 2 and 3 are designed here and not yet built.

## Why

Orca's TDD lives inside each task: RED, apply, GREEN, then the SEAL code gate. The plan
itself is not a TDD artifact; it is the list of those units of work and the order they
must respect. A flat list forces one order even when two tasks touch different files and
could be built at the same time by two agents.

Two agents can only work at once without trampling each other when their tasks touch
disjoint files. So the plan has to say, per task, which files it owns, and which tasks
must finish first. Orca already records the files (`files`, at most two production
files, plus `test`) and already refuses a model write outside them. This change adds
the ordering.

The shape we want to support:

```
interface task ─┬─> task A (files a.ts)  ─┐
                └─> task B (files b.ts)  ─┴─> integration task (runs the full suite)
```

The interface task fixes the contract both branches code against, so A can call B
without waiting for B. The integration task is a join: it runs only after both branches
pass their own gates.

rfcclub/forge is the first consumer. It calls Orca as a command-line tool from a Kotlin
repository (`orca gate-plan`, `orca gate-code`) and verifies with Maven, so anything a
graph adds must work through the CLI, write machine-readable state, and not assume a
JavaScript test runner for the join.

## Slice 1 (this change)

### Plan format

A graph plan opts in at the top level. Legacy plans (no `execution` field, or
`"sequential"`) keep their exact behaviour and plan-contract hash.

```json
{
  "schema_version": "1.0",
  "execution": "dag",
  "tasks": [
    { "id": "IFACE", "files": ["src/port.ts"], "test": "tests/port.test.ts", "...": "..." },
    { "id": "A", "files": ["src/a.ts"], "test": "tests/a.test.ts", "depends_on": ["IFACE"] },
    { "id": "DOCS", "optional": true, "files": ["src/docs.ts"], "test": "tests/docs.test.ts", "depends_on": ["IFACE"] },
    { "id": "JOIN", "files": ["src/wire.ts"], "test": "tests/wire.test.ts",
      "depends_on": ["A", { "task": "DOCS", "accept_skipped": true }] }
  ]
}
```

- `depends_on`: predecessor task IDs. A bare string is a strict edge: the predecessor's
  code gate must have passed. `{ "task": "X", "accept_skipped": true }` is also
  satisfied when X was skipped.
- `optional`: tasks are required unless this is `true`. Only an optional task can be
  skipped, and only an optional predecessor may carry `accept_skipped`.

### Validation (before plan approval and on every loop start)

`gate-plan` refuses a plan.json that fails these, so no reviewer time is spent on it,
and `orca loop` re-checks them:

- task IDs are unique and non-empty;
- `depends_on` and `optional` appear only when `execution` is `"dag"`;
- every edge names an existing task, with no duplicates and no self-edge;
- `accept_skipped` only on an edge to an optional task;
- the graph has no cycle (the error names one);
- **file scope:** two tasks that share a production file or a test file must be ordered,
  directly or through other tasks. Otherwise they could run at the same time and
  overwrite each other. The error names both tasks and the shared file.

The last rule is what makes a graph plan safe to run in parallel in slice 2. It is
enforced now so that a plan approved today does not need re-approval when parallel
execution arrives.

`execution`, every task's `depends_on` and `optional` go into the approved plan contract
hash. Changing an edge or turning a required task optional after approval stops the
loop with "Approved plan changed".

### Scheduling

`orca loop` on a graph plan picks one ready task at a time, using plan order to break
ties. A task is ready when every incoming edge is satisfied. A task already started
(RED recorded, an attempt made) resumes first, so an interrupted run continues where it
stopped. Each task still goes through RED → apply → GREEN → SEAL gate unchanged, and a
successor unlocks only after the predecessor's gate result is saved.

When nothing can run and tasks remain, the loop stops and names the blocking edges,
for example `JOIN waits on DOCS (skipped; the edge does not accept a skip)`.

### Skipping an optional task

```
orca task skip <change> <task> --reason "why"
```

Allowed only for a pending, optional task in a graph plan whose loop has not started it,
with the approval binding unchanged. It takes the project lock, sets the task to
`skipped` with the reason, time and plan identity, and appends a `skipped` event to
`loop-events.jsonl`. A skipped task produces no test receipt and no verification
evidence. `plan-json finish` and the loop accept `skipped` as a final state, but
`orca verify` still needs evidence for every required scenario, so skipping a task whose
test was the only evidence for a requirement fails final verification.

## Slice 2: run ready tasks in parallel

Built:

- `orca loop <change> --parallel N` (graph plans only) takes up to N ready tasks that have
  not reached GREEN yet, within the task budget, and runs them as one batch. RED for each
  is recorded first, one at a time, in the main worktree.
- Only the model attempts run at the same time. Each task gets its own worktree under the
  git directory (`.git/orca-worktrees/<task>`) on branch `<work-branch>--<task>`, created
  from a snapshot of the main worktree as the loop sees it, so earlier tasks' uncommitted
  output is there. The worker writes only there and validates RED against the main
  worktree. A retry reuses the task's worktree, so it keeps the previous attempt's writes.
- At GREEN, the task's declared production files are copied back into the main worktree
  and the worktree and branch are removed. File scope (slice 1) means parallel tasks never
  share a file, so the copy cannot overwrite another task's work. GREEN receipts, gates
  and every plan.json write then run one task at a time in the main worktree, exactly as
  without `--parallel`, so a task whose test only passed because of its own worktree
  still fails there.
- The loop waits for the whole batch before stopping on a failed attempt; tasks that
  reached GREEN keep that stage and finish first on resume.

### Join tasks

A task marked `"kind": "join"` (`orca plan-json add T9 --join --depends-on T1,T2 ...`) brings
parallel work back together. Before its gate, `orca loop` runs the project's full suite with the
command in `loop.config.json`:

```json
"suite": { "command": "./mvnw", "args": ["test"], "env": ["JAVA_HOME", "MAVEN_OPTS"] }
```

- The suite runs from the project root inside the loop's wall-clock budget. Only `PATH`, `LANG`
  and the variables named in `env` reach it, so a JVM project lists `JAVA_HOME` and friends.
- A failing suite stops the loop with `Full suite failed at join T9: ...`. The join stays at its
  gate, so `orca loop --resume` runs the suite again after the fix.
- Every run leaves a receipt in `.harness/loop-commands/`.
- A join must depend on something and cannot be optional; skipping it would skip the suite.
  A plan with a join and no `suite` in the config is refused before the loop starts.
- RED/GREEN evidence itself still runs only vitest or bun; a Java project needs #21 before
  `orca loop` can drive it.

## Slice 3: verdict routing and reviewer fan-out

### Reviewers

`loop.config.json` can list up to eight extra reviewers. Each one sees the diff the code gate reviews:

```json
"reviewers": [
  { "name": "security", "command": "node", "args": ["review.mjs", "{diffFile}", "{task}"], "env": ["OPENAI_API_KEY"] }
]
```

- At every gate, all reviewers run at once on the same diff (`{diffFile}`; `{task}` is the task id, or
  `change` for the change-level gate). Each prints one JSON object, `{"verdict": "PASS", "summary": "..."}`.
- The combined verdict is the most severe one: PASS < PASS_WITH_WARNINGS < REVISE < REQUEST_REVIEWERS < BLOCK.
  A reviewer that exits non-zero, times out, or prints anything else counts as BLOCK.
- Reviewers run before the code gate and, at the last task, before Apply closes. When one objects, the
  loop stops naming it (`Code gate REVISE: reviewer security (missing null check)`), and neither the code
  gate nor Apply's close runs, so no passing record is left behind.
- Their PASS holds only for the exact diff and HEAD the code gate then binds. If either changes while
  reviewers run or while the gate runs, the loop stops with BLOCK and a rerun reviews the new code. The gate
  worker gets the digest and HEAD the reviewers passed and never publishes a PASS bound to anything else: it
  writes a loop-owned BLOCK as the newest verdict and takes the passing gate-code verdict out of
  `phase.json`, so no later check (the loop's verify step, `finish`) can use the stale PASS.
- When none objects, the code gate runs as before; a reviewer's warning turns a plain PASS into PASS_WITH_WARNINGS.
- Every reviewer run leaves a receipt in `.harness/loop-commands/`.

### Routes

A failing outcome always stops the loop. `routes` chooses what the stop hands back:

```json
"routes": { "REVISE": "hammerhead", "REQUEST_REVIEWERS": "review", "BLOCK": "human",
            "attempts_exhausted": "hammerhead", "suite_failed": "hammerhead" }
```

- `human`: the reason and the resume command (the default for gate verdicts and a failing suite).
- `review`: the reason, then the next step for reviewers on the pull request.
- `hammerhead`: a `hammerhead-debug open` command for the task; a failing suite is its own repro
  (the default for an exhausted attempt budget, as before).

There is no `continue` route, and passing verdicts cannot be routed, so the table can only change what the
operator is told to do next, never whether a change ships (see #40, where REVISE stopped shipping).

Not built: a `retry` route that sends a REVISE back to the model. A review fix made after GREEN has no RED
test behind it. The TDD-shaped answer is to turn a REVISE finding into a new task with its own failing test,
which needs the plan to grow during a run; that is a later slice.
