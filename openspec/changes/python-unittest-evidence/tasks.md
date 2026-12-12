# Implementation Plan: Python unittest evidence

## Task 1: Establish real RED before the adapter

Create tests/verify/python-unittest.test.ts with isolated Git fixtures and actual python3 unittest cases. Assert GREEN for one supported assertion, RED for one genuine failing assertion, and inconclusive results for setup and execution errors, missing or duplicate tests, skips and empty tests. Test a real child-process timeout with the deadline shortened only by the test. Add tests for a swallowed failure, changed inputs and receipt tampering. Run the test file against the unmodified dispatcher and save the failing output.

## Task 2: Execute and validate Python unittest

Implement src/verify/python.ts and integrate src/verify/execution.ts. Resolve and hash the interpreter, register each selected test module in sys.modules before execution, run without a shell, collect a private strict JSON report, bind inputs, and re-evaluate the report on receipt validation. Implement only the selection and helper semantics described in design.md. Run the Task 1 tests to GREEN.

## Task 3: Preserve workflow boundaries

Extend the tests for fresh acceptance, explicit rejection of unsupported properties and Python base/head replay, and missing or changed runner identity. Capture RED before updating src/verify/change.ts and src/verify/replay.ts; rerun to GREEN. Do not weaken existing runner bindings.

## Task 4: Exercise the CLI and document usage

Add real CLI fixtures for orca verify and orca record-red using a Python project with a mapped unittest method. Capture RED first, then implement any necessary bounded integration. Document python-unittest, method selection and limitations in docs/executable-evidence.md.

## Task 5: Review regressions and evidence boundaries

Before changing production code, run real-child RED tests for a SIGTERM-ignoring timeout and for class/module fixture errors or skips, including a completed neighboring case. Preserve the RED output. Send SIGKILL to the timed-out direct child and report fixture diagnostics without discarding completed cases; confirm each regression turns GREEN and remains inconclusive. Document that Python test code is trusted and that the embedded runner script is not independently hashed. Record that the timeout does not guarantee descendant cleanup or closure of their inherited pipes.

## Success criteria traceability

- SC-1: Task 1 proves GREEN through execution; Task 3 checks fresh acceptance against the interpreter and input bindings.
- SC-2: Task 1 exercises genuine assertion RED and the listed inconclusive cases; Task 2 implements their report classification.
- SC-3: Tasks 1 and 2 verify source, test, runner and report binding and reject changed or tampered evidence.
- SC-4: Verification and RED recording use the Python adapter. Task 4 checks both CLI commands with real Python; Task 3 proves unsupported property and replay modes fail explicitly without a fallback.
- SC-5: The verification step runs the existing Bun and Vitest suites and the TypeScript build.

## Verification

Run the Python adapter and CLI suites, existing Bun/Vitest execution suites, TypeScript build, and the Orca plan, verify and code gates. Save command output and report any refused gate or unsupported verification separately from real test results.
