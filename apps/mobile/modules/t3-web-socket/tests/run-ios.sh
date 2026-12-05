#!/bin/bash
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
compiler=$(xcrun --find swiftc)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
# The route check is plain Foundation code, so the real source compiles beside the tests.
"$compiler" -sdk "$(xcrun --sdk macosx --show-sdk-path)" \
  "$module_dir/ios/T3EarlySocketRoute.swift" "$module_dir/tests/ios/main.swift" \
  -o "$output/early-socket-route-tests"
"$output/early-socket-route-tests"
