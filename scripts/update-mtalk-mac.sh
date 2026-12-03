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

if [ -f "$REPO_ROOT/.env.mtalk.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$REPO_ROOT/.env.mtalk.local"
  set +a
fi

cd "$REPO_ROOT"

echo "==> Building mTalk.app (macOS $ARCH)..."
node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
DEFAULT_REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^https?://github\.com/##; s#^git@github\.com:##; s#\.git$##')"
RELEASE_REPO="${MTALK_RELEASE_REPO:-${DEFAULT_REPO:-markwai/mTalk}}"
BUILD_TAG="${MTALK_BUILD_TAG:-local-${SHORT_SHA}}"

node -e '
  const fs = require("node:fs");
  const info = {
    releaseTag: process.argv[2],
    commit: process.argv[3],
    builtAt: new Date().toISOString(),
    releaseRepo: process.argv[4],
    arch: process.argv[5],
    githubClientId: process.env.MTALK_GITHUB_CLIENT_ID?.trim() || null,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(info, null, 2) + "\n", "utf8");
' "$BUILT_APP/Contents/Resources/mtalk-build-info.json" "$BUILD_TAG" "$SHORT_SHA" "$RELEASE_REPO" "$ARCH"

bash "$REPO_ROOT/scripts/mtalk/sign-mac-app.sh" "$BUILT_APP"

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
