#!/usr/bin/env bash
# Builds the macOS desktop app of this fork, signs it with a personal identity and publishes it
# as a prerelease on kargnas/t3code, which the fork's builds use as their update feed.
# Usage: scripts/fork-release-desktop.sh <version> "<codesign identity>" [--no-publish]
set -euo pipefail

version=$1
identity=$2
publish=${3:-}
repo=kargnas/t3code
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/t3-fork-release.XXXXXX")
out="$work/out"
name="T3-Code-$version-arm64"

[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]] || { echo "version must look like 0.1.17-nightly.20261214.9002" >&2; exit 1; }
[[ -z $(git -C "$root" status --porcelain) ]] || { echo "commit your changes first" >&2; exit 1; }

env -u GITHUB_REPOSITORY -u CSC_LINK -u CSC_KEY_PASSWORD T3CODE_DESKTOP_UPDATE_REPOSITORY=$repo \
  node "$root/scripts/build-desktop-artifact.ts" --platform mac --arch arm64 \
  --build-version "$version" --output-dir "$out"

ditto -x -k "$out/$name.zip" "$work/app"
app="$work/app/T3 Code (Nightly).app"
grep -q "owner: kargnas" "$app/Contents/Resources/app-update.yml"

# Squirrel.Mac installs an update only when it satisfies the running app's designated
# requirement, so every release must be signed with the same identity (ad-hoc never matches).
cat > "$work/entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <key>com.apple.security.automation.apple-events</key><true/>
  <key>com.apple.security.device.camera</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
PLIST
codesign --force --deep --options runtime --entitlements "$work/entitlements.plist" --sign "$identity" "$app"
codesign --verify --deep --strict "$app"

rm -f "$out/$name.zip" "$out"/*.blockmap "$out/$name.dmg"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/$name.zip"
sha512=$(openssl dgst -sha512 -binary "$out/$name.zip" | base64)
size=$(stat -f %z "$out/$name.zip")
cat > "$out/nightly-mac.yml" <<YML
version: $version
files:
  - url: $name.zip
    sha512: $sha512
    size: $size
path: $name.zip
sha512: $sha512
releaseDate: '$(date -u +%Y-%m-%dT%H:%M:%S.000Z)'
YML

echo "built $out/$name.zip"
if [[ $publish != --no-publish ]]; then
  commit=$(git -C "$root" rev-parse HEAD)
  gh release create "v$version" "$out/$name.zip" "$out/nightly-mac.yml" --repo "$repo" \
    --prerelease --target "$commit" --title "T3 Code (fork) $version" \
    --notes "Fork desktop build from $commit. Installed fork builds update from these releases."
fi
