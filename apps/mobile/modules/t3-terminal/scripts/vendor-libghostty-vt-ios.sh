#!/usr/bin/env bash
set -euo pipefail

module_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version=1.0.2
revision=573c4a21e02311ae87844af26b6a7a179f82858e
sha256=15477209ce86ad1c944f217e925c84acf796ecc51aba7a935aaa1a7769890bd6
[[ "$(cat "${module_dir}/../../../../native/libghostty-vt/VERSION")" == "$revision" ]]

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
curl -fsSL "https://release.files.ghostty.org/libghostty-vt/${version}/ghostty-vt-${version}.xcframework.zip" -o "${scratch}/ghostty.zip"
printf '%s  %s\n' "$sha256" "${scratch}/ghostty.zip" | shasum -a 256 -c
unzip -q "${scratch}/ghostty.zip" 'ghostty-vt.xcframework/*' -d "$scratch"
framework="${scratch}/ghostty-vt.xcframework"
rm -r "${framework}/macos-arm64_x86_64"
/usr/libexec/PlistBuddy -c 'Delete :AvailableLibraries:0' "${framework}/Info.plist"
bash "${module_dir}/scripts/nest-module-maps.sh" "$framework"
mkdir -p "${module_dir}/Vendor/libghostty-vt"
rsync -a --delete "${framework}/" "${module_dir}/Vendor/libghostty-vt/ghostty-vt.xcframework/"
