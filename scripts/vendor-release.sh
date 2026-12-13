#!/usr/bin/env bash
# Vendors the release that release-train.json names for a package:
#   scripts/vendor-release.sh seal
# Downloads the tarball from that GitHub Release, checks it against the release's sha256,
# replaces the old tarball and .sha256 in vendor/, and updates the dependency and the
# "files" list in package.json. Then run `pnpm install` to update pnpm-lock.yaml.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/vendor-packages.sh

short=${1:?usage: scripts/vendor-release.sh <seal|hammerhead|pilotfish>}
npm_name=""; prefix=""; repo=""
for entry in "${VENDOR_PACKAGES[@]}"; do
  read -r s n p r <<<"$entry"
  if [ "$s" = "$short" ]; then npm_name=$n; prefix=$p; repo=$r; fi
done
[ -n "$repo" ] || { echo "Unknown package $short (seal, hammerhead or pilotfish)" >&2; exit 1; }
tag=$(train_tag "$short") || { echo "release-train.json has no $short entry" >&2; exit 1; }

file="$prefix-${tag#v}.tgz"
sidecar="$prefix-${tag#v}.sha256"
release=$(gh api "repos/$repo/releases/tags/$tag") || { echo "$repo has no published release $tag" >&2; exit 1; }
tgz_id=$(jq -r --arg n "$file" '.assets[] | select(.name == $n) | .id' <<<"$release")
sum_id=$(jq -r --arg n "$file.sha256" '.assets[] | select(.name == $n) | .id' <<<"$release")
[ -n "$tgz_id" ] && [ -n "$sum_id" ] || { echo "Release $tag of $repo lacks $file or $file.sha256" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gh api -H "Accept: application/octet-stream" "repos/$repo/releases/assets/$tgz_id" > "$tmp/$file"
expected=$(gh api -H "Accept: application/octet-stream" "repos/$repo/releases/assets/$sum_id" | awk '{print $1}')
actual=$(sha256sum "$tmp/$file" | awk '{print $1}')
[ "$expected" = "$actual" ] || { echo "$file does not match the sha256 on $repo $tag" >&2; exit 1; }

rm -f vendor/"$prefix"-*.tgz vendor/"$prefix"-*.sha256
mv "$tmp/$file" "vendor/$file"
echo "$actual  $file" > "vendor/$sidecar"
node -e '
  const fs = require("fs");
  const [name, prefix, file, sidecar] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  if (!pkg.dependencies || !(name in pkg.dependencies)) throw new Error(name + " is not a dependency");
  pkg.dependencies[name] = "file:vendor/" + file;
  const old = (pkg.files || []).filter(f => f.startsWith("vendor/" + prefix + "-"));
  const at = old.length ? pkg.files.indexOf(old[0]) : pkg.files.length;
  pkg.files = pkg.files.filter(f => !old.includes(f));
  pkg.files.splice(Math.min(at, pkg.files.length), 0, "vendor/" + file, "vendor/" + sidecar);
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
' "$npm_name" "$prefix" "$file" "$sidecar"
echo "vendor/$file is now $repo $tag. Run pnpm install to update pnpm-lock.yaml."
