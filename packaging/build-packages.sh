#!/usr/bin/env bash
# Builds T3 Code v2 Linux packages: AppImage, RPM and DEB.
#
# Requirements: curl, tar, xz (for the AppImage runtime if FUSE is unavailable), and the
# release binaries already built:
#   apps/desktop-gpui/target/release/t3-desktop
#   server-rs/target/release/t3code
# Override paths with CLIENT_BIN / SERVER_BIN, version with VERSION.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${VERSION:-2.0.0}"
ARCH="${ARCH:-x86_64}"
NFPM_VERSION="${NFPM_VERSION:-2.49.2}"
DIST="${DIST:-$ROOT/dist}"
BUILD="${BUILD:-$ROOT/build/packaging}"
TOOLS="${TOOLS:-$ROOT/build/tools}"
CLIENT_BIN="${CLIENT_BIN:-$ROOT/apps/desktop-gpui/target/release/t3-desktop}"
SERVER_BIN="${SERVER_BIN:-$ROOT/server-rs/target/release/t3code}"
APP_ID="com.t3tools.t3code.gpui"

mkdir -p "$DIST" "$BUILD" "$TOOLS"

for bin in "$CLIENT_BIN" "$SERVER_BIN"; do
  if [ ! -x "$bin" ]; then
    echo "missing release binary: $bin" >&2
    exit 1
  fi
done

# --- stage binaries -------------------------------------------------------------------------
STAGE="$BUILD/stage"
rm -rf "$STAGE"
mkdir -p "$STAGE"
install -m 0755 "$CLIENT_BIN" "$STAGE/t3-desktop"
install -m 0755 "$SERVER_BIN" "$STAGE/t3code-server"

# --- tools (cached under build/tools) -------------------------------------------------------
if [ ! -x "$TOOLS/nfpm" ]; then
  echo "==> downloading nfpm v${NFPM_VERSION}"
  curl -fsSL "https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/nfpm_${NFPM_VERSION}_Linux_x86_64.tar.gz" \
    | tar -xz -C "$TOOLS" nfpm
fi

if [ ! -x "$TOOLS/appimagetool/squashfs-root/AppRun" ]; then
  echo "==> downloading appimagetool"
  rm -rf "$TOOLS/appimagetool"
  mkdir -p "$TOOLS/appimagetool"
  curl -fsSL -o "$TOOLS/appimagetool/appimagetool-x86_64.AppImage" \
    "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage"
  chmod +x "$TOOLS/appimagetool/appimagetool-x86_64.AppImage"
  # Extract instead of mounting: works without FUSE (containers, minimal installs).
  (cd "$TOOLS/appimagetool" && ./appimagetool-x86_64.AppImage --appimage-extract >/dev/null)
fi

# --- AppImage -------------------------------------------------------------------------------
echo "==> AppImage"
APPDIR="$BUILD/T3Code-v2.AppDir"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/share/applications" \
  "$APPDIR/usr/share/icons/hicolor/256x256/apps" "$APPDIR/usr/share/doc/t3code-v2"
install -m 0755 "$STAGE/t3-desktop" "$APPDIR/usr/bin/t3-desktop"
install -m 0755 "$STAGE/t3code-server" "$APPDIR/usr/bin/t3code-server"
install -m 0644 "$ROOT/packaging/$APP_ID.desktop" "$APPDIR/$APP_ID.desktop"
install -m 0644 "$ROOT/packaging/$APP_ID.desktop" "$APPDIR/usr/share/applications/$APP_ID.desktop"
install -m 0644 "$ROOT/packaging/$APP_ID.png" "$APPDIR/$APP_ID.png"
install -m 0644 "$ROOT/packaging/$APP_ID.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/$APP_ID.png"
ln -s "$APP_ID.png" "$APPDIR/.DirIcon"
install -m 0755 "$ROOT/packaging/AppRun" "$APPDIR/AppRun"
cp "$ROOT/LICENSE" "$APPDIR/usr/share/doc/t3code-v2/LICENSE"
cp "$ROOT/server-rs/LICENSE" "$APPDIR/usr/share/doc/t3code-v2/LICENSE-AGPL-3.0"
cp "$ROOT/server-rs/COMPONENT-LICENSES.md" "$APPDIR/usr/share/doc/t3code-v2/COMPONENT-LICENSES.md"

APPIMAGE="$DIST/T3Code-v2-${VERSION}-${ARCH}.AppImage"
rm -f "$APPIMAGE"
ARCH="$ARCH" "$TOOLS/appimagetool/squashfs-root/AppRun" --no-appstream "$APPDIR" "$APPIMAGE"

# --- RPM + DEB (nfpm) -----------------------------------------------------------------------
echo "==> RPM + DEB"
NFPM_CFG="$BUILD/nfpm.yaml"
sed -e "s|@VERSION@|$VERSION|g" -e "s|@STAGE_DIR@|$STAGE|g" -e "s|@ROOT@|$ROOT|g" \
  "$ROOT/packaging/nfpm.yaml" > "$NFPM_CFG"
"$TOOLS/nfpm" package -f "$NFPM_CFG" -p rpm -t "$DIST/"
"$TOOLS/nfpm" package -f "$NFPM_CFG" -p deb -t "$DIST/"

echo "==> done"
ls -lh "$DIST"
