#!/usr/bin/env bash
# Signs a built Invincible.app, inside out, with the hardened runtime. The entitlements are upstream's without its team's
# passkey and associated domains. SIGN_IDENTITY is a Developer ID Application identity's name, or "-" for ad hoc.
# usage: sign.sh <Invincible.app>
# Then, to notarize (credentials are the owner's, never in this repository):
#   ditto -c -k --keepParent Invincible.app Invincible.zip
#   xcrun notarytool submit Invincible.zip --key <p8> --key-id <id> --issuer <issuer> --wait
#   xcrun stapler staple Invincible.app && spctl -a -vv Invincible.app
set -euo pipefail
APP=${1:?app}; ID=${SIGN_IDENTITY:?identity}; HERE="$(cd "$(dirname "$0")" && pwd)"; ENT="$HERE/entitlements.plist"
STAMP=--timestamp; [ "$ID" = "-" ] && STAMP=--timestamp=none
sign() { codesign --force --options runtime $STAMP --sign "$ID" "$@" 2>&1 | grep -v "replacing existing signature" || true; }
C="$APP/Contents"
"$HERE/plist.sh" "$APP"
# Loose Mach-O files: native modules, dylibs, command-line helpers.
find "$C/Resources" "$C/Frameworks"/*.framework -type f -print0 | while IFS= read -r -d '' f; do
  case "$(file -b "$f")" in
    Mach-O*executable*) sign --entitlements "$ENT" "$f" ;;
    Mach-O*) sign "$f" ;;
  esac
done
for f in "$C/Frameworks"/*.framework; do sign "$f"; done
for a in "$C/Frameworks"/*.app; do sign --entitlements "$ENT" "$a"; done
sign --entitlements "$ENT" "$APP"
codesign --verify --deep --strict --verbose=1 "$APP"
"$HERE/plist.sh" --check "$APP"
