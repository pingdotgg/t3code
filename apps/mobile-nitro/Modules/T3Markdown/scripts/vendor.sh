#!/usr/bin/env bash
# Extracts the enriched-markdown fork's iOS and C++ sources into vendor/enrm for Package.swift, and its
# Android selection package, which needs no React Native, for nitro-ui.gradle, then
# fetches the tree-sitter runtime and grammars its syntax highlighting compiles, pinned by the fork's
# grammar-versions.json, and copies apps/mobile's link, file and chip icons into vendor/icons for the
# link pills. The package is not a pnpm dependency here: it peers on react-native, which this app
# does not have.
set -euo pipefail
module="$(cd "$(dirname "$0")/.." && pwd)"
mobile="$module/../../../mobile"
archive="$(node -p 'require(process.argv[1]).dependencies["react-native-enriched-markdown"]' "$mobile/package.json")"
tarball="$mobile/${archive#file:}"
if [[ ! -f "$tarball" ]]; then
  echo "Missing enriched-markdown archive: $tarball" >&2
  exit 1
fi
destination="$module/vendor/enrm"
stamp="$destination/.tarball"
icons="$mobile/assets"
fingerprint="$(basename "$tarball") highlight math icons chips selection"
# The stamp knows nothing of the icons, so they are copied on every run, restored caches included.
mkdir -p "$module/vendor/icons"
rm -rf "$module/vendor/icons/link-icons" "$module/vendor/icons/file-icons" "$module/vendor/icons/context-chip-icons"
cp -R "$icons/link-icons" "$icons/file-icons" "$icons/context-chip-icons" "$module/vendor/icons/"
if [[ -f "$stamp" && "$(cat "$stamp")" == "$fingerprint" ]]; then
  exit 0
fi
rm -rf "$destination"
mkdir -p "$destination"
tar -xzf "$tarball" -C "$destination" --strip-components=1 \
  package/ios package/cpp package/LICENSE package/vendor-grammars.mjs package/vendor-ratex.mjs package/ratex-version.json \
  package/android/src/main/java/com/swmansion/enriched/markdown/selection
node "$destination/vendor-grammars.mjs" --from-npm \
  --vendor-dir "$destination/cpp/highlight/vendor" \
  --manifest "$destination/cpp/highlight/grammar-versions.json"
node "$destination/vendor-ratex.mjs" \
  --manifest "$destination/ratex-version.json" \
  --output "$destination/ios/vendor"
echo "$fingerprint" > "$stamp"
