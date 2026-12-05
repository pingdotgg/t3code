#!/usr/bin/env bash
# Runs on the Mac mini, from a copy of a commit in ~/work/invapp-desk.noindex/<copy> (not a git checkout: fork/mobile/prepare.mjs
# rewrites upstream's files in it), at low priority and only in the gaps between CI's iPhone jobs. fork/mobile/release.sh
# sends the copy and runs this.
# - ios-prepare: installs, puts the fork's config in, and makes the iPhone project. No key is here for any of it.
# - ios: archives that project, signed with the Apple Development identity in this user's keychain invincible-ios (its
#   password in ~/.invincible-ios/keychain-pass). Automatic signing asks App Store Connect for profiles, so it needs that
#   account's key: two lines, ASC_KEY_ID= and ASC_ISSUER_ID=, then the key, on stdin. The key is in a private folder for this
#   step alone, removed on exit; the keychain is unlocked just before signing and locked again however the step ends (the
#   step fails if it won't lock); one signing step runs at a time. The team is the certificate's.
# - android: an arm64 APK, signed with React Native's debug key (fork/mobile/release.sh signs it with the app's own).
# Out: ~/work/invapp-desk.noindex/out/<copy>.xcarchive or <copy>-arm64-unsigned.apk
# usage: mini-build.sh <copy> <build yyyymmddHHMM> ios-prepare|ios|android
set -euo pipefail
umask 077
COPY=${1:-} BUILD=${2:-} WHAT=${3:-}
[[ $COPY =~ ^phone-[0-9a-f]{12}-[0-9]{12}$ ]] || { echo "not a copy's name: $COPY" >&2; exit 1; }
[[ $BUILD =~ ^[0-9]{12}$ ]] || { echo "a build is the UTC minute, yyyymmddHHMM: $BUILD" >&2; exit 1; }
case $WHAT in ios-prepare | ios | android) ;; *) echo "ios-prepare, ios or android, not '$WHAT'" >&2; exit 1 ;; esac
W=$HOME/work/invapp-desk.noindex
C=$W/$COPY OUT=$W/out
KC=$HOME/Library/Keychains/invincible-ios.keychain-db PASS=$HOME/.invincible-ios/keychain-pass
LOCK=$W/tmp/ios-signing.lock
mkdir -p "$W/tmp" "$OUT"

if [ "$WHAT" = ios ]; then
  [ -f "$KC" ] && [ -f "$PASS" ] || { echo "no iOS keychain for this user (FORK.md, The phone apps)" >&2; exit 1; }
  # One signing step at a time (another's exit would lock the keychain under this one). The lock is held in this process
  # and everything it starts (signing-lock.pl), so it lasts while any part of the step runs and goes with the last of it.
  if [ -z "${INVAPP_SIGNING_LOCKED:-}" ]; then
    code=0
    INVAPP_SIGNING_LOCKED=1 perl "$(dirname "$0")/signing-lock.pl" "$LOCK" bash "$0" "$@" || code=$?
    [ "$code" != 75 ] || echo "another iPhone build is signing ($LOCK)" >&2
    exit "$code"
  fi
  # Holding the lock, no other step is signing: key folders here are a killed step's.
  rm -rf "$W"/tmp/asc.*
  KEYDIR=""
  release() {
    local code=$?
    [ -z "$KEYDIR" ] || rm -rf "$KEYDIR"
    security lock-keychain "$KC" || { echo "the iOS keychain did not lock: this step fails" >&2; code=1; }
    exit "$code"
  }
  trap release EXIT
  # The key first, while ssh's stdin is still there; it stays in this process until just before signing (a wait for a gap
  # can be long), and only then goes in a file.
  IFS= read -r one || true
  IFS= read -r two || true
  [[ $one =~ ^ASC_KEY_ID=[A-Z0-9]{10}$ && $two =~ ^ASC_ISSUER_ID=[0-9a-f-]{36}$ ]] || { echo "no App Store Connect ids on stdin" >&2; exit 1; }
  ASC_KEY_ID=${one#*=} ASC_ISSUER_ID=${two#*=}
  KEY=$(cat)
  [[ $KEY == *"BEGIN PRIVATE KEY"* ]] || { echo "no App Store Connect key on stdin" >&2; exit 1; }
fi

export PATH=$W/tools/node/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
export CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off TMPDIR=$W/tmp npm_config_store_dir=$W/cache/pnpm COPYFILE_DISABLE=1
export EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1 APP_VARIANT=production INVINCIBLE_BUILD=$BUILD
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ANDROID_HOME=$HOME/Library/Android/sdk
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
gate() { # waits for a gap: no xcodebuild and a load under 60
  for _ in $(seq 1 720); do
    n=$(ps -axo comm | grep -cE 'xcodebuild$' || true) l=$(sysctl -n vm.loadavg | awk '{print int($2)}')
    [ "$n" = 0 ] && [ "$l" -lt 60 ] && { echo "$(date -u +%T) gap: load $l, $1"; return 0; }
    sleep 10
  done
  echo "no gap for: $1" >&2
  return 1
}
cd "$C"
[ ! -e .git ] || { echo "a copy, not a git checkout: its files are rewritten" >&2; exit 1; }
log=$OUT/$COPY-$WHAT.log

if [ "$WHAT" = ios ]; then
  [ -d apps/mobile/ios/Invincible.xcworkspace ] || { echo "the iPhone project isn't made: run ios-prepare first" >&2; exit 1; }
  TEAM=$(security find-certificate -c "Apple Development" -p "$KC" | openssl x509 -noout -subject -nameopt multiline | sed -n 's/^ *organizationalUnitName *= *//p' | head -1)
  [[ $TEAM =~ ^[A-Z0-9]{10}$ ]] || { echo "no Apple Development certificate with a team in the iOS keychain" >&2; exit 1; }
  cd apps/mobile
  gate archive
  KEYDIR=$(mktemp -d "$W/tmp/asc.XXXXXX")
  printf '%s\n' "$KEY" > "$KEYDIR/AuthKey.p8"
  unset KEY
  # Unlocked only now: the wait for a gap can outlast the keychain's idle hour.
  security unlock-keychain -p "$(cat "$PASS")" "$KC"
  echo "$(date -u +%T) archive, signed"
  nice -n 10 xcodebuild -workspace ios/Invincible.xcworkspace -scheme Invincible -configuration Release -destination generic/platform=iOS \
    -archivePath "$OUT/$COPY.xcarchive" -derivedDataPath "$W/dd-phone" \
    DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic OTHER_CODE_SIGN_FLAGS="--keychain $KC" \
    -allowProvisioningUpdates -authenticationKeyPath "$KEYDIR/AuthKey.p8" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
    archive > "$log" 2>&1 || { grep -E "error:|\*\* ARCHIVE" "$log" | sed -E 's/\b[A-Z0-9]{10}\b/<id>/g' | head -20; exit 1; }
  echo "$(date -u +%T) archived: out/$COPY.xcarchive"
  exit 0
fi

[ -d node_modules/.pnpm ] || { gate install; nice -n 10 pnpm install --frozen-lockfile --network-concurrency 8 --filter '@t3tools/mobile...' --filter '@t3tools/monorepo' 2>&1 | tail -3; }
grep -q 'withFork' apps/mobile/app.config.ts || node fork/mobile/prepare.mjs
cd apps/mobile
if [ "$WHAT" = ios-prepare ]; then
  echo "$(date -u +%T) prebuild ios, build $BUILD"
  gate prebuild; nice -n 10 npx expo prebuild --clean --platform ios > "$log" 2>&1 || { tail -20 "$log"; exit 1; }
  echo "$(date -u +%T) the iPhone project is made"
else
  echo "$(date -u +%T) prebuild android, build $BUILD"
  nice -n 10 npx expo prebuild --clean --platform android > "$log" 2>&1 || { tail -20 "$log"; exit 1; }
  echo "$(date -u +%T) gradle, arm64-v8a"
  gate gradle
  (cd android && nice -n 10 ./gradlew --no-daemon -PreactNativeArchitectures=arm64-v8a assembleRelease >> "$log" 2>&1) ||
    { grep -E "FAILURE|What went wrong" -A6 "$log" | head -30; exit 1; }
  cp android/app/build/outputs/apk/release/app-release.apk "$OUT/$COPY-arm64-unsigned.apk"
  echo "$(date -u +%T) built: out/$COPY-arm64-unsigned.apk"
fi
