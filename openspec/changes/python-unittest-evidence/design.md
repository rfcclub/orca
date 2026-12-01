## Architecture

executeTests dispatches python-unittest to a separate adapter and validateExecutionReceipt invokes the matching strict report reader. The adapter invokes an explicitly selected python3 interpreter as a direct child process with an isolated embedded unittest runner. It loads only the selected files, runs unittest methods, and writes a JSON report to a temporary file separate from test output. The local interpreter and test code are trusted: tests execute in the reporting process and can tamper with its instrumentation or report. A receipt records the observed result and bindings, not the honesty of the test or report.

The initial selection is an explicit ClassName.test_method in assertion; a scenario or task ID can instead be written as [id] in a method docstring. Each selected ID must resolve to exactly one executed method, and a method cannot satisfy two IDs. Register each loaded test module in sys.modules before executing it, so standard-library facilities such as dataclasses can resolve that module. Cases not representable under this protocol fail closed.

Supported unittest.TestCase assertion helpers are counted only while the test method is executing. A failure is RED only when it originates from an instrumented helper in that method, including inside a subtest. Successful subtests contribute to their parent method; subtest skips and unexpected errors are inconclusive. Assertion failures in setup, teardown, arbitrary explicit exceptions, import failures and child process failures are inconclusive. A successful method with zero observed helpers is inconclusive. Bare Python assert, unsupported or overridden helpers and property tests are not advertised as proven by this slice. Creating an assertion or warning context does not prove it ran, so context-manager forms are inconclusive until their completion is instrumented. A helper failure suppressed by a test cannot turn into GREEN.

The report reader checks shape, status, selection uniqueness and consistency with exit status; receipt validation reruns the same reader. The real interpreter executable and version, source tree, tests and report are hashed and the inputs rechecked after execution. The embedded runner script is not independently hashed. Acceptance verifies the framework and interpreter identity before rerunning the currently installed runner; it does not establish the script identity of an earlier run. Installed libraries, Python's standard library and external or ignored fixtures are not independently bound. Replay is explicitly refused for Python until isolated dependency and source setup are implemented; no Vitest or Bun fallback is permitted.

Class and module fixture errors or skips are recorded as collection/fixture errors even when unittest supplies an unstarted holder rather than a test case; completed case results remain in the report. They are inconclusive, never GREEN or assertion RED. The timeout sends SIGKILL to the direct Python child, including when it ignores SIGTERM. Descendant process termination or closure of their inherited pipes is not guaranteed by this direct-child limit.

## Components

- src/verify/python.ts: binary identity, runner, strict result interpretation and process execution.
- src/verify/execution.ts: dispatch and receipt-validation integration.
- src/verify/change.ts: runner identity during acceptance.
- src/verify/replay.ts: explicit unsupported Python replay boundary.
- tests/verify/python-unittest.test.ts and tests/cli/python-unittest.test.ts: direct and CLI regressions.
- docs/executable-evidence.md: configuration, selection and limitations.

## Test Strategy

Use isolated temporary Git projects with actual Python processes and preserve the initial RED output. Tests cover passing and failing helpers; skipped, missing, duplicate and assertion-free cases; setup and ordinary exceptions; class/module fixture errors and skips; captured assertion failures; a dataclass declared in a test module; a real child-process timeout, including a SIGTERM-ignoring child, with the deadline shortened only by the test; modified inputs; tampered reports; interpreter binding; CLI verification and RED recording; and unsupported property/replay behavior. Existing Bun and Vitest suites and the TypeScript build check compatibility.

## Dependencies and Migration

The adapter uses Python's standard library and the existing Node dependencies. Configuration is opt-in; old runner defaults and historical receipt formats are unchanged.

## Rollback plan

If a released adapter needs to be rolled back, restore the previous Orca package or revert the adapter commit, and remove the opt-in `python-unittest` setting only after selecting the appropriate existing runner for that project. Preserve existing receipts and test files. An older Orca cannot verify Python receipts, so obtain a fresh receipt with a supported runner rather than treating an old one as proof. This change does not migrate or delete project data. No installation or service switch is part of this work.
