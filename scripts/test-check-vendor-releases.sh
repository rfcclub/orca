#!/usr/bin/env bash
# Tests for check-vendor-releases.sh and vendor-release.sh against a fake `gh api`.
# Run: bash scripts/test-check-vendor-releases.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
mkdir -p "$ROOT/bin"
printf '#!/bin/sh\nexec python3 "%s" "$@"\n' "$HERE/release-test/fake-gh.py" > "$ROOT/bin/gh"
chmod +x "$ROOT/bin/gh"
export PATH="$ROOT/bin:$PATH" FAKE_GH_STATE="$ROOT/state.json"
R="$ROOT/repo"
pass=0
ok() { echo "ok - $1"; pass=$((pass + 1)); }
die() { echo "not ok - $1" >&2; cat "$ROOT/out" >&2 2>/dev/null || true; exit 1; }
hex() { printf '%s' "$1" | od -An -tx1 | tr -d ' \n'; }
sum() { printf '%s' "$1" | sha256sum | awk '{print $1}'; }
edit_state() { python3 -c "import json,sys;p='$FAKE_GH_STATE';s=json.load(open(p));exec(sys.argv[1]);json.dump(s,open(p,'w'))" "$1"; }
edit_pkg() { (cd "$R" && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json'));$1;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n')"); }
vend() { printf '%s' "$2" > "$R/vendor/$1.tgz"; echo "$(sum "$2")  $1.tgz" > "$R/vendor/$1.sha256"; }

# A repo whose vendor/, package.json and release-train.json all name the train
# seal v0.6.0-beta.3, hammerhead v0.5.0-beta.6, pilotfish v0.2.0-beta.9, each released.
reset() {
  rm -rf "$R"; mkdir -p "$R/scripts" "$R/vendor"
  cp "$HERE/check-vendor-releases.sh" "$HERE/vendor-release.sh" "$HERE/vendor-packages.sh" "$R/scripts/"
  cat > "$R/release-train.json" <<'JSON'
{"orca": "v1.7.0-beta.3", "seal": "v0.6.0-beta.3", "hammerhead": "v0.5.0-beta.6", "pilotfish": "v0.2.0-beta.9"}
JSON
  cat > "$R/package.json" <<'JSON'
{"name": "@gotako/orca", "version": "1.7.0-beta.3",
 "dependencies": {"seal-gate": "file:vendor/seal-gate-0.6.0-beta.3.tgz",
   "@gotako/hammerhead-debug": "file:vendor/gotako-hammerhead-debug-0.5.0-beta.6.tgz",
   "@gotako/pilotfish": "file:vendor/gotako-pilotfish-0.2.0-beta.9.tgz"},
 "files": ["README.md", "vendor/seal-gate-0.6.0-beta.3.tgz", "vendor/seal-gate-0.6.0-beta.3.sha256",
   "vendor/gotako-hammerhead-debug-0.5.0-beta.6.tgz", "vendor/gotako-hammerhead-debug-0.5.0-beta.6.sha256",
   "vendor/gotako-pilotfish-0.2.0-beta.9.tgz", "vendor/gotako-pilotfish-0.2.0-beta.9.sha256"]}
JSON
  echo readme > "$R/README.md"
  vend seal-gate-0.6.0-beta.3 seal3
  vend gotako-hammerhead-debug-0.5.0-beta.6 hammer
  vend gotako-pilotfish-0.2.0-beta.9 fish
  cat > "$FAKE_GH_STATE" <<JSON
{"milestones": [], "issues": [], "fail": [], "releases": [
 {"id": 1, "repo": "rfcclub/seal", "tag_name": "v0.6.0-beta.3", "draft": false, "assets": [
   {"id": 11, "name": "seal-gate-0.6.0-beta.3.tgz", "data": "$(hex seal3)"},
   {"id": 21, "name": "seal-gate-0.6.0-beta.3.tgz.sha256", "data": "$(hex "$(sum seal3)  seal-gate-0.6.0-beta.3.tgz")"}]},
 {"id": 4, "repo": "rfcclub/seal", "tag_name": "v0.6.0-beta.2", "draft": false, "assets": [
   {"id": 14, "name": "seal-gate-0.6.0-beta.2.tgz", "data": "$(hex seal2)"}]},
 {"id": 2, "repo": "rfcclub/hammerhead", "tag_name": "v0.5.0-beta.6", "draft": false, "assets": [
   {"id": 12, "name": "gotako-hammerhead-debug-0.5.0-beta.6.tgz", "data": "$(hex hammer)"}]},
 {"id": 3, "repo": "rfcclub/pilotfish", "tag_name": "v0.2.0-beta.9", "draft": false, "assets": [
   {"id": 13, "name": "gotako-pilotfish-0.2.0-beta.9.tgz", "data": "$(hex fish)"}]}
]}
JSON
}
run() { bash "$R/scripts/check-vendor-releases.sh" >"$ROOT/out" 2>&1; }
refuses() { if run; then die "$1: the check should fail"; fi; grep -q "$2" "$ROOT/out" || die "$1: expected \"$2\""; ok "$1"; }

reset; run || die "passes for the train"; ok "passes when vendor/, package.json and the releases match the train"

reset; vend seal-gate-0.6.0-beta.3 tampered
refuses "refuses a tarball that differs from the release asset" "does not match the tarball on rfcclub/seal"

reset; echo "0000  seal-gate-0.6.0-beta.3.tgz" > "$R/vendor/seal-gate-0.6.0-beta.3.sha256"
refuses "refuses a stale .sha256" "seal-gate-0.6.0-beta.3.sha256 is missing or does not match"

reset; rm "$R/vendor/seal-gate-0.6.0-beta.3.tgz"
refuses "refuses a missing tarball" "should hold exactly vendor/seal-gate-0.6.0-beta.3.tgz"

reset; vend seal-gate-0.6.0-beta.2 seal2
refuses "refuses two tarballs for one package" "found: vendor/seal-gate-0.6.0-beta.2.tgz vendor/seal-gate-0.6.0-beta.3.tgz"

reset; rm "$R"/vendor/seal-gate-0.6.0-beta.3.*; vend seal-gate-0.6.0-beta.2 seal2
edit_pkg "p.dependencies['seal-gate']='file:vendor/seal-gate-0.6.0-beta.2.tgz';p.files=p.files.map(f=>f.replace('0.6.0-beta.3','0.6.0-beta.2'))"
refuses "refuses a released tarball from another train" "not file:vendor/seal-gate-0.6.0-beta.3.tgz"

reset; rm "$R"/vendor/seal-gate-0.6.0-beta.3.*; vend seal-gate-0.6.0-beta.2-951e4e4 commit
edit_pkg "p.dependencies['seal-gate']='file:vendor/seal-gate-0.6.0-beta.2-951e4e4.tgz'"
refuses "refuses a tarball built from a commit" "found: vendor/seal-gate-0.6.0-beta.2-951e4e4.tgz"

reset; edit_state 's["releases"][2]["draft"]=True'
refuses "refuses a release that is still a draft" "rfcclub/hammerhead has no published GitHub Release v0.5.0-beta.6"

reset; edit_state 's["releases"][3]["assets"]=[]'
refuses "refuses a release without the tarball" "has no gotako-pilotfish-0.2.0-beta.9.tgz attached"

reset; edit_pkg "p.files=p.files.filter(f=>!f.startsWith('vendor/gotako-pilotfish'))"
refuses "refuses a files list that leaves the tarball out" "does not list vendor/gotako-pilotfish-0.2.0-beta.9.tgz"

reset; edit_pkg "p.version='1.7.0-beta.2'"
refuses "refuses an orca version outside the train" "not the train's orca version v1.7.0-beta.3"

reset; printf x > "$R/vendor/left-pad-1.0.0.tgz"
refuses "refuses an unknown tarball" "left-pad-1.0.0.tgz is not one of the packages"

# vendor-release.sh moves seal from the previous train to the one release-train.json names.
reset; rm "$R"/vendor/seal-gate-0.6.0-beta.3.*; vend seal-gate-0.6.0-beta.2-951e4e4 commit
edit_pkg "p.dependencies['seal-gate']='file:vendor/seal-gate-0.6.0-beta.2-951e4e4.tgz';p.files=p.files.map(f=>f.replace('0.6.0-beta.3','0.6.0-beta.2-951e4e4'))"
bash "$R/scripts/vendor-release.sh" seal >"$ROOT/out" 2>&1 || die "vendor-release should succeed"
run || die "check after vendor-release"
[ ! -e "$R/vendor/seal-gate-0.6.0-beta.2-951e4e4.tgz" ] || die "old tarball removed"
if grep -q 951e4e4 "$R/package.json"; then die "package.json still names the old tarball"; fi
ok "vendor-release.sh swaps in the train's release and the check then passes"

reset; edit_state 's["releases"][0]["assets"][1]["data"]=bytes("00  x", "ascii").hex()'
if bash "$R/scripts/vendor-release.sh" seal >"$ROOT/out" 2>&1; then die "vendor-release should refuse a bad sha256"; fi
ok "vendor-release.sh refuses a tarball that does not match its release sha256"

echo "$pass tests passed"
