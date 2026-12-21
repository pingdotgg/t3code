#!/bin/bash
# Replays recorded pill speech through VoiceEndpointing.swift. macOS only.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
xcrun swiftc -swift-version 5 -module-cache-path "$output/module-cache" \
  "$root/VoiceEndpointing.swift" "$root/tests/main.swift" -o "$output/endpointing-tests"
"$output/endpointing-tests"
