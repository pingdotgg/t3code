#!/usr/bin/env bash
# Renders the macOS app icon from the iPhone app's Icon Composer document, so Conn on the Mac
# and on the phone share one icon. Writes icons/Conn.icns; rerun after ConnIcon.icon changes.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/../ios/Conn/ConnIcon.icon"
ICTOOL="${ICTOOL:-/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool}"
WORK="$(mktemp -d)"
trap 'rm -r "$WORK"' EXIT
mkdir "$WORK/Conn.iconset"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    name="icon_${size}x${size}"
    [[ "$scale" == "2" ]] && name="${name}@2x"
    "$ICTOOL" "$SRC" --export-image --output-file "$WORK/Conn.iconset/$name.png" \
      --platform macOS --rendition Default --width "$size" --height "$size" --scale "$scale" >/dev/null
  done
done
iconutil -c icns "$WORK/Conn.iconset" -o "$ROOT/icons/Conn.icns"
echo "$ROOT/icons/Conn.icns"
