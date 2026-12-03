#!/usr/bin/env bash
# The Mac app of a tagged commit, on the release runner (.github/workflows/release-mac.yml): built in a copy of the commit
# with the fork's icons and words and no update feed, signed with the Developer ID in the runner user's signing keychain,
# notarized with that keychain's profile invincible-notary, stapled, and zipped into <out>. Nothing of the identity, the
# team or the keychain's password is printed. usage: fork/mac/release.sh <version> <out>
set -euo pipefail
VERSION=${1:?version} OUT=${2:?out}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "not a version: $VERSION" >&2; exit 1; }
KC="$HOME/Library/Keychains/invincible-signing.keychain-db" PASS="$HOME/.invincible-signing/keychain-pass"
[ -f "$KC" ] && [ -f "$PASS" ] || { echo "no signing keychain for this user" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
COPY=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/inv-mac-XXXXXX")
finish() { security lock-keychain "$KC" 2> /dev/null || true; rm -rf "$COPY"; }
trap finish EXIT

# No update feed: upstream's packaging takes GITHUB_REPOSITORY as where updates come from.
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
export CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off CSC_IDENTITY_AUTO_DISCOVERY=false COPYFILE_DISABLE=1 CARGO_BUILD_JOBS=4
git -C "$ROOT" archive HEAD | tar -x -C "$COPY"
cd "$COPY"
nice -n 10 vp install --filter 't3...' --filter '@t3tools/web...' --filter '@t3tools/desktop...' --filter '@t3tools/monorepo' --filter '@t3tools/scripts'
node fork/icons.mjs
# Run unbundled, so reworded here: the packaging and the server cache it prepares, which runs the built server.
node fork/reword.mjs scripts/build-desktop-artifact.ts scripts/prepare-server-compile-cache.cjs
nice -n 10 cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
nice -n 10 node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --build-version "$VERSION"
node fork/check-dist.mjs apps/server/dist apps/desktop/dist-electron
APP=$(find release -maxdepth 3 -name '*.app' -type d -prune | head -1)
[ -n "$APP" ] || { echo "no app in release/" >&2; exit 1; }

security unlock-keychain -p "$(cat "$PASS")" "$KC"
SIGN_IDENTITY=$(security find-identity -v -p codesigning "$KC" | sed -n 's/^ *[0-9]*) [0-9A-F]\{40\} "\(Developer ID Application: .*\)"$/\1/p' | head -1)
[ -n "$SIGN_IDENTITY" ] || { echo "no Developer ID Application identity in the signing keychain" >&2; exit 1; }
export SIGN_IDENTITY
echo "signing with the keychain's Developer ID Application identity"
fork/mac/sign.sh "$APP" > "$COPY/sign.log" 2>&1 ||
  { sed -e 's/([A-Z0-9]\{10\})/(…)/g' -e 's/[0-9A-F]\{40\}/…/g' -e 's/Developer ID Application: [^"]*/Developer ID Application: …/g' "$COPY/sign.log" >&2; exit 1; }
ditto -c -k --keepParent "$APP" "$COPY/notarize.zip"
xcrun notarytool submit "$COPY/notarize.zip" --keychain-profile invincible-notary --keychain "$KC" --wait --timeout 60m \
  --output-format json > "$COPY/notary.json"
status=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).status' "$COPY/notary.json")
echo "notarization: $status"
[ "$status" = Accepted ] || { echo "Apple didn't accept it: xcrun notarytool log <id> --keychain-profile invincible-notary on the runner says why" >&2; exit 1; }
xcrun stapler staple -q "$APP"
spctl -a -t exec "$APP" || { echo "Gatekeeper refuses the stapled app" >&2; exit 1; }
mkdir -p "$OUT"
ditto -c -k --keepParent "$APP" "$OUT/Invincible-$VERSION-arm64.zip"
echo "notarized and stapled: $OUT/Invincible-$VERSION-arm64.zip"
