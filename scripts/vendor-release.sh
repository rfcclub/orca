#!/usr/bin/env bash
# Replaces a vendored package with the tarball attached to its GitHub Release.
#   scripts/vendor-release.sh seal v0.6.0-beta.3
# Short names: seal, hammerhead, pilotfish. Then run `pnpm install` to update the lockfile.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/vendor-packages.sh

short=${1:?usage: scripts/vendor-release.sh <seal|hammerhead|pilotfish> <vX.Y.Z[-pre]>}
tag=${2:?usage: scripts/vendor-release.sh <seal|hammerhead|pilotfish> <vX.Y.Z[-pre]>}
[[ "$tag" == v* ]] || { echo "Tag must start with v, for example v0.6.0-beta.3" >&2; exit 1; }

npm_name=""; prefix=""; repo=""
for entry in "${VENDOR_PACKAGES[@]}"; do
  read -r s n p r <<<"$entry"
  if [ "$s" = "$short" ]; then npm_name=$n; prefix=$p; repo=$r; fi
done
[ -n "$repo" ] || { echo "Unknown package $short (seal, hammerhead or pilotfish)" >&2; exit 1; }

file="$prefix-${tag#v}.tgz"
base="https://github.com/$repo/releases/download/$tag"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/$file" "$base/$file"
curl -fsSL -o "$tmp/$file.sha256" "$base/$file.sha256"
(cd "$tmp" && sha256sum -c "$file.sha256")

rm -f "vendor/$prefix-"*.tgz "vendor/$prefix-"*.sha256
mv "$tmp/$file" "$tmp/$file.sha256" vendor/
node -e '
  const fs = require("fs");
  const [name, spec] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  if (!pkg.dependencies || !(name in pkg.dependencies)) throw new Error(name + " is not a dependency");
  pkg.dependencies[name] = spec;
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
' "$npm_name" "file:vendor/$file"
echo "vendor/$file is now $repo $tag. Run pnpm install to update pnpm-lock.yaml."
