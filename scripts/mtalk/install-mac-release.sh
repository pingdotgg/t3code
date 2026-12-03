#!/usr/bin/env bash
set -euo pipefail

REPO="${MTALK_RELEASE_REPO:-markwai/mTalk}"
TAG="${MTALK_RELEASE_TAG:-latest}"
ARCH="${MTALK_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

ARCHIVE_NAME="mTalk-darwin-${ARCH}.tar.gz"
if [ "$TAG" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Downloading ${ARCHIVE_NAME} from ${REPO} (${TAG})..."
curl -fsSL "${BASE_URL}/${ARCHIVE_NAME}" -o "${TMP_DIR}/${ARCHIVE_NAME}"
curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"

EXPECTED="$(grep " ${ARCHIVE_NAME}$" "${TMP_DIR}/SHA256SUMS" | awk '{print $1}')"
ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Checksum verification failed for ${ARCHIVE_NAME}!" >&2
  exit 1
fi
echo "==> Checksum verified ($ACTUAL)."

tar -xzf "${TMP_DIR}/${ARCHIVE_NAME}" -C "${TMP_DIR}"
EXTRACTED_APP="${TMP_DIR}/mTalk.app"
if [ ! -d "$EXTRACTED_APP" ]; then
  echo "Expected mTalk.app inside ${ARCHIVE_NAME}" >&2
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
ditto "$EXTRACTED_APP" /Applications/mTalk.app
xattr -cr /Applications/mTalk.app

echo "==> Installed /Applications/mTalk.app successfully."
if [ "$WAS_RUNNING" -eq 1 ] || [ "${MTALK_RELAUNCH:-1}" = "1" ]; then
  echo "==> Launching mTalk..."
  env -u ELECTRON_RUN_AS_NODE open -a /Applications/mTalk.app
fi
