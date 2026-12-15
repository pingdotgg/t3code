#!/usr/bin/env bash
# Builds the rebranded J4 Code Nitro iOS app (apps/mobile-nitro) unsigned and packs it as an .ipa
# for SideStore, like build-ios.sh does for J4 Code.
#
# Personal Team build: the widget and share extensions are left out, and the app carries no
# entitlements (rebrand.ts already drops push, Sign in with Apple and associated domains with
# T3 Connect; SideStore signs what a free Apple ID can). Without the app group, nothing hands
# data to extensions, which are not there.
#
# Needs an Apple Silicon Mac (Nitro's Hermes compilers ship for darwin-arm64 only) with Xcode 26
# or later (the project is Xcode 27's), and Bun.
#
# Usage: fork/build-ios-nitro.sh <version> <build-number> <out-dir>
set -euo pipefail

version="$1"
build="$2"
mkdir -p "$3"
out="$(cd "$3" && pwd)"
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "::error::Nitro's Hermes compilers run on Apple Silicon only; this runner is $(uname -m)." >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
vp run --filter @t3tools/mobile-nitro prepare:native
cd apps/mobile-nitro

project=ios/ReactNitro.xcodeproj/project.pbxproj
# The extensions are the app target's only dependencies, and the embed phase only copies them.
dependencies="$(grep -cE '^[[:space:]]+[0-9A-F]{24} /\* PBXTargetDependency \*/,$' "$project" || true)"
embed="$(grep -cE '^[[:space:]]+[0-9A-F]{24} /\* Embed Foundation Extensions \*/,$' "$project" || true)"
if [[ "$dependencies" == 0 || "$embed" == 0 ]]; then
  echo "::error::$project no longer lists the extensions as dependencies and an embed phase; update build-ios-nitro.sh." >&2
  exit 1
fi
perl -i -ne 'print unless m{^\s+[0-9A-F]{24} /\* (PBXTargetDependency|Embed Foundation Extensions) \*/,$}' "$project"

# SideStore compares the marketing version with its source, so every release needs its own.
marketing="${version%%-*}.$build"
derived="${RUNNER_TEMP:-/tmp}/j4-nitro-ios-derived"
packages="$PWD/.nitro/ios/SourcePackages"
# A runner's network sometimes drops out while Swift packages download; resolve them first.
for attempt in 1 2 3; do
  xcodebuild -resolvePackageDependencies -project ios/ReactNitro.xcodeproj -scheme ReactNitro \
    -derivedDataPath "$derived" -clonedSourcePackagesDirPath "$packages" && break
  if [[ "$attempt" == 3 ]]; then
    echo "::error::Swift packages could not be resolved." >&2
    exit 1
  fi
  echo "::warning::Swift package resolution failed (attempt $attempt); retrying in 30 s."
  rm -rf "$HOME/Library/Caches/org.swift.swiftpm/repositories"
  sleep 30
done
xcodebuild \
  -project ios/ReactNitro.xcodeproj \
  -scheme ReactNitro \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$derived" \
  -clonedSourcePackagesDirPath "$packages" \
  -hideShellScriptEnvironment \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  CODE_SIGN_ENTITLEMENTS="" \
  DEVELOPMENT_TEAM="" \
  MARKETING_VERSION="$marketing" \
  CURRENT_PROJECT_VERSION="$build" \
  build

app="$derived/Build/Products/Release-iphoneos/ReactNitro.app"
[[ -d "$app" ]] || { echo "::error::xcodebuild finished but $app is missing." >&2; exit 1; }
if [[ -d "$app/PlugIns" ]]; then
  echo "::error::$app still embeds extensions a free Apple ID can't sign: $(ls "$app/PlugIns")" >&2
  exit 1
fi
stage="$(mktemp -d "${RUNNER_TEMP:-/tmp}/j4-nitro-ipa.XXXXXX")"
mkdir "$stage/Payload"
ditto "$app" "$stage/Payload/ReactNitro.app"
# An .ipa is a zip with the app in Payload/.
ditto -c -k --norsrc --keepParent "$stage/Payload" "$out/J4-Code-Nitro-$version-ios.ipa"
# The release job builds the SideStore source from this, on Linux.
plutil -convert json -o "$out/nitro-ios-info.json" "$app/Info.plist"
ls -la "$out"
