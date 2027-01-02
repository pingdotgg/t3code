#!/usr/bin/env bash
# Fails unless the committed libghostty-vt files are what the pinned revision gives: web and Android are built
# again from source, iOS is compared with Ghostty's own release. Linux only.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
module=apps/mobile/modules/t3-terminal
android=$module/android/src/main/jniLibs
web=packages/terminal-ghostty/src/vendor
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
failed=0
differs() {
  echo "::error file=$1::$1 is not what the pinned Ghostty revision gives. $2"
  failed=1
}

# "web-ios" or one Android ABI. The Android build script rejects anything else.
target="${1-all}"

if [[ "$target" == web-ios || "$target" == all ]]; then
  ios="$module/scripts/vendor-libghostty-vt-ios.sh"
  version="$(sed -n 's/^version=//p' "$ios")"
  revision="$(tr -d '[:space:]' < native/libghostty-vt/VERSION)"
  [[ "$(sed -n 's/^revision=//p' "$ios")" == "$revision" ]] || differs "$ios" "It pins another revision than native/libghostty-vt/VERSION."
  # A release tag is the only link between the iOS download and the revision the other two are built from.
  tagged="$(git ls-remote https://github.com/ghostty-org/ghostty.git "refs/tags/vt-$version" "refs/tags/vt-$version^{}" | tail -1 | cut -f1)"
  [[ "$tagged" == "$revision" ]] || differs native/libghostty-vt/VERSION "Ghostty's tag vt-$version is $tagged."

  curl -fsSL --retry 3 "https://release.files.ghostty.org/libghostty-vt/$version/ghostty-vt-$version.xcframework.zip" -o "$scratch/ios.zip"
  echo "$(sed -n 's/^sha256=//p' "$ios")  $scratch/ios.zip" | sha256sum -c -
  unzip -q "$scratch/ios.zip" 'ghostty-vt.xcframework/ios-*' ghostty-vt.xcframework/Info.plist -d "$scratch/ios"
  # The vendor script drops the macOS library with PlistBuddy, which Linux lacks. plistlib writes the same bytes.
  python3 -I -c '
import plistlib, sys
with open(sys.argv[1], "rb") as file:
    plist = plistlib.load(file)
plist["AvailableLibraries"] = [library for library in plist["AvailableLibraries"] if library["SupportedPlatform"] != "macos"]
with open(sys.argv[1], "wb") as file:
    plistlib.dump(plist, file)
' "$scratch/ios/ghostty-vt.xcframework/Info.plist"
  bash "$module/scripts/nest-module-maps.sh" "$scratch/ios/ghostty-vt.xcframework"
  diff -r "$scratch/ios/ghostty-vt.xcframework" "$module/Vendor/libghostty-vt/ghostty-vt.xcframework" ||
    differs "$module/Vendor/libghostty-vt" "Run scripts/vendor-libghostty-vt-ios.sh."

  cp -R "$web" "$scratch/web"
  bash apps/web/scripts/build-libghostty-wasm.sh
  for file in "$web"/*.wasm; do
    cmp "$scratch/web/$(basename "$file")" "$file" || differs "$file" "Run apps/web/scripts/build-libghostty-wasm.sh."
  done
fi

if [[ "$target" != web-ios ]]; then
  if [[ -z "${ANDROID_NDK_HOME:-}" ]] || ! grep -q '^Pkg.Revision = 28\.2\.13676358$' "$ANDROID_NDK_HOME/source.properties"; then
    curl -fsSL --retry 3 https://dl.google.com/android/repository/android-ndk-r28c-linux.zip -o "$scratch/ndk.zip"
    # SHA-1 is what Google publishes for it (dl.google.com/android/repository/repository2-3.xml).
    echo "a7b54a5de87fecd125a17d54f73c446199e72a64  $scratch/ndk.zip" | sha1sum -c -
    unzip -q "$scratch/ndk.zip" -d "$scratch"
    export ANDROID_NDK_HOME="$scratch/android-ndk-r28c"
  fi

  cp -R "$android" "$scratch/android"
  bash "$module/scripts/build-libghostty-android.sh" "$target"

  # The compiler's name in .comment depends on the machine that built it (macOS or Linux), the code does not.
  objcopy="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -name llvm-objcopy -print -quit)"
  for file in "$android"/*/libghostty-vt.so; do
    abi="$(basename "$(dirname "$file")")"
    [[ "$target" == all || "$abi" == "$target" ]] || continue
    "$objcopy" --remove-section .comment "$scratch/android/$abi/libghostty-vt.so" "$scratch/committed"
    "$objcopy" --remove-section .comment "$file" "$scratch/built"
    cmp "$scratch/committed" "$scratch/built" || differs "$file" "Run $module/scripts/build-libghostty-android.sh."
  done
fi

[[ -z "$(git status --porcelain -- native/libghostty-vt)" ]] || differs native/libghostty-vt "The headers differ."
exit "$failed"
