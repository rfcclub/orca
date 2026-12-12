# Python Unittest Evidence Specification

## Purpose

Collect bounded executable evidence from Python unittest without accepting unsupported results as proof.

## Requirements

### Requirement: Python runner

The executable verifier MUST run selected Python unittest TestCase methods directly when the configured framework is python-unittest.

#### Scenario: Passing assertion
- **WHEN** the selected method executes a supported successful assertion
- **THEN** outcome = green

#### Scenario: Assertion failure
- **WHEN** the selected method fails a supported assertion
- **THEN** outcome = red

#### Scenario: Uncertain result
- **WHEN** the selected test is skipped, absent, ambiguous, assertion-free, invalid, raises an unexpected error, or a unittest class or module fixture errors or skips
- **THEN** outcome = inconclusive

Fixture errors and skips MUST retain their diagnostic reason and any completed test results. At timeout, the verifier MUST send SIGKILL to the direct Python child, including when it ignores SIGTERM; a timeout remains inconclusive. This does not assert termination of subprocess descendants or a deadline for closing their inherited pipes.

### Requirement: Evidence binding

Python evidence MUST be bound to the interpreter, source, selected test bytes and structured report.

The local interpreter and test code are trusted. Tests run inside the reporting process and can tamper with its instrumentation or report; the receipt does not prove test honesty. The embedded runner script is not separately hashed in the receipt. Acceptance reruns the currently installed runner; it does not prove which script produced an earlier receipt.

#### Scenario: Changed or malformed evidence
- **WHEN** inputs change during execution or a receipt does not match its report
- **THEN** outcome = inconclusive

#### Scenario: Fresh acceptance
- **WHEN** a Python receipt is checked against unchanged inputs
- **THEN** receipt validity = true

### Requirement: Workflow boundaries

The verifier MUST refuse unsupported Python evidence workflows without changing the runner.

#### Scenario: Unsupported replay
- **WHEN** Python base/head replay is requested in the first slice
- **THEN** error contains unsupported

#### Scenario: Unsupported property
- **WHEN** a Python property selection is requested in the first slice
- **THEN** error contains unsupported

### Requirement: Existing runners

The existing Bun and Vitest execution contracts MUST remain available.

#### Scenario: Existing runner preservation
- **WHEN** the existing runner tests execute
- **THEN** failed tests = 0
