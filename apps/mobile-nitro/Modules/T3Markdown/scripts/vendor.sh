#!/usr/bin/env bash
# Extracts the enriched-markdown fork's iOS and C++ sources into vendor/enrm for Package.swift, then
# fetches the tree-sitter runtime and grammars its syntax highlighting compiles, pinned by the fork's
# grammar-versions.json. The package is not a pnpm dependency here: it peers on react-native, which
# this app does not have.
set -euo pipefail
module="$(cd "$(dirname "$0")/.." && pwd)"
tarball="$module/../../../mobile/deps/react-native-enriched-markdown-1.2.0-t3.19-9a8bc858.tgz"
destination="$module/vendor/enrm"
stamp="$destination/.tarball"
fingerprint="$(basename "$tarball") highlight"
if [[ -f "$stamp" && "$(cat "$stamp")" == "$fingerprint" ]]; then
  exit 0
fi
rm -rf "$destination"
mkdir -p "$destination"
tar -xzf "$tarball" -C "$destination" --strip-components=1 \
  package/ios package/cpp package/LICENSE package/vendor-grammars.mjs
node "$destination/vendor-grammars.mjs" --from-npm \
  --vendor-dir "$destination/cpp/highlight/vendor" \
  --manifest "$destination/cpp/highlight/grammar-versions.json"
echo "$fingerprint" > "$stamp"
