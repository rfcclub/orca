# Intent: python-unittest-evidence

Issue: rfcclub/orca#20

## Raw Request

The owner asked to pause the dependent work and make Orca support Python tests first.

## Problem

Executable verification rejects Python unittest even when its tests execute successfully. A separately executed suite is evidence of a test run, but not an Orca execution receipt.

## Desired Outcome

Add a bounded Python standard-library unittest adapter. Orca must run selected tests and distinguish assertion failures and passing assertions from missing or untrustworthy evidence.

## Scope

Support explicit python-unittest configuration, unittest test files and uniquely selected TestCase methods, real runner-bound receipts, and fresh acceptance checks. The first slice may refuse features it cannot prove, including properties and base/head replay, rather than silently select another runner. Existing Vitest and Bun receipts remain compatible.

## Non-Goals

Pytest, arbitrary test frameworks, Python dependency installation, coverage-only approval, bypassing other gates, and changing historical receipts.

## Constraints

Run the actual interpreter without a shell; bind interpreter identity, test bytes and source to the result. Capture results independently from test stdout. Reject skipped, missing, ambiguous, assertion-free, malformed or changed inputs as inconclusive. An import error, setup error, unexpected exception or process failure is not assertion RED. Report unsupported workflows explicitly.

## Success Criteria

- A selected unittest method with a supported, successful assertion produces GREEN through the executable verifier and a freshly revalidated receipt.
- A genuine supported assertion failure produces RED, while errors, skips, empty tests, ambiguous selection and invalid reports are inconclusive.
- The receipt binds the interpreter, source, selected tests and report; mutation or tampering invalidates execution or acceptance.
- Verification and RED recording use the Python adapter, while unsupported property and replay modes fail explicitly instead of falling back.
- Existing Vitest and Bun behavior remains covered by real tests and the build.

## Intent Approval

Status: APPROVED
Approved by: owner, direct request to support Python before resuming dependent work.
Date: 2026-11-30
