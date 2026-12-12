#!/usr/bin/env bash
# Tests for check-vendor-releases.sh against a fake `gh api`.
# Run: bash scripts/test-check-vendor-releases.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/bin" "$ROOT/repo/scripts" "$ROOT/repo/vendor"
printf '#!/bin/sh\nexec python3 "%s" "$@"\n' "$HERE/release-test/fake-gh.py" > "$ROOT/bin/gh"
chmod +x "$ROOT/bin/gh"
cp "$HERE/check-vendor-releases.sh" "$HERE/vendor-packages.sh" "$ROOT/repo/scripts/"
export PATH="$ROOT/bin:$PATH" FAKE_GH_STATE="$ROOT/state.json"
V="$ROOT/repo/vendor"
pass=0
ok() { echo "ok - $1"; pass=$((pass + 1)); }
die() { echo "not ok - $1" >&2; exit 1; }
hex() { printf '%s' "$1" | od -An -tx1 | tr -d ' \n'; }

reset() {
  rm -f "$V"/*
  printf seal > "$V/seal-gate-0.6.0-beta.3.tgz"
  printf hammer > "$V/gotako-hammerhead-debug-0.5.0-beta.6.tgz"
  printf fish > "$V/gotako-pilotfish-0.2.0-beta.9.tgz"
  cat > "$FAKE_GH_STATE" <<JSON
{"milestones": [], "issues": [], "fail": [], "releases": [
 {"id": 1, "repo": "rfcclub/seal", "tag_name": "v0.6.0-beta.3", "draft": false, "assets": [{"id": 11, "name": "seal-gate-0.6.0-beta.3.tgz", "data": "$(hex seal)"}]},
 {"id": 2, "repo": "rfcclub/hammerhead", "tag_name": "v0.5.0-beta.6", "draft": false, "assets": [{"id": 12, "name": "gotako-hammerhead-debug-0.5.0-beta.6.tgz", "data": "$(hex hammer)"}]},
 {"id": 3, "repo": "rfcclub/pilotfish", "tag_name": "v0.2.0-beta.9", "draft": false, "assets": [{"id": 13, "name": "gotako-pilotfish-0.2.0-beta.9.tgz", "data": "$(hex fish)"}]}
]}
JSON
}
run() { bash "$ROOT/repo/scripts/check-vendor-releases.sh" >"$ROOT/out" 2>&1; }

reset
run || { cat "$ROOT/out"; die "matching releases should pass"; }
ok "passes when every vendored tarball is a released one"

reset; printf tampered > "$V/seal-gate-0.6.0-beta.3.tgz"
if run; then die "a changed tarball should fail"; fi
grep -q "does not match" "$ROOT/out" || die "message for a changed tarball"
ok "fails when a vendored tarball differs from the release asset"

reset; rm "$V/seal-gate-0.6.0-beta.3.tgz"; printf seal > "$V/seal-gate-0.6.0-beta.2-951e4e4.tgz"
if run; then die "a commit build should fail"; fi
grep -q "no published GitHub Release v0.6.0-beta.2-951e4e4 in rfcclub/seal" "$ROOT/out" || die "message for a commit build"
ok "fails for a tarball built from a commit"

reset; python3 -c "import json;p='$FAKE_GH_STATE';s=json.load(open(p));s['releases'][1]['draft']=True;json.dump(s,open(p,'w'))"
if run; then die "a draft release should fail"; fi
ok "fails when the repo's release is still a draft"

reset; python3 -c "import json;p='$FAKE_GH_STATE';s=json.load(open(p));s['releases'][2]['assets']=[];json.dump(s,open(p,'w'))"
if run; then die "a release without the tarball should fail"; fi
grep -q "has no gotako-pilotfish-0.2.0-beta.9.tgz attached" "$ROOT/out" || die "message for a missing asset"
ok "fails when the release has no tarball attached"

reset; printf x > "$V/left-pad-1.0.0.tgz"
if run; then die "an unknown tarball should fail"; fi
ok "fails for a tarball that is not a bundled package"

echo "$pass tests passed"
