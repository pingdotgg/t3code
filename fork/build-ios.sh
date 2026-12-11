#!/usr/bin/env bash
# Builds the rebranded J4 Code iOS app unsigned and packs it as an .ipa for SideStore, which signs
# it on each device with that user's free Apple ID and renews the 7-day signature there.
#
# It is the repo's Personal Team build (apps/mobile/README.md): no widget or share extensions, push,
# or native Sign in with Apple, which free Apple IDs cannot sign.
#
# Usage: fork/build-ios.sh <version> <build-number> <out-dir>
set -euo pipefail

version="$1"
build="$2"
mkdir -p "$3"
out="$(cd "$3" && pwd)"

export APP_VARIANT=production
export T3CODE_IOS_PERSONAL_TEAM=1
export T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=de.digimondo.j4code
# OTA updates would come from upstream's EAS project, not from this fork.
export T3CODE_MOBILE_UPDATES_ENABLED=0
export MOBILE_VERSION_POLICY=appVersion
export EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1 CI=1
# CocoaPods needs a UTF-8 locale.
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

cd "$(dirname "$0")/../apps/mobile"
vp exec expo prebuild --clean --platform ios --no-install
(cd ios && pod install)

workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' | head -1)"
[[ -n "$workspace" ]] || { echo "::error::expo prebuild made no Xcode workspace." >&2; exit 1; }
scheme="$(basename "$workspace" .xcworkspace)"
# SideStore compares the marketing version with its source, so every release needs its own.
marketing="${version%%-*}.$build"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $marketing" "ios/$scheme/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build" "ios/$scheme/Info.plist"

derived="${RUNNER_TEMP:-/tmp}/j4-ios-derived"
# Swift packages come from GitHub during the build; a runner's network sometimes drops out briefly
# and fails the whole job. Resolve them first, with a few tries.
for attempt in 1 2 3; do
  xcodebuild -resolvePackageDependencies -workspace "$workspace" -scheme "$scheme" \
    -derivedDataPath "$derived" && break
  if [[ "$attempt" == 3 ]]; then
    echo "::error::Swift packages could not be resolved." >&2
    exit 1
  fi
  echo "::warning::Swift package resolution failed (attempt $attempt); retrying in 30 s."
  rm -rf "$HOME/Library/Caches/org.swift.swiftpm/repositories"
  sleep 30
done
xcodebuild \
  -workspace "$workspace" \
  -scheme "$scheme" \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$derived" \
  -hideShellScriptEnvironment \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  MARKETING_VERSION="$marketing" \
  CURRENT_PROJECT_VERSION="$build" \
  build

app="$derived/Build/Products/Release-iphoneos/$scheme.app"
[[ -d "$app" ]] || { echo "::error::xcodebuild finished but $app is missing." >&2; exit 1; }
stage="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-ipa.XXXXXX")"
mkdir "$stage/Payload"
ditto "$app" "$stage/Payload/$scheme.app"
# An .ipa is a zip with the app in Payload/.
ditto -c -k --norsrc --keepParent "$stage/Payload" "$out/J4-Code-$version-ios.ipa"
# The release job builds the SideStore source from this, on Linux.
plutil -convert json -o "$out/ios-info.json" "$app/Info.plist"
ls -la "$out"
