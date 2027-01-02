# Executable test evidence

Orca invokes the project's test runner directly. A local Git repository with a
HEAD commit is a prerequisite. GitHub and network access are not required by
Orca itself. Nine runners are supported, chosen by `tdd.framework` in
`openspec/config.yaml` (or `orca/config.yaml`): `vitest` (the default, which
needs a local Vitest installation), `bun`, `python-unittest`, `junit-maven`,
`go-test`, `cargo-test`, `dotnet-test`, `cmake-gtest` and `godot-gut`. Any other value is
refused before a runner starts.

[support-matrix.md](support-matrix.md) lists the runner combinations that the
fixture corpus in `tests/corpus` proved RED, GREEN and base replay for. It is
written by `pnpm corpus` (`scripts/verify-corpus.mjs`) and checked in CI by
`pnpm corpus:check`; do not edit it by hand.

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

Tested with Bun 1.3.14 and 1.4.5; CI runs 1.4.5. Bun's JUnit labels every
failure `AssertionError`, so a crash looks like a failed expectation there. Bun
1.4 also writes the failure text inside `<failure>`; Orca accepts that escaped
text but never reads it. The preload wraps the matchers of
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

Not supported on Bun yet: property receipts. They are refused with a reason
and never fall back to Vitest. `--base` replay runs Bun at both revisions, as
the `bun` row of [support-matrix.md](support-matrix.md) shows.

## Python unittest

```yaml
tdd:
  framework: python-unittest
```

Orca runs `python3` from `PATH`, or the absolute path in `ORCA_PYTHON`, without
a shell and with Python isolated mode (`-I -B`). It starts that path as found,
without resolving symlinks, so a virtual environment keeps its own packages.
The receipt binds the launch path, the bytes of the interpreter it resolves to,
and the version together with `sys.prefix`, so a receipt made in one venv is
refused in another venv on the same base interpreter. The run points
`pycache_prefix` at an empty directory, so Python never loads the project's own
bytecode caches and the source that was hashed is the source that runs. Python 3.8
or newer is required, because `pycache_prefix` arrived in 3.8; an older interpreter
is refused before tests run, and a run whose interpreter does not report that
prefix is inconclusive. Test modules can import from the selected
test directories and the project root. Selection uses an exact
`ClassName.test_method` in `assertion`, or an `[id]` marker in a test method's
docstring. The selected file may contain other tests, and the file's tests run
in the same process.

Orca counts supported standard `unittest.TestCase` assertion helpers inside the
test method. A genuine helper failure, including one in a subtest, can establish
RED; setup/teardown failures, runtime errors, skipped or ambiguous tests,
overridden helpers, and a method without observed assertions are inconclusive.
Successful subtests count when the selected method observes assertions; a
skipped or unexpected-error subtest is inconclusive. A swallowed helper failure
cannot establish GREEN. Context-manager forms of `assertRaises`,
`assertRaisesRegex`, `assertWarns`, and `assertWarnsRegex` are inconclusive,
including when the context is constructed without being entered. The callable
forms can be recognized. Bare `assert`, property receipts, and `--base` replay
are unsupported in this slice; replay and property requests are explicitly
refused and never switch runners.

The interpreter executable is pinned; installed libraries, Python's standard
library, and data accessed outside the source binding are not independently
hashed by this adapter. A receipt is not proof that external or ignored
fixtures are unchanged. Keep required fixtures within independently verified
inputs before treating a result as acceptance evidence.

Python test code is trusted. It runs in the same process as the reporting
instrumentation and can alter that instrumentation or its report. The receipt
records the result Orca observed; it does not prove that the test or report is
honest. The embedded runner script is not separately hashed in the receipt.
Acceptance reruns the currently installed runner, but cannot establish which
script produced an earlier receipt. At timeout Orca sends SIGKILL to the direct
Python child, even if it ignores SIGTERM. This does not promise to terminate
subprocess descendants or bound when they close inherited pipes.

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
because `mvn.cmd` needs a shell. `ORCA_MVN` is the way to choose a trusted
launcher; a `mvnw` inside the checkout is never run on its own.

A mapped `test` is a `.java` or `.kt` file under `src/test/java/` or
`src/test/kotlin/`, at the root or inside a module (`app/src/test/java/...`).
A module counts only when the root `pom.xml`, directly or through a parent
module, lists it as a literal `<module>`; profile or property based
declarations, `..` and symlinks out of the repository are refused. A Java path
names the class (`src/test/java/demo/CalcTest.java` is `demo.CalcTest`). A
Kotlin class comes from the file's own `package` and `class` declaration, and
Orca refuses a file where that is not one clear top-level class. Kotlin `fun`
tests with a block or expression body and backtick names are read. For a module
Orca runs `-pl <module> -am` with `failIfNoSpecifiedTests=false`, reads only
that module's fresh report and fails when the selected test did not run. One
run selects tests of one module. Orca runs
`mvn --batch-mode test -Dtest=<class>,<class>$*` with a per-run
`surefire.reportNameSuffix`, reruns turned off and full stack traces. Every
testcase it reads must carry that suffix, on its classname (Surefire up to
3.5.2) or, when the classname carries no suffix, on its suite's name (later
Surefire versions), so a report from another run is never used; a classname
with another run's suffix is refused. Orca deletes its own report files
afterwards. `target/` must be ignored by Git: a build that writes into tracked
or untracked source changes the source binding, and that run is inconclusive.

The Seal mutation probe runs a module test with the same module selection. A
mutation counts as killed only when this run's report from the owning module,
read with the same strict reader and totals check as verification, shows an
assertion failure in the selected class. A run whose report is missing
although Maven passed, cannot be read, has totals that disagree with its
cases, reran a test, holds a failed test although Maven passed, or shows no
case of the selected class that ran (skipped ones do not count) is neither a kill
nor a survivor; `gate-code` lists it as an advisory note on the task.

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
another method is not seen, and that test stays inconclusive. This scan is a
precondition, not proof that an assertion ran: a helper call in a branch that
never executes still passes it. So each passing Maven assertion in the receipt
carries `evidence: method-pass`, which means JUnit saw the method return without
a failure, and nothing more.

Method-pass GREEN is weaker than a witnessed check, so it does not pass the
gate unless the project opts in:

```yaml
tdd:
  framework: junit-maven
  accept_method_pass: true
```

Without that line a run whose passes rest on method-pass evidence is
inconclusive, and a receipt made under the opt-in stops validating once the line
is removed. The line must appear once, with a plain `true`: a repeated key, a
quoted value or a trailing comment keeps the strict gate on, and the config
loader refuses a repeated key. Runners that see each check run (vitest, bun, python-unittest) are
not affected.

The receipt keeps a summary of the Surefire reports, not the reports: each
testcase's class, name, status, a failure line that names only the kind and the
exception type (`AssertionError: org.opentest4j.AssertionFailedError`, never the
message), and the suite totals. Surefire XML can hold system properties,
environment values and captured test output, and a failure message or Maven's
console can quote any value a test touched, so none of these is saved: the
receipt's command `stdout` and `stderr` are empty. When a run fails,
`orca verify --runner-output` prints the end of Maven's console without saving
it; by default it is not printed either, since CI keeps console logs. `--base` replay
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
Go 1.24 and 1.27; Go 1.25 and later label output lines (`OutputType`), which
Orca accepts and ignores. Only a single module at the project root is supported.

A mapped `test` must be a `_test.go` file; its directory is the package. Orca
reads the file first and finds the top-level `func TestX(t *testing.T)` the
scenario names: an exact `assertion` (`TestAdd`), or the one test whose name
carries the scenario id with every character a Go name cannot hold turned into
`_` (`CALC-001` is `TestCALC_001_adds`). The function must be declared in that
file. Selecting a subtest (`TestAdd/case_one`) is inconclusive for now: `-run`
would also start its siblings, and its checks cannot be told apart from theirs.
Orca then runs `go test -json -count=1 -run=^(<names>)$ <packages>`, so other
tests in the package do not run. The pattern reaches every listed package, so a
name selected in one package that is also a test in another selected package
is inconclusive. When no function matches, `go test` is not started.

Go has no assertion type, so a failure reported by the test itself is the
assertion failure that makes RED. `t.Log` prints the same `file_test.go:N:`
prefix as `t.Error`, so only a line whose location is a `t.Error…`, `t.Fatal…`
or testify call inside the selected function counts; a failure with no such line
(a bare `t.Fail()` after a log, for one) is inconclusive. A panic, a timeout, a build failure, a
skipped test or a package that never finishes is inconclusive. A passing test
is GREEN only when its function body calls `t.Error…`, `t.Fatal…`, `t.Fail…`
or a testify `assert.`/`require.` helper; a check made only in a helper
function is not seen. That scan is a precondition, not proof that a check ran,
so each passing Go assertion in the receipt carries `evidence: method-pass`:
the test function returned without a failure, and nothing more. Such a pass
is GREEN only under `tdd.accept_method_pass: true`, as for Maven. The receipt
keeps a summary of the `-json` events (each test's package, name, status, the
`file_test.go:N` location of each reported check without its message, and each
package's result), not the event stream itself. The command's `stdout` and
`stderr` are saved empty, because the events carry everything the tests print;
`orca verify --runner-output` shows the end of them when a run fails. `--base` replay runs in the base checkout and needs no
`node_modules`; a replay harness may include other `_test.go` files and
`testdata/`. Property receipts are refused.

## Rust through Cargo

```yaml
tdd:
  framework: cargo-test
```

Orca runs cargo directly, never through a shell, on a single package with
`Cargo.toml` and a committed `Cargo.lock` at its root. It runs with `--locked`,
so the lockfile is never rewritten, and `target/` must be ignored by Git. Orca
asks the `rustc` beside cargo on `PATH` for its sysroot from the project root, so
a rustup proxy resolves `rust-toolchain.toml`, and then runs that toolchain's own
`<sysroot>/bin/cargo` (or `ORCA_CARGO`, an absolute path) with `RUSTC` set to
`<sysroot>/bin/rustc` and `RUSTC_WRAPPER` and `RUSTC_WORKSPACE_WRAPPER` set
empty, so the compiler that builds the tests is the one bound.

A cargo config can change what runs and what it prints: a target `runner`
starts the test binary through another program, and a `linker` or `rustflags`
can link a different binary. Orca reads no config at all rather than trying to
parse one. Cargo finds config files from the directory it starts in upward and
in `CARGO_HOME`, so Orca starts it in a fresh empty directory with
`--manifest-path <root>/Cargo.toml` and a fresh `CARGO_HOME` whose `registry` and
`git` link to the real cache; the project's `.cargo/config.toml`, any above it
and the user's are never read, and a config file above the fresh directory
refuses the run. Every `CARGO_*` and `RUSTC_*` variable, `RUSTFLAGS` and
`RUSTDOCFLAGS` are dropped from the environment. A project that needs a config
setting to build (a registry mirror, private registry credentials, a linker)
cannot use this runner yet. Test binaries still start in the package root.

Before any test runs, `cargo metadata --no-deps` must show one package that is
the whole workspace and lives at the root, and each selected binary must be a
test target built from `tests/<name>.rs` itself; a workspace with members or a
`[[test]]` entry that builds the binary from another file is refused. A
`harness = false` entry on the selected file itself means that file supplies its
own `main`, which is test code and trusted like any other. The receipt binds
cargo's path and sha256, the `cargo -vV` and `rustc -vV` texts, and that
compiler's path and sha256. Tested with Cargo and rustc 1.97 on the stable
channel. Stable libtest has no machine-readable output, so Orca reads its plain
`--format pretty` output.

Only integration tests are supported for now: a mapped `test` must be a file
directly under `tests/`, and its file name names the test binary
(`tests/calc.rs` is `--test calc`). Unit tests inside `src/` and doc tests are
refused. Orca reads the file before anything runs and finds `#[test]` functions
by their path inside the binary (`inner::deep` for a test in `mod inner`). An
exact `assertion` is that path. Without one, the path must contain the scenario
id with each character a Rust name cannot hold turned into `_`, compared without
case (`CALC-001` matches `fn calc_001_adds()`). Exactly one function must match.
Orca then runs `cargo test --locked --manifest-path <root>/Cargo.toml --no-fail-fast --test <binary> -- --exact
<paths> --test-threads=1 --format pretty` once for each selected binary, so each
run's libtest output belongs to that binary. Each run's output is bounded while
it is read (16 MB per stream); a run that passes the bound or the time limit is
stopped and reported inconclusive without its output being parsed. The report
keeps each run's binary, arguments and exit code, and the receipt's exit code is
0 when every run passed, else 101 when a test failed, else the other code.

RED comes only from the panic text of a standard assert macro:
`assertion failed: …` from `assert!` without a message, or `assertion \`left ==
right\` failed` (or `!=`) from `assert_eq!` and `assert_ne!`, raised at a line
of an assert macro call in the selected test's own body in the selected file.
A panic raised in a helper, in library code or on another line is
inconclusive. So are any other panic, including `unwrap`, `panic!` and an
`assert!` with a custom message (whose text cannot be told apart from `panic!`;
an `assert_eq!` or `assert_ne!` with a custom message still starts with the
macro's own words and counts),
a failing `Result` return (std prints `Error: …` in the test's captured output,
and a test that did so is never RED, even if it also printed something shaped
like an assert panic; a panic line that names another test is refused), a compile failure, an ignored test and a
`#[should_panic]` test (that attribute before or after `#[test]`). A passing
test is GREEN only when its body calls `assert!`, `assert_eq!` or `assert_ne!`
(or a `debug_` form); that scan is a precondition, so each passing Rust
assertion carries `evidence: method-pass` and is GREEN only under
`tdd.accept_method_pass: true`, as for Maven. The receipt keeps a summary (each
test's binary, path, status, and for a failure the panic location and the
macro's own words, never a custom message or the asserted expression, and each
binary's totals), not the captured output. The command's `stdout` and `stderr`
are saved empty; `orca verify --runner-output` shows the end of cargo's output
when a run fails. `--base` replay runs in the base checkout and needs no
`node_modules`. Property receipts are refused. A failing test's captured output
is shown before libtest's own summary, so any non-blank line after the first
`test result:` line, a second panic of the same test or a second report of a
test makes the run inconclusive. Test code is still trusted beyond that: a test
that writes past libtest's capture and then exits the process can print lines
that look like results.

## .NET (dotnet test)

```yaml
tdd:
  framework: dotnet-test
```

Orca runs `dotnet` from `PATH` (or `ORCA_DOTNET`, an absolute path) directly,
never through a shell. It binds the muxer's real path and sha256 and the SDK
that `dotnet --version` resolves at the project root, so a `global.json` pin
counts. The .NET SDK 8 or later is required, because the build goes to a
temporary `--artifacts-path`: a run leaves no `bin/` or `obj/` in the tree.
It sets `DOTNET_CLI_TELEMETRY_OPTOUT`, turns off build-server reuse and asks
for English runner messages. Tested with the .NET 8 SDK and xUnit 2, MSTest 3
and NUnit 3.

A mapped `test` must be a `.cs` file; the test project is the one `.csproj` in
the nearest directory at or above it, and every selected file must belong to
the same project. Orca reads the file for the classes it declares and runs
`dotnet test <project> --filter FullyQualifiedName~<Class>.|FullyQualifiedName~<Class>+ --logger trx`,
so other classes do not run. An exact `assertion` names the method (`CALC_001_adds`), or a
nested class and its method (`Inner > Deep`). Without one, the method name must
carry the scenario id with every character that a C# name cannot hold turned
into `_` (`CALC-001` is `CALC_001`). Exactly one result must match, so a
parameterized test (`[Theory]`, `[TestCase]`, `[DataRow]`) with more than one row
is inconclusive; select a single test.

The test project must build for one target framework: every framework's run
writes the same TRX file, so the last would hide the others. Before anything
builds, Orca asks MSBuild itself (`dotnet msbuild <project> -getProperty:TargetFramework
-getProperty:TargetFrameworks`), so a list from an imported file, the SDK or the
environment counts as much as one in the `.csproj`; a project that evaluates to
anything but one framework is refused. The query sees the same artifacts path as
the run, and `dotnet test` then gets that framework as `--framework`, which the
receipt's command records, so a condition that evaluates differently during the
test build cannot add a second one. A run whose build output still holds more
than one framework folder is inconclusive. A selected file that declares a `partial` type is refused too,
since the adapters report a method by class and name and the method that ran
could be another part's. Two required IDs may not map to the same reported
class and method.

RED comes only from an assertion failure. xUnit and NUnit report any other
exception as `Full.TypeName : message`, and MSTest as `Test method … threw
exception:`, so those are errors, not RED; MSTest's assertion failures read
`Assert.X failed.`. A build failure (no TRX report), a skipped test, a timeout or
an aborted run is inconclusive. No dotnet adapter counts assertions, so a
passing test is GREEN only when the selected method's body calls `Assert.…`,
`CollectionAssert.…`, `StringAssert.…` or a FluentAssertions `.Should()`, and
even then it carries `evidence: method-pass` and needs
`tdd.accept_method_pass: true`, as for Maven and Go.

The receipt keeps a summary of the TRX report: each result's class, name,
status, a failure line that names only the kind (`AssertionError: xUnit
assertion`) or the exception type (`Error: System.InvalidOperationException`),
never the message, and the run's counters. A TRX file holds failure messages,
stack traces and captured output, so it is never saved, and the command's
`stdout` and `stderr` are saved empty; `orca verify --runner-output` shows the
end of the console when a run fails. `--base` replay runs in the base checkout
and needs no `node_modules`. Property receipts are refused.

## C++ through CMake and GoogleTest

```yaml
tdd:
  framework: cmake-gtest
  accept_method_pass: true
```

The second line is needed for GREEN (see below) and must stay a plain `true`
with no comment after it.

Orca runs `cmake` from `PATH` (or `ORCA_CMAKE`, an absolute path) and the
`ctest` beside it, never through a shell, for a project with `CMakeLists.txt`
at its root. The compiler is `CXX` (absolute, or a name looked up on `PATH`) or
`c++`, and CMake is configured with exactly that compiler. The receipt binds
cmake's path and sha256, the cmake and ctest versions, and the compiler's path,
sha256 and version. Tested with CMake 3.28, GCC 13 and GoogleTest 1.14; the test
reads each test's source file from GoogleTest's XML, which GoogleTest 1.10 and
later write.

Each run configures (`-DCMAKE_BUILD_TYPE=Debug`) and builds the whole project in
a fresh build tree outside the repository, so nothing is written into the
working tree. The project must register its GoogleTest tests with CTest through
`gtest_discover_tests` or `gtest_add_tests`; Orca asks
`ctest --show-only=json-v1` which binary holds each selected test and runs that
binary directly with `--gtest_filter=<names>` and `--gtest_output=xml`, once for
each binary and working directory, from the `WORKING_DIRECTORY` ctest registered.
A selected test whose ctest command passes other arguments (besides the
`--gtest_also_run_disabled_tests` that `gtest_discover_tests` adds), or that sets
any property other than `WORKING_DIRECTORY`, `LABELS`, `DEF_SOURCE_LINE` and
the `SKIP_REGULAR_EXPRESSION` that `gtest_discover_tests` adds (an `ENVIRONMENT`,
fixtures, `DISABLED`, `WILL_FAIL`, a timeout, another skip pattern and so on), is
inconclusive, because Orca would not run it as ctest does. Orca applies that skip
pattern itself: a test that prints `[  SKIPPED ]` would be skipped by ctest, so
its run is inconclusive even when the XML report says it passed. The host's
`GTEST_*` variables are dropped, so repeat, shuffle or fail-fast settings cannot
change the run.

A mapped `test` must be a `.cpp`, `.cc` or `.cxx` file. Orca reads it first and
finds the `TEST` or `TEST_F` the scenario names: an exact `assertion`
(`Calc.Adds`, GoogleTest's `Suite.Name`), or the one test whose name carries the
scenario id with every character a C++ name cannot hold turned into `_`
(`CALC-001` is `CALC_001_adds`). `TEST_P` and typed tests are not supported, a
`DISABLED_` test is inconclusive, and ctest must list exactly one test with the
selected name. GoogleTest's XML names the file each test came from, and it must
be the selected file.

RED comes only from a failure GoogleTest reports at a `file:line` that is the
line of an `EXPECT_…`, `ASSERT_…`, `FAIL()` or `ADD_FAILURE()` check (with its
streamed message) inside the selected test. A thrown exception, a failure
anywhere else, a crash or timeout (no XML report), a build or configure failure,
a skipped test and a missing id are inconclusive. A passing test is GREEN only
when its body has such a check, and then only as method-pass evidence: the body
returned without a failure, and GoogleTest cannot show that the check ran. So
GREEN needs `tdd.accept_method_pass: true`, as for Maven. Each run's exit code
must agree with its own report (0 with no failing test, 1 with at least one), or
the result is inconclusive. The receipt keeps per run its binary's path in the
build tree, its directory (`source:…` or `build:…`), the names it ran and its
exit code, and per
test its name, file, status and the location of each failed check, never the
message. Build logs and test output are not saved; `orca verify
--runner-output` shows their end when a run fails. `--base` replay builds the base checkout the same way and
needs no `node_modules`. Property receipts are refused.

## Godot (GUT)

```yaml
tdd:
  framework: godot-gut
```

Orca runs Godot 4 from `ORCA_GODOT` (an absolute path) or from `PATH` (`godot4`,
then `godot`) directly, never through a shell. GUT 9.6 or later must be
installed in the project at `addons/gut`. The receipt binds Godot's real path,
sha256 and `godot --version`, and GUT's version from `addons/gut/plugin.cfg`
with a digest of every file in `addons/gut`, so a receipt made with one GUT is
refused with another. Tested with Godot 4.8 and GUT 9.6.1.

A mapped `test` must be a `.gd` file; the Godot project is the nearest directory
at or above it that holds `project.godot`, and every selected file must belong
to the same project. The run works on a private copy of that project, so
Godot's import cache (`.godot/`) and anything a test writes stay out of the
repository, and Godot's user data and editor settings go to a private home.
A project that holds a symbolic link (outside `.godot/` and `.git/`), a linked
`addons/gut` included, is refused before Godot starts, since a link would let
the copy read files from outside the project that no receipt binds.
Orca first runs `godot --headless --import` on the copy, which builds the class
cache that `extends GutTest` needs, then
`godot --headless -s res://addons/gut/gut_cmdln.gd -gtest=<files> -gconfig= -gexit`.
`-gconfig=` and leaving `.gutconfig.json` out of the copy keep the project's GUT
config, which can name pre- and post-run scripts, from changing the run. Only
the selected scripts run, with their inner test classes.

An exact `assertion` names the test function (`test_calc_001_adds`), or an
inner class and its function (`TestAdd > test_adds`). Without one, the function
name must carry the scenario id as its own token, in any case, with every
character a GDScript name cannot hold turned into `_` (`CALC-001` matches
`test_calc_001_adds`). Exactly one test must match, and two required IDs may not
map to the same test.

Orca adds a GUT post-run hook to the copy that saves GUT's own results, with
every failure of a test, and every error GUT's error tracker saw. GUT counts
asserts as they run, so a passing test is GREEN on its own: no
`tdd.accept_method_pass` is needed, and a test that ran no assert (GUT's
"risky") is not GREEN. RED comes only from failed asserts (including
`fail_test`). GUT fails a test with "Unexpected Errors" when an engine error or
`push_error` happens in it; such a test is an error, not RED, even after a
failed assert. GUT does not fail a test for an error in `before_each` or
`after_each`, or for a failed assert in `before_all` or `after_all`; Orca reads
those from the tracker and the script's assert counts, and any of them makes the
run inconclusive. An error a test checked with `assert_push_error` or
`assert_engine_error` is handled and does not count, nor does a warning. A
pending test, a script that fails to parse (GUT skips it, so its tests never
run), a GUT error, a failed import or a timeout is inconclusive.

The receipt keeps a summary of GUT's results: each test's script, name, status,
assert count and a failure line that names only the kind (`AssertionError: GUT
assert`, or `Error: unexpected engine-2` with the error types GUT listed), never
the message, and GUT's run totals. When a receipt is checked again, that summary
must come from exactly one GUT results file, and an error it records must be one
of Orca's fixed texts. When a saved receipt is checked, each case's
status, assert count and failure kinds must agree (a passing case needs an
assert), and a report Orca cannot read is recorded with a fixed message, never
the parser's, which could quote what it read. The command's `stdout` and `stderr` are saved
empty; `orca verify --runner-output` shows the end of the console when a run
fails. `--base` replay runs in the base checkout and needs no `node_modules`.
Property receipts are refused, and the Seal mutation probe does not run GUT yet.

A test runs inside the same Godot process as GUT and the hook, so a test written
to forge its result (by rewriting GUT's state or the results file, or quitting
early) can; the guarantee is parity with the other runners, not more.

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

Without `assertion`, exactly one executed test name (or, for Python, method
docstring) must contain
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

### What gate-code hands to Seal (TW203)

`orca gate-code` runs the same replay against Git HEAD for the change's mapped
tests. When HEAD fails by assertion and the current tree passes, Seal receives
`evidence.red_green`, the record its TW203 rule reads:

```json
{
  "red":   { "test": "tests/discount.test.js > [discount-correct] applies one-unit discount", "exit_code": 1, "output": "AssertionError at tests/discount.test.js:3" },
  "green": { "test": "tests/discount.test.js > [discount-correct] applies one-unit discount", "exit_code": 0, "output": "" }
}
```

`test` is the test file and the executed assertion's name. `exit_code` is the
runner's exit at HEAD and on the current tree. `output` names, for each failure
of that test at HEAD, its error class and the test file line it failed at. The
failure message is never sent: an assertion message quotes the actual and
expected values, which can be any data the test touched. Only a failure whose
class is an assertion class (AssertionError, AssertionFailedError,
ComparisonFailure and the like) makes a record; a crash makes none, because a
test path such as `tests/expected.test.js` could otherwise read as assertion
text. A valid record lets Seal clear TW203. Without a valid replay no record
is sent, and Orca's own B-prime rule keeps TW203 blocking whatever the test log
says.

Before sending the record, gate-code asks the installed Seal's
`assessRegressionEvidence` whether it accepts it. A Seal without that function,
or one that refuses the record, gets no record, and the verdict carries an
advisory note that names the reason. The verdict file records
`regression_evidence` (a valid replay) and `red_green_evidence` (the record was
sent).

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

Seal agent-execution receipts use the same binding split: trusted code holds the anchor
(head hash, source revision, policy digest) and the receipt must match it. See
[Seal agent-execution receipts](seal-receipts.md).

## Repository migration and pending drafts

Legacy traceability can select an existing test using its exact Vitest `fullName` in `assertion`. The verifier still executes the file and requires exactly one unique executed assertion per required ID; YAML passing status is not proof.

Bulk `orca verify` reports explicit unapproved intent-only DRAFT folders as SKIP (pending, not verified), without writing a GREEN receipt. A named change without a spec, an approved missing spec, or a change with design/plan artifacts still fails closed. Draft inventory does not constitute acceptance.

Acceptance receipts pin the actual runner path, bytes and Node version. Moving a receipt to another machine or Node version requires fresh execution there. `plan-json complete --test-cmd` is no longer supported: task contracts select the actual runner and assertions.

Declared produced paths must exist as regular in-project files at completion. A task deleting a declared produced path fails closed; deletion is not certified by recording a null hash.
