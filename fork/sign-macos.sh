#!/usr/bin/env bash
# Re-signs a macOS release zip with the fork's self-signed certificate, drops the dmg, and
# rewrites latest-mac.yml to match. Runs on Linux with rcodesign: free macOS runners are too
# scarce to need two per release.
#
# Squirrel.Mac installs an update only when it satisfies the running app's designated
# requirement. Ad hoc signatures pin a per-build cdhash, so unsigned builds can never update.
# A fixed certificate pins its own hash instead, so every release signed with it updates the
# last one without an Apple Developer ID. Lose the certificate and installs must be replaced by hand.
#
# Usage: fork/sign-macos.sh <artifact-dir>
# Env:   J4_MACOS_CERT_P12 (base64 .p12), J4_MACOS_CERT_PASSWORD; rcodesign, zip, unzip on PATH
set -euo pipefail

dir="$(cd "$1" && pwd)"
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-sign.XXXXXX")"
trap 'rm -rf "$work"' EXIT

if [[ -z "${J4_MACOS_CERT_P12:-}" || -z "${J4_MACOS_CERT_PASSWORD:-}" ]]; then
  echo "::error::J4_MACOS_CERT_P12 and J4_MACOS_CERT_PASSWORD are required; without them macOS installs cannot auto-update." >&2
  exit 1
fi
printf '%s' "$J4_MACOS_CERT_P12" | base64 --decode > "$work/cert.p12"
printf '%s' "$J4_MACOS_CERT_PASSWORD" > "$work/cert.password"
cert_hash="$(openssl pkcs12 -legacy -in "$work/cert.p12" -passin "file:$work/cert.password" -nokeys \
  | openssl x509 -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr 'A-F' 'a-f')"

shopt -s nullglob
zips=("$dir"/*.zip)
if (( ${#zips[@]} != 1 )); then
  echo "::error::Expected one .zip in $dir." >&2
  exit 1
fi
zip="${zips[0]}"

unzip -q "$zip" -d "$work/zip"
apps=("$work"/zip/*.app)
app="${apps[0]}"
app_name="$(basename "$app")"
executable="$app/Contents/MacOS/${app_name%.app}"

rcodesign sign --p12-file "$work/cert.p12" --p12-password-file "$work/cert.password" "$app"
rcodesign verify "$executable"
# Every release must carry this exact requirement, or installed copies refuse the update.
rcodesign print-signature-info "$executable" \
  | grep -i "designated.*certificate root = H\"$cert_hash\"" >/dev/null || {
  echo "::error::$app_name is not pinned to certificate $cert_hash." >&2
  exit 1
}

rm "$zip"
(cd "$work/zip" && zip -qry -X "$zip" "$app_name")

# The dmg's app can't be re-signed off macOS, and an unsigned first install could never update,
# so Mac users install from the zip. Blockmaps describe the old bytes; updaters fall back to a
# full download without them.
rm -f "$dir"/*.dmg "$dir"/*.blockmap

sha512() { openssl dgst -sha512 -binary "$1" | base64 | tr -d '\n'; }
manifest="$dir/latest-mac.yml"
version="$(sed -n 's/^version: //p' "$manifest")"
release_date="$(sed -n 's/^releaseDate: //p' "$manifest")"
cat > "$manifest" <<EOF
version: $version
files:
  - url: $(basename "$zip")
    sha512: $(sha512 "$zip")
    size: $(stat -c %s "$zip")
path: $(basename "$zip")
sha512: $(sha512 "$zip")
releaseDate: $release_date
EOF
cat "$manifest"
