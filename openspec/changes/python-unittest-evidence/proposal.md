## Why

Python unittest projects currently cannot provide Orca executable verification evidence.

## What Changes

- Add an opt-in, fail-closed Python unittest execution adapter and runner-bound receipts.
- Explicitly refuse unsupported Python properties and base/head replay in the first slice.

## Capabilities

### New Capabilities

- python-unittest-evidence: execute selected unittest methods and validate structured evidence.

### Modified Capabilities

- Executable verification dispatch and receipt acceptance support a Python runner.

## Impact

Verification, receipt revalidation, CLI documentation and isolated tests. No installation or runtime switch is included.
