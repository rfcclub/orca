#!/usr/bin/env bash
# Checks Orca's bundled packages against the release train in release-train.json.
# For each package it requires, all at once:
#   - package.json's version is the train's orca version,
#   - the dependency points at vendor/<prefix>-<version>.tgz for the train's version,
#   - package.json "files" lists that tarball and its .sha256, and npm pack includes the tarball,
#   - vendor/ holds exactly that one tarball for the package, and no unknown tarballs,
#   - the tarball is byte-identical to the asset on the published GitHub Release of that tag.
# Exits non-zero on any mismatch. Uses `gh api`, so GH_TOKEN must be set in CI.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/vendor-packages.sh

failed=0
fail() { echo "::error::$*"; failed=1; }

[ -f release-train.json ] || { echo "::error::release-train.json is missing."; exit 1; }
orca_tag=$(train_tag orca) || { echo "::error::release-train.json has no orca entry."; exit 1; }
version=$(node -p "require('./package.json').version")
[ "v$version" = "$orca_tag" ] || fail "package.json version v$version is not the train's orca version $orca_tag (release-train.json)."

packed=$(npm pack --dry-run --json --ignore-scripts 2>/dev/null | jq -r '.[0].files[].path')

shopt -s nullglob
known=()
for entry in "${VENDOR_PACKAGES[@]}"; do
  read -r short npm_name prefix repo <<<"$entry"
  if ! tag=$(train_tag "$short"); then fail "release-train.json has no $short entry."; continue; fi
  file="$prefix-${tag#v}.tgz"
  sidecar="$prefix-${tag#v}.sha256"
  known+=("$prefix")

  dep=$(node -p "(require('./package.json').dependencies || {})['$npm_name'] || ''")
  [ "$dep" = "file:vendor/$file" ] || fail "package.json depends on $npm_name as \"$dep\", not file:vendor/$file ($short $tag in release-train.json)."
  for f in "vendor/$file" "vendor/$sidecar"; do
    node -e "process.exit((require('./package.json').files || []).includes('$f') ? 0 : 1)" || fail "package.json \"files\" does not list $f."
  done
  grep -qxF "vendor/$file" <<<"$packed" || fail "npm pack does not include vendor/$file."

  present=(vendor/"$prefix"-*.tgz)
  if [ "${#present[@]}" -ne 1 ] || [ "${present[0]:-}" != "vendor/$file" ]; then
    fail "vendor/ should hold exactly vendor/$file for $npm_name, found: ${present[*]:-none}."
    continue
  fi
  actual=$(sha256sum "vendor/$file" | awk '{print $1}')
  if [ ! -f "vendor/$sidecar" ] || [ "$(awk '{print $1}' "vendor/$sidecar")" != "$actual" ]; then
    fail "vendor/$sidecar is missing or does not match vendor/$file."
  fi

  if ! release=$(gh api "repos/$repo/releases/tags/$tag" 2>/dev/null); then
    fail "$repo has no published GitHub Release $tag. Release it first, then run scripts/vendor-release.sh $short."
    continue
  fi
  asset_id=$(jq -r --arg n "$file" '.assets[] | select(.name == $n) | .id' <<<"$release")
  if [ -z "$asset_id" ]; then fail "Release $tag of $repo has no $file attached."; continue; fi
  expected=$(gh api -H "Accept: application/octet-stream" "repos/$repo/releases/assets/$asset_id" | sha256sum | awk '{print $1}')
  if [ "$expected" != "$actual" ]; then
    fail "vendor/$file does not match the tarball on $repo $tag (sha256 $actual, release has $expected)."
    continue
  fi
  echo "ok: vendor/$file is $repo $tag"
done

for tgz in vendor/*.tgz; do
  name=$(basename "$tgz"); ok=0
  for prefix in "${known[@]}"; do [[ "$name" == "$prefix-"*.tgz ]] && ok=1; done
  [ "$ok" = 1 ] || fail "vendor/$name is not one of the packages Orca bundles (scripts/vendor-packages.sh)."
done
exit "$failed"
