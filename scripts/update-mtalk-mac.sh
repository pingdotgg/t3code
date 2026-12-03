#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="${MTALK_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

cd "$REPO_ROOT"

echo "==> Building mTalk.app (macOS $ARCH)..."
node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

WAS_RUNNING=0
if pgrep -f "/Applications/mTalk.app" >/dev/null 2>&1; then
  WAS_RUNNING=1
  echo "==> Quitting running mTalk..."
  osascript -e 'tell application id "com.markwai.mtalk" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    pgrep -f "/Applications/mTalk.app" >/dev/null 2>&1 || break
    sleep 0.25
  done
  pkill -f "/Applications/mTalk.app" >/dev/null 2>&1 || true
  sleep 1
fi

echo "==> Installing into /Applications/mTalk.app..."
rm -rf /Applications/mTalk.app
ditto "$BUILT_APP" /Applications/mTalk.app
xattr -cr /Applications/mTalk.app

echo "==> Updated /Applications/mTalk.app successfully."
if [ "$WAS_RUNNING" -eq 1 ] || [ "${MTALK_RELAUNCH:-1}" = "1" ]; then
  echo "==> Launching mTalk..."
  env -u ELECTRON_RUN_AS_NODE open -a /Applications/mTalk.app
fi
