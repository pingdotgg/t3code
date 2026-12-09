#!/usr/bin/env bash
# Builds the rebranded J4 Code Android app (arm64 release APK) and signs it with the fork's key.
# Android installs an update only when it is signed with the same key as the installed app, so
# losing the keystore means every user must uninstall once.
#
# Usage: fork/build-android.sh <version> <version-code> <out-dir>
# Env:   J4_ANDROID_KEYSTORE (base64 PKCS12, alias j4code), J4_ANDROID_KEYSTORE_PASSWORD, ANDROID_HOME
set -euo pipefail

version="$1"
version_code="$2"
mkdir -p "$3"
out="$(cd "$3" && pwd)"

if [[ -z "${J4_ANDROID_KEYSTORE:-}" || -z "${J4_ANDROID_KEYSTORE_PASSWORD:-}" ]]; then
  echo "::error::J4_ANDROID_KEYSTORE and J4_ANDROID_KEYSTORE_PASSWORD are required." >&2
  exit 1
fi

# app.config.ts reads these at prebuild and again when Gradle bundles the JS.
export APP_VARIANT=production
# OTA updates would come from upstream's EAS project, not from this fork.
export T3CODE_MOBILE_UPDATES_ENABLED=0
export MOBILE_VERSION_POLICY=appVersion
export EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1 CI=1

cd "$(dirname "$0")/../apps/mobile"
vp exec expo prebuild --clean --platform android --no-install

gradle=android/app/build.gradle
grep -qE '^\s*versionCode [0-9]+' "$gradle" && grep -qE '^\s*versionName "' "$gradle" || {
  echo "::error::$gradle has no versionCode/versionName to set." >&2
  exit 1
}
# Obtainium matches versionName against the release tag; Android compares versionCode.
sed -E -i "s/^(\s*)versionCode [0-9]+/\1versionCode $version_code/; s/^(\s*)versionName \"[^\"]*\"/\1versionName \"$version\"/" "$gradle"

(cd android && ./gradlew app:assembleRelease -PreactNativeArchitectures=arm64-v8a --no-daemon)

work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-android.XXXXXX")"
trap 'rm -rf "$work"' EXIT
printf '%s' "$J4_ANDROID_KEYSTORE" | base64 --decode > "$work/release.keystore"
build_tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
apk="$out/J4-Code-$version-android-arm64.apk"
# The template signs release builds with the debug key; apksigner replaces that signature.
"$build_tools/apksigner" sign \
  --ks "$work/release.keystore" --ks-key-alias j4code \
  --ks-pass env:J4_ANDROID_KEYSTORE_PASSWORD --key-pass env:J4_ANDROID_KEYSTORE_PASSWORD \
  --out "$apk" android/app/build/outputs/apk/release/app-release.apk
"$build_tools/apksigner" verify --print-certs "$apk" | grep -E "Signer #1 certificate (DN|SHA-256)"
ls -la "$apk"
