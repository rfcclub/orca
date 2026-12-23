#!/usr/bin/env bash
# Verify this actual outgoing tarball, then install it into a fresh scratch tree.
# Do not rely on tar(1) extraction, npm pack dry-run or the existing node_modules.
set -euo pipefail
[ "$#" = 1 ] || { echo "usage: $0 ORCA.tgz" >&2; exit 2; }
source_root=$(cd "$(dirname "$0")/.." && pwd -P)
archive="$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")"
python3 "$source_root/scripts/check-packed-bundles.py" "$source_root" "$archive"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Never run lifecycle scripts in this verification, including dependency scripts.
npm --version
(cd "$tmp" && npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund --package-lock=false "$archive")
python3 "$source_root/scripts/check-packed-bundles.py" "$source_root" "$archive" "$tmp/node_modules/@gotako/orca"
