# Sourced by check-vendor-releases.sh and vendor-release.sh.
# The packages Orca bundles from vendor/: short name (key in release-train.json),
# npm name, tarball prefix, GitHub repo.
VENDOR_PACKAGES=(
  "seal seal-gate seal-gate rfcclub/seal"
  "hammerhead @gotako/hammerhead-debug gotako-hammerhead-debug rfcclub/hammerhead"
  "pilotfish @gotako/pilotfish gotako-pilotfish rfcclub/pilotfish"
)

# train_tag <short>: the release tag release-train.json names for a package.
train_tag() { jq -er --arg k "$1" '.[$k] // empty' release-train.json; }
