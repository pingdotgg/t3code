#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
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

SKIP_BUILD=0
TAG=""
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    *) TAG="$arg" ;;
  esac
done

if [ -z "$TAG" ]; then
  TAG="fleet-$(date -u +%Y%m%d-%H%M%S)"
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI ('gh') is required to publish a release. Install with: brew install gh" >&2
  exit 1
fi

cd "$REPO_ROOT"

if [ "$SKIP_BUILD" != "1" ]; then
  echo "==> Building mTalk.app (macOS $ARCH)..."
  node scripts/build-desktop-artifact.ts --platform mac --target dir --arch "$ARCH"
fi

BUILT_APP="$REPO_ROOT/release/mac-${ARCH}/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

SHORT_SHA="$(git rev-parse --short HEAD)"
ORIGIN_URL="$(git remote get-url origin 2>/dev/null || true)"
DEFAULT_REPO="$(printf '%s' "$ORIGIN_URL" | sed -E 's#^https?://github\.com/##; s#^git@github\.com:##; s#\.git$##')"
RELEASE_REPO="${MTALK_RELEASE_REPO:-${DEFAULT_REPO:-markwai/mTalk}}"

echo "==> Stamping mtalk-build-info.json ($TAG / $SHORT_SHA)..."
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
' "$BUILT_APP/Contents/Resources/mtalk-build-info.json" "$TAG" "$SHORT_SHA" "$RELEASE_REPO" "$ARCH"

bash "$REPO_ROOT/scripts/mtalk/sign-mac-app.sh" "$BUILT_APP"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

ARCHIVE_NAME="mTalk-darwin-${ARCH}.tar.gz"
ARCHIVE_PATH="$STAGE_DIR/$ARCHIVE_NAME"
CHECKSUM_PATH="$STAGE_DIR/SHA256SUMS"

echo "==> Packaging $ARCHIVE_NAME..."
ditto -c -k --sequesterRsrc --keepParent "$BUILT_APP" "$STAGE_DIR/mTalk-darwin-${ARCH}.zip"
tar -C "$(dirname "$BUILT_APP")" -czf "$ARCHIVE_PATH" "mTalk.app"
(cd "$STAGE_DIR" && shasum -a 256 "$ARCHIVE_NAME" "mTalk-darwin-${ARCH}.zip" > "$CHECKSUM_PATH")

echo "==> Publishing GitHub Release '$TAG' on $RELEASE_REPO (commit $SHORT_SHA)..."
if gh release view "$TAG" --repo "$RELEASE_REPO" >/dev/null 2>&1; then
  gh release upload "$TAG" --repo "$RELEASE_REPO" "$ARCHIVE_PATH" "$STAGE_DIR/mTalk-darwin-${ARCH}.zip" "$CHECKSUM_PATH" --clobber
else
  gh release create "$TAG" \
    --repo "$RELEASE_REPO" \
    "$ARCHIVE_PATH" \
    "$STAGE_DIR/mTalk-darwin-${ARCH}.zip" \
    "$CHECKSUM_PATH" \
    --title "mTalk $TAG ($SHORT_SHA)" \
    --notes "macOS ($ARCH) personal fleet build from commit \`$SHORT_SHA\`."
fi

echo "==> Published release '$TAG'."
echo "Install on any other Mac with:"
echo "  curl -fsSL https://raw.githubusercontent.com/markwai/mTalk/main/scripts/mtalk/install-mac-release.sh | sh"
