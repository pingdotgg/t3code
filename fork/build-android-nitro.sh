#!/usr/bin/env bash
# Builds the rebranded J4 Code Nitro Android app (apps/mobile-nitro, arm64 release APK) and signs
# it with the fork's key, like build-android.sh does for J4 Code. Same key, different
# applicationId, so the two apps install side by side.
#
# Usage: fork/build-android-nitro.sh <version> <version-code> <out-dir>
# Env:   J4_ANDROID_KEYSTORE (base64 PKCS12, alias j4code), J4_ANDROID_KEYSTORE_PASSWORD, ANDROID_HOME
#        Bun on PATH (Nitro's CLI and bundler run on it).
set -euo pipefail

version="$1"
version_code="$2"
mkdir -p "$3"
out="$(cd "$3" && pwd)"

if [[ -z "${J4_ANDROID_KEYSTORE:-}" || -z "${J4_ANDROID_KEYSTORE_PASSWORD:-}" ]]; then
  echo "::error::J4_ANDROID_KEYSTORE and J4_ANDROID_KEYSTORE_PASSWORD are required." >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
vp run --filter @t3tools/mobile-nitro prepare:native
cd apps/mobile-nitro

gradle=android/app/build.gradle.kts
grep -qE '^\s*versionCode = [0-9]+' "$gradle" && grep -qE '^\s*versionName = "' "$gradle" || {
  echo "::error::$gradle has no versionCode/versionName to set." >&2
  exit 1
}
# Obtainium matches versionName against the release tag; Android compares versionCode.
sed -E -i "s/^(\s*)versionCode = [0-9]+/\1versionCode = $version_code/; s/^(\s*)versionName = \"[^\"]*\"/\1versionName = \"$version\"/" "$gradle"

(cd android && ./gradlew :app:assembleRelease -PnitroUIAbis=arm64-v8a --no-daemon)

echo "Signing the APK"
set -x
work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-nitro-android.XXXXXX")"
trap 'rm -rf "$work"' EXIT
printf '%s' "$J4_ANDROID_KEYSTORE" | base64 --decode > "$work/release.keystore"
build_tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
apk="$out/J4-Code-Nitro-$version-android-arm64.apk"
# The project signs release builds with its debug key; apksigner replaces that signature.
"$build_tools/apksigner" sign \
  --ks "$work/release.keystore" --ks-key-alias j4code \
  --ks-pass env:J4_ANDROID_KEYSTORE_PASSWORD --key-pass env:J4_ANDROID_KEYSTORE_PASSWORD \
  --out "$apk" android/app/build/outputs/apk/release/app-release.apk
"$build_tools/apksigner" verify --verbose --print-certs "$apk"
ls -la "$apk"
