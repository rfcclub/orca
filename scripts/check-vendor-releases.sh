#!/usr/bin/env bash
# Checks that every tarball in vendor/ is the one attached to a published GitHub Release
# of the repo it comes from (tag v<version>), with the same sha256. Exits non-zero
# otherwise. Uses `gh api`, so GH_TOKEN must be set in CI.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/vendor-packages.sh

failed=0
found=0
shopt -s nullglob
for tgz in vendor/*.tgz; do
  found=1
  file=$(basename "$tgz")
  repo=""; version=""
  for entry in "${VENDOR_PACKAGES[@]}"; do
    read -r _short _npm prefix gh_repo <<<"$entry"
    if [[ "$file" == "$prefix-"*.tgz ]]; then
      repo=$gh_repo
      version=${file#"$prefix-"}
      version=${version%.tgz}
    fi
  done
  if [ -z "$repo" ]; then
    echo "::error::vendor/$file is not one of the packages Orca bundles (scripts/vendor-packages.sh)."
    failed=1; continue
  fi
  tag="v$version"
  if ! release=$(gh api "repos/$repo/releases/tags/$tag" 2>/dev/null); then
    echo "::error::vendor/$file has no published GitHub Release $tag in $repo. Release $repo first, then run scripts/vendor-release.sh."
    failed=1; continue
  fi
  tgz_id=$(jq -r --arg n "$file" '.assets[] | select(.name == $n) | .id' <<<"$release")
  if [ -z "$tgz_id" ]; then
    echo "::error::Release $tag of $repo has no $file attached."
    failed=1; continue
  fi
  expected=$(gh api -H "Accept: application/octet-stream" "repos/$repo/releases/assets/$tgz_id" | sha256sum | awk '{print $1}')
  actual=$(sha256sum "$tgz" | awk '{print $1}')
  if [ "$expected" != "$actual" ]; then
    echo "::error::vendor/$file does not match the tarball attached to $repo $tag (sha256 $actual, release has $expected)."
    failed=1; continue
  fi
  echo "ok: vendor/$file is $repo $tag"
done
if [ "$found" = 0 ]; then echo "::error::No tarballs in vendor/."; failed=1; fi
exit "$failed"
