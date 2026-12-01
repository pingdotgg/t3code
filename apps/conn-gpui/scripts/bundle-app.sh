#!/usr/bin/env bash
# Wraps a built conn-app binary in a signed macOS .app bundle so it launches like a normal
# app (Dock icon, activation, keyboard focus, `conn://` URLs) and satisfies Vault's
# `--conn-bridge` caller signature check (`com.nckrtl.conn.dev` signed by team `9SVJ4SYB9B`,
# matching `apps/desktop/scripts/electron-launcher.mjs`).
#
#   scripts/bundle-app.sh [debug|release] [--install]
#
# With `--install`, installs the signed bundle to `/Applications/Conn GPUI.app` so sandboxed
# macOS apps like Vault (`Vault --conn-bridge`) can verify its code signature on disk.
# Override signing with `CONN_DEV_SIGNING_IDENTITY` (`-` forces ad-hoc signing).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="${1:-debug}"
INSTALL=0
if [[ "${2:-}" == "--install" || "${CONN_INSTALL_APPLICATIONS:-0}" == "1" ]]; then
  INSTALL=1
fi
BIN="$ROOT/target/$PROFILE/conn-app"
APP="$ROOT/target/$PROFILE/Conn GPUI.app"
TEAM_ID="${CONN_APPLE_TEAM_ID:-9SVJ4SYB9B}"

if [[ "$PROFILE" == "release" ]]; then
  BUNDLE_ID="${CONN_BUNDLE_ID:-com.nckrtl.conn}"
  URL_SCHEME="conn"
else
  BUNDLE_ID="${CONN_BUNDLE_ID:-com.nckrtl.conn.dev}"
  URL_SCHEME="conn-dev"
fi

[[ -x "$BIN" ]] || { echo "missing $BIN; build conn-app first" >&2; exit 1; }
# Build every prerequisite before touching the bundle, so a failed build leaves a working app.
PANEL_CACHE="$ROOT/target/$PROFILE/bundled-panels"
"$ROOT/scripts/stage-panels.sh" "$PANEL_CACHE"
# The declarative browser is the default, so every bundle ships its out-of-process child.
# `conn-browser-panel-spike` lives in the repo-root workspace and builds into its target dir.
REPO_ROOT="$(cd "$ROOT/../.." && pwd)"
BROWSER_PANEL_BUILD=(cargo build -p conn-browser-panel-spike)
if [[ "$PROFILE" == "release" ]]; then
  BROWSER_PANEL_BUILD+=(--release)
fi
(cd "$REPO_ROOT" && "${BROWSER_PANEL_BUILD[@]}") || {
  echo "failed to build conn-browser-panel ($PROFILE): ${BROWSER_PANEL_BUILD[*]}" >&2
  exit 1
}
BROWSER_PANEL_CANDIDATES=()
if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  BROWSER_PANEL_CANDIDATES+=("$CARGO_TARGET_DIR/$PROFILE/conn-browser-panel")
fi
BROWSER_PANEL_CANDIDATES+=(
  "$REPO_ROOT/target/$PROFILE/conn-browser-panel"
  "$ROOT/target/$PROFILE/conn-browser-panel"
)
BROWSER_PANEL_BIN=""
for candidate in "${BROWSER_PANEL_CANDIDATES[@]}"; do
  if [[ -x "$candidate" ]]; then
    BROWSER_PANEL_BIN="$candidate"
    break
  fi
done
if [[ -z "$BROWSER_PANEL_BIN" ]]; then
  echo "missing conn-browser-panel ($PROFILE) after building it; looked in:" >&2
  printf '  %s\n' "${BROWSER_PANEL_CANDIDATES[@]}" >&2
  exit 1
fi
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/conn-app"
HELPER_BIN=""
for candidate in \
  "$ROOT/target/$PROFILE/conn-database-helper" \
  "$ROOT/../../target/$PROFILE/conn-database-helper"; do
  if [[ -x "$candidate" ]]; then
    HELPER_BIN="$candidate"
    break
  fi
done
if [[ -n "$HELPER_BIN" ]]; then
  cp "$HELPER_BIN" "$APP/Contents/MacOS/conn-database-helper"
fi
cp "$BROWSER_PANEL_BIN" "$APP/Contents/MacOS/conn-browser-panel"
mkdir -p "$APP/Contents/Resources"
cp "$ROOT/icons/Conn.icns" "$APP/Contents/Resources/Conn.icns"
"$ROOT/scripts/stage-panels.sh" --publish "$PANEL_CACHE" "$APP/Contents/Resources/panels"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>conn-app</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleName</key><string>Conn GPUI</string>
  <key>CFBundleIconFile</key><string>Conn</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>${BUNDLE_ID}</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>${URL_SCHEME}</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
PLIST

pick_signing_identity() {
  if [[ -n "${CONN_DEV_SIGNING_IDENTITY:-}" ]]; then
    echo "$CONN_DEV_SIGNING_IDENTITY"
    return
  fi
  local hash
  hash="$(security find-identity -v -p codesigning 2>/dev/null \
    | awk -v team="(${TEAM_ID})" '/Developer ID Application:/ && index($0, team) { print $2; exit }')"
  if [[ -n "$hash" ]]; then
    echo "$hash"
  else
    echo "-"
  fi
}

IDENTITY="$(pick_signing_identity)"
# Sign without hardened runtime in debug so CEF's on-demand framework dlopen works cleanly,
# while still satisfying Vault's team + bundle-identifier code requirement.
codesign --force --sign "$IDENTITY" --identifier "$BUNDLE_ID" --timestamp=none "$APP/Contents/MacOS/conn-app"
if [[ -x "$APP/Contents/MacOS/conn-database-helper" ]]; then
  codesign --force --sign "$IDENTITY" --identifier "${BUNDLE_ID}.database-helper" --timestamp=none "$APP/Contents/MacOS/conn-database-helper"
fi
if [[ -x "$APP/Contents/MacOS/conn-browser-panel" ]]; then
  codesign --force --sign "$IDENTITY" --identifier "${BUNDLE_ID}.browser-panel" --timestamp=none "$APP/Contents/MacOS/conn-browser-panel"
fi
codesign --force --sign "$IDENTITY" --identifier "$BUNDLE_ID" --timestamp=none "$APP"

if [[ "$INSTALL" == "1" ]]; then
  DEST="/Applications/Conn GPUI.app"
  rm -rf "$DEST"
  ditto "$APP" "$DEST"
  echo "$DEST"
else
  echo "$APP"
fi
