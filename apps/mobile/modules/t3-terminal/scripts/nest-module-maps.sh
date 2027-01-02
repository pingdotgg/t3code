#!/usr/bin/env bash
# Static XCFrameworks share one include/ directory, and iroh-ffi puts its module map at the top.
# Xcode finds a nested map only in a directory named after its module.
set -euo pipefail

for slice in "$1"/ios-*/; do
  headers="${slice}Headers"
  map="$headers/module.modulemap"
  grep -Fxq '    umbrella header "ghostty/vt.h"' "$map"
  mkdir "$headers/GhosttyVt"
  sed 's|ghostty/vt\.h|../ghostty/vt.h|' "$map" > "$headers/GhosttyVt/module.modulemap"
  rm "$map"
done
