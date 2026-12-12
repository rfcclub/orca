# Executable test evidence

Orca invokes the project's test runner directly. A local Git repository with a
HEAD commit is a prerequisite. GitHub and network access are not required by
Orca itself. Five runners are supported, chosen by `tdd.framework` in
`openspec/config.yaml` (or `orca/config.yaml`): `vitest` (the default, which
needs a local Vitest installation), `bun`, `junit-maven`, `go-test` and
`cargo-test`. Any other value is refused before a runner starts.

## Bun

```yaml
tdd:
  framework: bun
```

Orca runs the `bun` binary from `PATH` (or `ORCA_BUN`, an absolute path)
directly, never through a shell. It binds the binary's path, sha256 and
`bun --version`. Each selected file is passed as a `./`-prefixed path, because
`bun test` treats a bare argument as a substring filter. The run uses
`--reporter=junit` and an Orca preload.

Bun's JUnit labels every failure `AssertionError` and carries no message, so a
crash looks like a failed expectation there. The preload wraps the matchers of
`expect(x)` and `expect(x).not` (which also covers `.resolves`) so that a failing
expectation's message starts with a per-run nonce. Bun prints each failed test
as a `(fail) <describe > … > name>` line after its error. A failure counts as
assertion RED only when that block carries the nonce. A thrown `TypeError`, a
rejected promise, a timeout or a file that fails to load stays inconclusive.
A test that passes with zero `expect` calls is not GREEN. Exact `assertion`
names use Bun's form, `outer > inner > [id] name`.

The receipt's `report` is the JUnit text, Bun's stderr and the nonce, hashed
like Vitest's report, and `runner.framework` is `bun`. `validateExecutionReceipt`
derives the evidence again from that report. A test can read the nonce from the
preload and forge it, just as a Vitest test can throw its own `AssertionError`;
the guarantee is parity with Vitest, not more.

Not supported on Bun yet: property receipts and `--base` replay. Both are
refused with a reason and never fall back to Vitest.

## JUnit 5 through Maven

```yaml
tdd:
  framework: junit-maven
```

Orca runs `mvn` from `PATH` (or `ORCA_MVN`, an absolute path) directly, never
through a shell, from a project with `pom.xml` at its root. It binds the
launcher's real path and sha256 and the whole `mvn --version` text, which names
the Maven build, the JDK and the OS. Plugin and JUnit versions come from
`pom.xml`, which is part of the source binding. Tested with Maven 3.9, JDK 17
and 21, JUnit Jupiter 5.11 and Surefire 3.5. Windows is refused for now,
because `mvn.cmd` needs a shell. Multi-module builds are not supported in this
slice: the reports must land in the root's `target/surefire-reports`, and when
they do not, the result is inconclusive.

A mapped `test` must be a `.java` file under `src/test/java/`; its path names
the class (`src/test/java/demo/CalcTest.java` is `demo.CalcTest`). Orca runs
`mvn --batch-mode test -Dtest=<class>,<class>$*` with a per-run
`surefire.reportNameSuffix`, reruns turned off and full stack traces. Every
testcase it reads must carry that suffix, so a report from another run is
never used. Orca deletes its own report files afterwards. `target/` must be
ignored by Git: a build that writes into tracked or untracked source changes
the source binding, and that run is inconclusive.

An exact `assertion` is the method name, with nested classes in front
(`Inner > deep`). Without one, the method name must contain the scenario id
with every character that a Java name cannot hold turned into `_`
(`CALC-001` is `CALC_001`, as in `void CALC_001_adds()`). Exactly one executed
testcase must match.

RED comes only from a Surefire `<failure>`, which is how JUnit reports an
`AssertionError`. A thrown exception (`<error>`), a compile failure, a skipped
or disabled test, a parameterized case without an exact name, or a flaky rerun
is inconclusive. JUnit counts no assertions, so Orca reads the selected
method's body instead: a passing test is GREEN only when that body calls an
`assert…`, `fail`, `verify` or `then` helper. An assertion made only inside
another method is not seen, and that test stays inconclusive. `--base` replay
runs Maven in the base checkout with the head's test file and needs no
`node_modules`; a replay harness may include files under `src/test/`.
Property receipts are refused.

## Go

```yaml
tdd:
  framework: go-test
```

Orca runs `go` from `PATH` (or `ORCA_GO`, an absolute path) directly, never
through a shell, from a project with `go.mod` at its root. It binds the
binary's real path and sha256, `go version` and `GOROOT`. It sets
`GOTOOLCHAIN=local`, so a `toolchain` line in `go.mod` cannot switch to a Go
other than the one bound, and it drops `GOFLAGS` from the host. Tested with
Go 1.24. Only a single module at the project root is supported.

A mapped `test` must be a `_test.go` file; its directory is the package. Orca
reads the file first and finds the top-level `func TestX(t *testing.T)` the
scenario names: an exact `assertion` (`TestAdd`, or a subtest in Go's form,
`TestAdd/case_one`), or the one test whose name carries the scenario id with
every character a Go name cannot hold turned into `_` (`CALC-001` is
`TestCALC_001_adds`). The function must be declared in that file. Orca then
runs `go test -json -count=1 -run=^(<names>)$ <packages>`, so other tests in
the package do not run, and reads the `go test -json` events, which are kept
in the receipt. When no function matches, `go test` is not started.

Go has no assertion type, so a failure reported by the test itself (`t.Error`,
`t.Fatal`, `t.Fail` and the like, shown as a `file_test.go:N:` line) is the
assertion failure that makes RED. A panic, a timeout, a build failure, a
skipped test or a package that never finishes is inconclusive. A passing test
is GREEN only when its function body calls `t.Error…`, `t.Fatal…`, `t.Fail…`
or a testify `assert.`/`require.` helper; a check made only in a helper
function is not seen. That scan is a precondition, not proof that a check ran,
so each passing Go assertion in the receipt carries `evidence: method-pass`:
the test function returned without a failure, and nothing more. The receipt
keeps a summary of the `-json` events (each test's package, name, status and
`file_test.go:N:` lines of at most 2,000 characters, and each package's result),
not the event stream itself; the command output is kept as a bounded tail, as
for the other runners. `--base` replay runs in the base checkout and needs no
`node_modules`; a replay harness may include other `_test.go` files and
`testdata/`. Property receipts are refused.

## Rust through Cargo

```yaml
tdd:
  framework: cargo-test
```

Orca runs `cargo` from `PATH` (or `ORCA_CARGO`, an absolute path) directly,
never through a shell, from a single package with `Cargo.toml` and a committed
`Cargo.lock` at its root. It runs with `--locked`, so the lockfile is never
rewritten, and `target/` must be ignored by Git. The receipt binds the
launcher's path and sha256 and the `cargo -vV` and `rustc -vV` texts, both asked
from the project root. Under rustup the launcher is a proxy, so the toolchain it
picks for the project, `rust-toolchain.toml` included, is bound through those
version texts. Tested with Cargo and rustc 1.97 on the stable channel. Stable
libtest has no machine-readable output, so Orca reads its plain `--format
pretty` output. Workspaces with member packages are not supported in this slice.

Only integration tests are supported for now: a mapped `test` must be a file
directly under `tests/`, and its file name names the test binary
(`tests/calc.rs` is `--test calc`). Unit tests inside `src/` and doc tests are
refused. Orca reads the file before anything runs and finds `#[test]` functions
by their path inside the binary (`inner::deep` for a test in `mod inner`). An
exact `assertion` is that path. Without one, the path must contain the scenario
id with each character a Rust name cannot hold turned into `_`, compared without
case (`CALC-001` matches `fn calc_001_adds()`). Exactly one function must match.
Orca then runs `cargo test --locked --no-fail-fast --test <binary> -- --exact
<paths> --test-threads=1 --format pretty`, with cargo's output and the test
binary's output written to one stream, so each result belongs to the binary
cargo names above it.

RED comes only from the panic text of a standard assert macro:
`assertion failed: …` from `assert!` without a message, or `assertion \`left ==
right\` failed` (or `!=`) from `assert_eq!` and `assert_ne!`. Any other panic,
including `unwrap`, `panic!` and an `assert!` with a custom message (whose text
cannot be told apart from `panic!`), a failing `Result` return, a compile
failure, an ignored test and a `#[should_panic]` test are inconclusive. A passing
test is GREEN only when its body calls `assert!`, `assert_eq!` or `assert_ne!`
(or a `debug_` form); that scan is a precondition, so each passing Rust
assertion carries `evidence: method-pass`. The receipt keeps a summary (each
test's binary, path, status and a panic line of at most 2,000 characters, and
each binary's totals), not the captured output; the command output is kept as a
bounded tail. `--base` replay runs in the base checkout and needs no
`node_modules`. Property receipts are refused. Test code is trusted: a test that
writes past libtest's capture can print lines that look like results.

## Assertion mapping

The current spec defines the required SHALL/MUST scenario IDs. The conventional
test path is `tests/<change>/<capability>/<scenario-id>.test.ts`. An explicit
mapping overrides that path:

```yaml
scenarios:
  - scenario: value-correct
    test: tests/value.test.ts
    assertion: value suite computes a value
```

Without `assertion`, exactly one executed test name must contain
`[value-correct]`. Skipped, absent, duplicated, reused or empty assertions do not
establish GREEN. Unknown YAML IDs do not contribute coverage. YAML `status` is
ignored by executable verify.

## RED and GREEN

`orca record-red <change>` writes `.orca-red.json` only as a RED record. A
failed Vitest assertion establishes RED; import, compile, startup and arbitrary
runtime exceptions remain inconclusive.

`plan-json start` (also available as `plan-json red`) executes `task.test` and
records RED before entering `in_progress`. `plan-json complete` requires that
record, unchanged test bytes, the same runner identity and an actual GREEN run.
An optional exact `--assertion` can be set when adding the task. `--test-cmd`
is rejected. Existing debug-session gates remain in effect.

`orca verify <change>` writes `.orca-verify.json` with the raw JSON reporter,
exit code, selected assertions, test hashes, local runner identity, Git HEAD,
dirty diff and current file tree hashes. Spec, mapping and intent bytes are
bound separately. Execution that changes those inputs is rejected.

## Bug regression replay

```sh
orca verify value-fix --base <commit> --harness tests/setup.ts,vitest.config.ts
```

Orca pins the base commit, runs the exact current source (including dirty
changes), and creates a detached temporary base worktree. It overlays identical
test and declared test-only harness bytes. The test must fail by assertion at
base and pass against the current source. Caller files and worktrees are
preserved; cleanup targets only Orca's temporary checkout. Symlink overlays
that could write outside the checkout are rejected.

The base uses the current local dependency installation. Its location and
lockfile hashes are recorded as setup evidence; this is not a historical
dependency reconstruction. Production modules cannot be declared as harness
overlays. A base import/setup failure is inconclusive and never RED.

## Receipt consumption and compatibility

Archive and implementation outcome checks derive the contract from current
files, validate receipt/source/test/runner freshness, and execute the mapped
assertions again. A replay receipt also requires replay again. Implementation
outcomes retain the independent authenticated human-review requirement.

`orca verify --coverage-only` preserves labeled historical YAML bookkeeping.
It writes `execution_verified: false` and cannot satisfy implementation or
ordinary archive. Historical receipts without executable evidence require a
new executable verify; deliberate force archive still requires its recorded
reason. Historical completed plan tasks do not acquire RED evidence
retroactively. Missing `phase.json` retains its compatibility warning; it
cannot bypass executable test checks.

These receipts establish finite test execution against bound inputs, assuming
the local test runner and runtime are trusted. They do not authenticate a
compromised runtime or establish that a test's asserted requirement is correct.
Property execution metadata and mutation policy are separate approved work.

## Repository migration and pending drafts

Legacy traceability can select an existing test using its exact Vitest `fullName` in `assertion`. The verifier still executes the file and requires exactly one unique executed assertion per required ID; YAML passing status is not proof.

Bulk `orca verify` reports explicit unapproved intent-only DRAFT folders as SKIP (pending, not verified), without writing a GREEN receipt. A named change without a spec, an approved missing spec, or a change with design/plan artifacts still fails closed. Draft inventory does not constitute acceptance.

Acceptance receipts pin the actual runner path, bytes and Node version. Moving a receipt to another machine or Node version requires fresh execution there. `plan-json complete --test-cmd` is no longer supported: task contracts select the actual runner and assertions.

Declared produced paths must exist as regular in-project files at completion. A task deleting a declared produced path fails closed; deletion is not certified by recording a null hash.
