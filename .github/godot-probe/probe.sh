#!/usr/bin/env bash
# Temporary: learns the Godot and GUT release layout and GUT's JUnit output on CI. Removed before merge.
set -u
work=$(mktemp -d)
cd "$work"
gtag=$(gh release view --repo godotengine/godot --json tagName --jq .tagName)
echo "godot tag: $gtag"
gh release view "$gtag" --repo godotengine/godot --json assets --jq '.assets[].name' | grep -E 'linux|SUMS' 
gh release download "$gtag" --repo godotengine/godot --pattern "Godot_v*_linux.x86_64.zip" --pattern "SHA512-SUMS.txt"
ls -la
grep linux.x86_64.zip SHA512-SUMS.txt
sha512sum Godot_v*_linux.x86_64.zip
sha256sum Godot_v*_linux.x86_64.zip
unzip -q Godot_v*_linux.x86_64.zip -d godot
ls -la godot
G=$(ls "$work"/godot/Godot_v*_linux.x86_64)
"$G" --version
utag=$(gh release view --repo bitwes/Gut --json tagName --jq .tagName)
echo "gut tag: $utag"
gh release view "$utag" --repo bitwes/Gut --json assets,tarballUrl,zipballUrl --jq '.'
curl -fsSL -o gut.tar.gz "https://github.com/bitwes/Gut/archive/refs/tags/$utag.tar.gz"
sha256sum gut.tar.gz
mkdir gut && tar -xzf gut.tar.gz -C gut --strip-components=1
ls gut gut/addons/gut | head -80
cp -r "$GITHUB_WORKSPACE/.github/godot-probe/proj" proj
cp -r gut/addons proj/addons
export HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config" XDG_DATA_HOME="$work/home/.local/share" XDG_CACHE_HOME="$work/home/.cache"
mkdir -p "$HOME"
echo "== import"
timeout 300 "$G" --headless --path proj --import; echo "import exit=$?"
ls -la proj proj/.godot | head -40
run() {
  echo "==== run $1"
  rm -f "$work/r.xml"
  timeout 300 "$G" --headless --path proj -s res://addons/gut/gut_cmdln.gd "-gtest=$1" "-gjunit_xml_file=$work/r.xml" -gexit -gconfig= > "$work/out.txt" 2>&1
  echo "exit=$?"
  tail -c 6000 "$work/out.txt"
  echo "---- xml"
  cat "$work/r.xml" 2>/dev/null || echo "(no xml)"
}
run res://test/test_mixed.gd
run res://test/test_setup_error.gd
echo "== junit exporter"; cat proj/addons/gut/junit_xml_export.gd
echo "== failing text"; grep -n "failing\|Unexpected Errors" -r proj/addons/gut/*.gd | head -60
echo "== gut_cmdln help"
timeout 120 "$G" --headless --path proj -s res://addons/gut/gut_cmdln.gd -gh 2>&1 | sed -n 1,400p
exit 1
