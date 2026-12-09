#!/usr/bin/env bash
# Re-signs a macOS release (zip + dmg) with the fork's self-signed certificate and rewrites
# latest-mac.yml to match.
#
# Squirrel.Mac installs an update only when it satisfies the running app's designated
# requirement. Ad hoc signatures pin a per-build cdhash, so unsigned builds can never update.
# A fixed certificate pins its own hash instead, so every release signed with it updates the
# last one without an Apple Developer ID. Lose the certificate and installs must be replaced by hand.
#
# Usage: fork/sign-macos.sh <artifact-dir>
# Env:   J4_MACOS_CERT_P12 (base64 .p12), J4_MACOS_CERT_PASSWORD
set -euo pipefail

dir="$(cd "$1" && pwd)"
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-sign.XXXXXX")"
keychain="$work/signing.keychain-db"
keychain_password="$(uuidgen)"

if [[ -z "${J4_MACOS_CERT_P12:-}" || -z "${J4_MACOS_CERT_PASSWORD:-}" ]]; then
  echo "::error::J4_MACOS_CERT_P12 and J4_MACOS_CERT_PASSWORD are required; without them macOS installs cannot auto-update." >&2
  exit 1
fi

security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
printf '%s' "$J4_MACOS_CERT_P12" | base64 --decode > "$work/cert.p12"
security import "$work/cert.p12" -k "$keychain" -P "$J4_MACOS_CERT_PASSWORD" -T /usr/bin/codesign
rm "$work/cert.p12"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
# Self-signed, so find-identity marks it untrusted; codesign signs with it by hash all the same.
identity="$(security find-identity -p codesigning "$keychain" | awk '/\)/ && $2 ~ /^[0-9A-F]{40}$/ { print $2; exit }')"
if [[ -z "$identity" ]]; then
  echo "::error::No code signing identity in J4_MACOS_CERT_P12." >&2
  exit 1
fi
trap 'security delete-keychain "$keychain" >/dev/null 2>&1 || true' EXIT

sign_app() {
  codesign --force --deep --sign "$identity" --keychain "$keychain" "$1"
  codesign --verify --deep --strict "$1"
  # Every release must carry this exact requirement, or installed copies refuse the update.
  codesign -d -r- "$1" 2>&1 | grep -i "certificate leaf = H\"$identity\"" >/dev/null || {
    echo "::error::$1 is not pinned to certificate $identity." >&2
    exit 1
  }
}

shopt -s nullglob
zips=("$dir"/*.zip)
dmgs=("$dir"/*.dmg)
if (( ${#zips[@]} != 1 || ${#dmgs[@]} != 1 )); then
  echo "::error::Expected one .zip and one .dmg in $dir." >&2
  exit 1
fi
zip="${zips[0]}"
dmg="${dmgs[0]}"

# The zip is what installed apps download; re-sign its app and re-pack it the way electron-builder does.
ditto -x -k "$zip" "$work/zip"
app="$(ls -d "$work"/zip/*.app)"
sign_app "$app"
rm "$zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"

# The dmg is the first install, so its app must carry the same signature. Swap the app in place
# to keep the installer layout and background.
format="$(hdiutil imageinfo "$dmg" | awk -F': ' '/^Format:/ { print $2; exit }')"
hdiutil convert "$dmg" -format UDRW -o "$work/rw.dmg" >/dev/null
hdiutil resize -size "$(( $(stat -f %z "$work/rw.dmg") / 1048576 + 1024 ))m" "$work/rw.dmg"
mount="$work/mount"
mkdir "$mount"
hdiutil attach -nobrowse -noverify -noautoopen -mountpoint "$mount" "$work/rw.dmg" >/dev/null
app_name="$(basename "$app")"
rm -rf "${mount:?}/$app_name"
ditto "$app" "$mount/$app_name"
codesign --verify --deep --strict "$mount/$app_name"
hdiutil detach "$mount" >/dev/null
rm "$dmg"
hdiutil convert "$work/rw.dmg" -format "${format:-UDZO}" -o "$dmg" >/dev/null

# The blockmaps describe the old bytes; without them updaters fall back to a full download.
rm -f "$dir"/*.blockmap

sha512() { openssl dgst -sha512 -binary "$1" | base64 | tr -d '\n'; }
size() { stat -f %z "$1"; }
manifest="$dir/latest-mac.yml"
version="$(sed -n 's/^version: //p' "$manifest")"
release_date="$(sed -n 's/^releaseDate: //p' "$manifest")"
cat > "$manifest" <<EOF
version: $version
files:
  - url: $(basename "$zip")
    sha512: $(sha512 "$zip")
    size: $(size "$zip")
  - url: $(basename "$dmg")
    sha512: $(sha512 "$dmg")
    size: $(size "$dmg")
path: $(basename "$zip")
sha512: $(sha512 "$zip")
releaseDate: $release_date
EOF
cat "$manifest"
