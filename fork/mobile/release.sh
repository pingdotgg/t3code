#!/usr/bin/env bash
# Releases the phone app of main's head, from a checkout of it on this Mac (the owner's MacBook, which holds the keys):
# - ios: the iPhone app to TestFlight (App Store Connect's "Invincible Bot", sh.invincible.bot). Made, then archived and
#   signed on the Mac mini (fork/mobile/mini-build.sh), the App Store Connect key going over ssh's stdin for the signing step
#   alone; here signed for the App Store, checked against what was archived (fork/mobile/entitlements.mjs), and uploaded.
# - android: an arm64 APK built on the mini, signed here with the existing Invincible app's release key (whose certificate
#   it must carry, so it installs over that app), checked, and published as a pre-release of amiriteorg/invincible once the
#   copy GitHub serves matches (a draft until then).
# Keys stay on this Mac: App Store Connect's in the login keychain (asc-api-key, asc-api-key-id, asc-api-issuer; account
# wckdboy), Android's at ~/Library/Application Support/Invincible/android/release.p12 with its password in the keychain
# (invincible-android-release; account invincible). Nothing secret is printed. A build is numbered by the UTC minute.
# usage: INVAPP_MINI=<user@host> fork/mobile/release.sh ios|android
set -euo pipefail
umask 077
WHAT=${1:-}
case $WHAT in ios | android) ;; *) echo "usage: INVAPP_MINI=<user@host> release.sh ios|android" >&2; exit 1 ;; esac
MINI=${INVAPP_MINI:?the Mac mini, user@host}
# The existing Android app's release certificate (SHA-256): a build signed with any other doesn't install over it.
ANDROID_CERT=195ea4ab1e0e52b7a04c01c87a5f338d7c596534e4982a6be52ca1d5e64e05a6
cd "$(dirname "$0")/../.."
[ -z "$(git status --porcelain)" ] || { echo "the tree isn't clean" >&2; exit 1; }
SHA=$(git rev-parse HEAD)
REMOTE=${INVAPP_MAIN_REMOTE:-https://github.com/amiriteorg/invincible.git}
MAIN=$(git ls-remote "$REMOTE" refs/heads/main | cut -f1)
[ "$SHA" = "$MAIN" ] || { echo "a release is of main's head (${MAIN:-unknown}), from a checkout of it; this is $SHA" >&2; exit 1; }
BUILD=$(date -u +%Y%m%d%H%M)
COPY=phone-${SHA:0:12}-$BUILD
# The release's tag is named by the minute; one there already is another's, and gh would publish on it whatever --target
# says. Refused before anything is built.
if [ "$WHAT" = android ] && [ -n "$(git ls-remote --tags "$REMOTE" "refs/tags/android-$BUILD")" ]; then
  echo "the tag android-$BUILD is there already: another release's" >&2
  exit 1
fi
# This run's own folder, named as its copy on the mini is: two runs never share one.
OUT=${INVAPP_PHONE_OUT:-$HOME/Library/Caches/invincible-phone}/$COPY
mkdir -p "$(dirname "$OUT")"
mkdir "$OUT" || { echo "$OUT is there already: another run's" >&2; exit 1; }
W=work/invapp-desk.noindex
ssh() { command ssh -o BatchMode=yes -o ServerAliveInterval=30 "$@"; }
# Not while a build of the copy, or anything it started, still runs there: one ssh lost isn't the build stopped.
tidy() { ssh "$MINI" "bash -s -- $COPY" < fork/mobile/mini-tidy.sh; }
# A run that fails removes the copy it made on the mini (its logs, out/<copy>-*.log, stay) and this Mac's key folder.
KEYDIR="" COPIED="" SENDING=""
cleanup() {
  local code=$?
  [ -z "$KEYDIR" ] || rm -rf "$KEYDIR" || echo "the local key folder $KEYDIR is still there: remove it" >&2
  # Failed while sending to Apple or GitHub, whose side may have it: what to look at before a run again.
  [ "$code" = 0 ] || [ -z "$SENDING" ] || echo "stopped while $SENDING: check it there before running again" >&2
  if [ "$code" != 0 ] && [ -n "$COPIED" ]; then tidy || echo "the copy $COPY stays on the mini" >&2; fi
  exit "$code"
}
trap cleanup EXIT
echo "$WHAT $BUILD of ${SHA:0:12}: a copy to the mini"
# mkdir fails on a copy that is there already, which is then another run's, not this one's to remove.
ssh "$MINI" "mkdir $W/$COPY" < /dev/null
COPIED=1
git archive --format=tar "$SHA" -- . ':!.repos' | ssh "$MINI" "tar -x -C $W/$COPY"
build="bash $W/$COPY/fork/mobile/mini-build.sh $COPY $BUILD"

if [ "$WHAT" = ios ]; then
  kc() { security find-generic-password -s "$1" -a wckdboy -w; }
  # The key stays in this process until the export needs a file of it, and that file goes once the upload is done.
  KEY=$(kc asc-api-key | python3 -I -c '
import re, sys
body = sys.stdin.read().strip()
if not re.fullmatch(r"[A-Za-z0-9+/=]{100,}", body): sys.exit("the keychain holds no App Store Connect key")
print("-----BEGIN PRIVATE KEY-----", *[body[i:i + 64] for i in range(0, len(body), 64)], "-----END PRIVATE KEY-----", sep="\n")
')
  ASC_KEY_ID=$(kc asc-api-key-id) ASC_ISSUER_ID=$(kc asc-api-issuer)
  ssh "$MINI" "$build ios-prepare" < /dev/null
  printf 'ASC_KEY_ID=%s\nASC_ISSUER_ID=%s\n%s\n' "$ASC_KEY_ID" "$ASC_ISSUER_ID" "$KEY" | ssh "$MINI" "$build ios"
  ssh "$MINI" "tar -C $W/out -cf - $COPY.xcarchive" | tar -x -C "$OUT"
  ARCHIVE=$OUT/$COPY.xcarchive APP=$OUT/$COPY.xcarchive/Products/Applications/Invincible.app
  TEAM=$(codesign -d --entitlements - --xml "$APP" 2>/dev/null | plutil -convert json -o - - |
    python3 -I -c 'import json, sys; print(json.load(sys.stdin)["com.apple.developer.team-identifier"])')
  [[ $TEAM =~ ^[A-Z0-9]{10}$ ]] || { echo "the archive carries no team: was it signed?" >&2; exit 1; }
  export_as() { # <destination: export> <folder>
    plutil -create xml1 "$2.plist"
    plutil -insert method -string app-store-connect "$2.plist"
    plutil -insert destination -string "$1" "$2.plist"
    plutil -insert teamID -string "$TEAM" "$2.plist"
    plutil -insert signingStyle -string automatic "$2.plist"
    plutil -insert uploadSymbols -bool YES "$2.plist"
    plutil -insert manageAppVersionAndBuildNumber -bool NO "$2.plist"
    xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$2.plist" -exportPath "$2" -allowProvisioningUpdates \
      -authenticationKeyPath "$KEYDIR/AuthKey.p8" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" > "$2.log" 2>&1 ||
      { grep -E "error:|EXPORT FAILED" "$2.log" | sed -E 's/\b[A-Z0-9]{10}\b/<id>/g' | head -20; return 1; }
  }
  echo "signing for the App Store, to check it"
  KEYDIR=$(mktemp -d)
  printf '%s\n' "$KEY" > "$KEYDIR/AuthKey.p8"
  unset KEY
  export_as export "$OUT/check"
  # One command a line: set -e stops at a failure only where it isn't on the left of && or ||.
  rm -rf "$OUT/ipa"
  mkdir "$OUT/ipa"
  ditto -x -k "$OUT"/check/*.ipa "$OUT/ipa"
  node fork/mobile/entitlements.mjs "$APP" "$OUT/ipa/Payload/Invincible.app"
  # Nothing of T3's name, marks or images in what is uploaded (fork/mobile/check-bundle.mjs).
  node fork/mobile/check-bundle.mjs "$OUT/ipa/Payload/Invincible.app"
  # The IPA just checked is the one uploaded.
  echo "uploading build $BUILD"
  SENDING="uploading build $BUILD to App Store Connect (TestFlight, sh.invincible.bot)"
  xcrun altool --upload-app -f "$(ls "$OUT"/check/*.ipa)" -t ios --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" \
    --p8-file-path "$KEYDIR/AuthKey.p8" > "$OUT/upload.log" 2>&1 ||
    { grep -iE "error|fail" "$OUT/upload.log" | sed -E 's/\b[A-Z0-9]{10}\b/<id>/g' | head -10; exit 1; }
  SENDING=""
  # Uploaded: a key folder that won't go is no failure of the release (the exit handler tries again, and says so).
  if rm -rf "$KEYDIR"; then KEYDIR=""; else echo "the local key folder $KEYDIR is still there: remove it" >&2; fi
  # Uploaded: a copy that won't go is no failure of the release.
  tidy || echo "the copy $COPY stays on the mini" >&2
  echo "uploaded: sh.invincible.bot build $BUILD of ${SHA:0:12}. App Store Connect processes it (minutes), then TestFlight offers it."
else
  ssh "$MINI" "$build android" < /dev/null
  scp -q -o BatchMode=yes "$MINI:$W/out/$COPY-arm64-unsigned.apk" "$OUT/unsigned.apk"
  TOOLS=$(ls -d "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/build-tools/* | sort -V | tail -1)
  APK=$OUT/Invincible-$BUILD.apk KS="$HOME/Library/Application Support/Invincible/android/release.p12"
  INV_KS_PASS=$(security find-generic-password -s invincible-android-release -a invincible -w) "$TOOLS/apksigner" sign \
    --ks "$KS" --ks-type PKCS12 --ks-key-alias invincible --ks-pass env:INV_KS_PASS --key-pass env:INV_KS_PASS --out "$APK" "$OUT/unsigned.apk"
  "$TOOLS/apksigner" verify "$APK"
  # Every signer's certificate, once each: one, the existing app's.
  cert=$("$TOOLS/apksigner" verify --print-certs "$APK" | fork/mobile/apk-certs.sh)
  [ "$cert" = "$ANDROID_CERT" ] || { echo "signed with another key than the existing app's: it wouldn't install over it" >&2; exit 1; }
  badging=$("$TOOLS/aapt2" dump badging "$APK")
  code=$(sed -n "s/^package: name='sh.invincible.bot' versionCode='\([0-9]*\)'.*/\1/p" <<< "$badging")
  version=$(sed -n "s/.* versionName='\([^']*\)'.*/\1/p" <<< "$badging" | head -1)
  min=$(sed -n "s/^minSdkVersion:'\([0-9]*\)'/\1/p" <<< "$badging")
  [ -n "$code" ] || { echo "the APK isn't sh.invincible.bot" >&2; exit 1; }
  # Nothing of T3's name, marks or images in what is published (fork/mobile/check-bundle.mjs). An APK's file names can
  # differ only in case, which this Mac's disk can't keep apart: -o keeps one of each, the bundles among them.
  rm -rf "$OUT/apk"
  mkdir "$OUT/apk"
  (cd "$OUT/apk" && unzip -qo "$APK")
  node fork/mobile/check-bundle.mjs "$OUT/apk"
  hash=$(shasum -a 256 "$APK" | cut -d' ' -f1)
  cat > "$OUT/notes.md" <<NOTES
Invincible for Android, built from main \`${SHA:0:12}\`.

- Installs over the existing Invincible app as an update: same app id (\`sh.invincible.bot\`) and signing key (certificate SHA-256 \`${ANDROID_CERT:0:8}…${ANDROID_CERT: -4}\`).
- Version $version (build $BUILD, version code $code), for 64-bit ARM phones (arm64-v8a), minimum SDK $min.
- SHA-256 of the APK: \`$hash\`

To install: download \`Invincible-$BUILD.apk\` on the phone and open it (allow installs from your browser if Android asks).
NOTES
  # A draft until the copy GitHub serves is the one signed here.
  SENDING="publishing android-$BUILD on GitHub (it may be there as a draft)"
  gh release create "android-$BUILD" -R amiriteorg/invincible --target "$SHA" --title "Invincible for Android $BUILD" \
    --notes-file "$OUT/notes.md" --prerelease --draft "$APK"
  gh release download "android-$BUILD" -R amiriteorg/invincible -D "$OUT/check" --clobber
  [ "$(shasum -a 256 "$OUT/check/Invincible-$BUILD.apk" | cut -d' ' -f1)" = "$hash" ] ||
    { echo "GitHub's copy differs from the APK signed here: the draft android-$BUILD stays unpublished" >&2; exit 1; }
  gh release edit "android-$BUILD" -R amiriteorg/invincible --draft=false > /dev/null
  tagged=$(gh api "repos/amiriteorg/invincible/git/ref/tags/android-$BUILD" --jq .object.sha) || tagged=""
  if [ "$tagged" != "$SHA" ]; then
    if gh release edit "android-$BUILD" -R amiriteorg/invincible --draft=true > /dev/null; then
      echo "android-$BUILD's tag is ${tagged:-unknown}, not $SHA: the release is a draft again" >&2
    else
      echo "android-$BUILD's tag is ${tagged:-unknown}, not $SHA, and it couldn't be made a draft again: it may be public, check it now" >&2
    fi
    exit 1
  fi
  SENDING=""
  # Published: a copy that won't go is no failure of the release.
  tidy || echo "the copy $COPY stays on the mini" >&2
  echo "published android-$BUILD ($version, code $code); its copy on GitHub matches"
fi
