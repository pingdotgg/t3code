#!/usr/bin/env bash
# On the release runner (.github/workflows/release-mac.yml): signs the app fork/mac/build.sh built on a GitHub-hosted Mac
# with the Developer ID in the runner user's signing keychain, notarizes it with that keychain's profile invincible-notary,
# staples it and zips it into <out>. Nothing of the repository's dependencies runs here: Apple's tools and this script's
# siblings alone. The keychain is unlocked to sign and notarize, and locked straight after (and by the runner's hooks before
# and after every job). Nothing of the identity, the team or the keychain's password is printed.
# usage: fork/mac/release.sh <version> <app zip from build.sh> <out>
set -euo pipefail
VERSION=${1:?version} IN=${2:?app zip} OUT=${3:?out}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "not a version: $VERSION" >&2; exit 1; }
KC="$HOME/Library/Keychains/invincible-signing.keychain-db" PASS="$HOME/.invincible-signing/keychain-pass"
[ -f "$KC" ] && [ -f "$PASS" ] || { echo "no signing keychain for this user" >&2; exit 1; }
[ -f "$IN" ] || { echo "no app zip: $IN" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/inv-sign-XXXXXX")
lock() { security lock-keychain "$KC" || { echo "the signing keychain didn't lock" >&2; return 1; }; }
finish() { code=$?; rm -rf "$WORK"; lock || code=1; exit "$code"; }
trap finish EXIT

ditto -x -k "$IN" "$WORK/in"
APP=$(find "$WORK/in" -maxdepth 1 -name '*.app' -type d)
[ "$(printf '%s\n' "$APP" | grep -c .)" = 1 ] || { echo "not one app in $IN" >&2; exit 1; }

security unlock-keychain -p "$(cat "$PASS")" "$KC"
# Should this job die before it locks the keychain, the keychain locks itself after an idle hour and on sleep.
security set-keychain-settings -l -t 3600 "$KC"
SIGN_IDENTITY=$(security find-identity -v -p codesigning "$KC" | sed -n 's/^ *[0-9]*) [0-9A-F]\{40\} "\(Developer ID Application: .*\)"$/\1/p' | head -1)
[ -n "$SIGN_IDENTITY" ] || { echo "no Developer ID Application identity in the signing keychain" >&2; exit 1; }
export SIGN_IDENTITY
echo "signing with the keychain's Developer ID Application identity"
"$HERE/sign.sh" "$APP" > "$WORK/sign.log" 2>&1 ||
  { sed -e 's/([A-Z0-9]\{10\})/(…)/g' -e 's/[0-9A-F]\{40\}/…/g' -e 's/Developer ID Application: [^"]*/Developer ID Application: …/g' "$WORK/sign.log" >&2; exit 1; }
ditto -c -k --keepParent "$APP" "$WORK/notarize.zip"
submitted=0
xcrun notarytool submit "$WORK/notarize.zip" --keychain-profile invincible-notary --keychain "$KC" --wait --timeout 60m \
  --output-format json > "$WORK/notary.json" || submitted=$?
# The submission's id, whatever came of it and before anything else can stop the run, so it can be followed up with Apple.
field() { plutil -extract "$1" raw -o - "$WORK/notary.json" 2> /dev/null || echo "?"; }
id=$(field id) status=$(field status)
echo "notarization $id: $status"
lock
[ "$submitted" = 0 ] && [ "$status" = Accepted ] || {
  echo "not accepted: on the runner, xcrun notarytool info $id (and log $id) --keychain-profile invincible-notary --keychain $KC says why" >&2
  exit 1
}
xcrun stapler staple -q "$APP"
spctl -a -t exec "$APP" || { echo "Gatekeeper refuses the stapled app" >&2; exit 1; }
mkdir -p "$OUT"
ditto -c -k --keepParent "$APP" "$OUT/Invincible-$VERSION-arm64.zip"
echo "notarized and stapled: $OUT/Invincible-$VERSION-arm64.zip"
