#!/usr/bin/env bash
# Verifies the isolated gdp-wired@0.77.0 + typescript@5.9.3 install with both
# a proven positive fixture (exit 0) and a broken negative control (exit 1).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

GDP_BIN="$REPO_ROOT/tools/gdp/node_modules/.bin"
if [ ! -x "$GDP_BIN/gdp-wired" ]; then
  echo "ERROR: $GDP_BIN/gdp-wired not found. Run: npm ci --prefix tools/gdp --ignore-scripts" >&2
  exit 1
fi
export PATH="$GDP_BIN:$PATH"

VALID="tests/fixtures/gdp/valid-charge.ts"
BROKEN="tests/fixtures/gdp/broken-charge.ts"

echo "==> Positive fixture: $VALID (expect exit 0, proven)"
valid_out="$(gdp-wired check --no-propose "$VALID" 2>&1)" || {
  echo "$valid_out"
  echo "ERROR: positive fixture failed" >&2
  exit 1
}
echo "$valid_out"
if ! grep -q "1 of 1 stated laws proven" <<<"$valid_out"; then
  echo "ERROR: positive fixture did not prove its stated law" >&2
  exit 1
fi

echo "==> Negative fixture: $BROKEN (expect exit 1, broken)"
set +e
broken_out="$(gdp-wired check --no-propose "$BROKEN" 2>&1)"
broken_rc=$?
set -e
echo "$broken_out"
if [ "$broken_rc" -ne 1 ]; then
  echo "ERROR: negative fixture exited $broken_rc (expected 1)" >&2
  exit 1
fi
if ! grep -q "1 broken" <<<"$broken_out"; then
  echo "ERROR: negative fixture was not reported as broken" >&2
  exit 1
fi

STAGE_VALID="src/harness/gate-code-stage.ts"
STAGE_BROKEN="tests/fixtures/gdp/gate-code-stage-broken.ts"

echo "==> Positive fixture: $STAGE_VALID (expect exit 0, 8 of 8 proven)"
stage_valid_out="$(gdp-wired check --no-propose "$STAGE_VALID" 2>&1)" || {
  echo "$stage_valid_out"
  echo "ERROR: stage positive fixture failed" >&2
  exit 1
}
echo "$stage_valid_out"
if ! grep -q "8 of 8 stated laws proven" <<<"$stage_valid_out"; then
  echo "ERROR: stage positive fixture did not prove all 8 stated laws" >&2
  exit 1
fi

echo "==> Negative fixture: $STAGE_BROKEN (expect exit 1, 1 broken)"
set +e
stage_broken_out="$(gdp-wired check --no-propose "$STAGE_BROKEN" 2>&1)"
stage_broken_rc=$?
set -e
echo "$stage_broken_out"
if [ "$stage_broken_rc" -ne 1 ]; then
  echo "ERROR: stage negative fixture exited $stage_broken_rc (expected 1)" >&2
  exit 1
fi
if ! grep -q "1 broken" <<<"$stage_broken_out"; then
  echo "ERROR: stage negative fixture was not reported as broken" >&2
  exit 1
fi

CPP_VALID="tests/fixtures/gdp/valid-budget.cpp"
CPP_BROKEN="tests/fixtures/gdp/broken-budget.cpp"

echo "==> Positive C++ fixture: $CPP_VALID (expect exit 0, proven)"
cpp_valid_out="$(gdp-wired check --no-propose "$CPP_VALID" 2>&1)" || {
  echo "$cpp_valid_out"
  echo "ERROR: C++ positive fixture failed" >&2
  exit 1
}
echo "$cpp_valid_out"
if ! grep -q "1 of 1 stated laws proven" <<<"$cpp_valid_out"; then
  echo "ERROR: C++ positive fixture did not prove its stated law" >&2
  exit 1
fi

echo "==> Negative C++ fixture: $CPP_BROKEN (expect exit 1, broken)"
set +e
cpp_broken_out="$(gdp-wired check --no-propose "$CPP_BROKEN" 2>&1)"
cpp_broken_rc=$?
set -e
echo "$cpp_broken_out"
if [ "$cpp_broken_rc" -ne 1 ]; then
  echo "ERROR: C++ negative fixture exited $cpp_broken_rc (expected 1)" >&2
  exit 1
fi
if ! grep -q "1 broken" <<<"$cpp_broken_out"; then
  echo "ERROR: C++ negative fixture was not reported as broken" >&2
  exit 1
fi

echo "gdp-wired isolated self-test passed."
