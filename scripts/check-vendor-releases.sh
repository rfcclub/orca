#!/usr/bin/env bash
# Checks that every tarball in vendor/ is the one attached to a GitHub Release of the
# repo it comes from (tag v<version>), with the same sha256. Exits non-zero otherwise.
# Needs curl and sha256sum; uses GH_TOKEN for the GitHub API when it is set.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/vendor-packages.sh

auth=()
if [ -n "${GH_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $GH_TOKEN"); fi

failed=0
shopt -s nullglob
for tgz in vendor/*.tgz; do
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
  if ! release=$(curl -fsSL "${auth[@]}" "https://api.github.com/repos/$repo/releases/tags/$tag" 2>/dev/null); then
    echo "::error::vendor/$file has no GitHub Release $tag in $repo. Release $repo first, then run scripts/vendor-release.sh."
    failed=1; continue
  fi
  sha_url=$(jq -r --arg n "$file.sha256" '.assets[] | select(.name == $n) | .browser_download_url' <<<"$release")
  if [ -z "$sha_url" ]; then
    echo "::error::Release $tag of $repo has no $file.sha256 attached."
    failed=1; continue
  fi
  expected=$(curl -fsSL "$sha_url" | awk '{print $1}')
  actual=$(sha256sum "$tgz" | awk '{print $1}')
  if [ "$expected" != "$actual" ]; then
    echo "::error::vendor/$file does not match the tarball attached to $repo $tag (sha256 $actual, release says $expected)."
    failed=1; continue
  fi
  echo "ok: vendor/$file is $repo $tag"
done
exit "$failed"
