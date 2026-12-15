#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.vite-plus/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

FORCE_DEPLOY=0
POSITIONAL=()
while (($# > 0)); do
  case "$1" in
    --force)
      FORCE_DEPLOY=1
      shift
      ;;
    -h|--help)
      echo "Usage: deploy-all.sh [--force] [version]"
      exit 0
      ;;
    --*)
      echo "[deploy-all] Unknown option: $1" >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

MAC_WORKTREE="${T3CODE_MAC_WORKTREE:-$HOME/repos/robert-crandall/t3code}"
UBUNTU_HOST="${T3CODE_UBUNTU_HOST:-ubuntu}"
UBUNTU_REPO="${T3CODE_UBUNTU_REPO:-/home/robert/repos/robert-crandall/t3code}"
UBUNTU_MAC_PNPM_CACHE="${T3CODE_UBUNTU_MAC_PNPM_CACHE:-/home/robert/.cache/t3code-mac-pnpm}"
MAC_PNPM_CACHE="${T3CODE_MAC_PNPM_CACHE:-$HOME/.cache/t3code-mac-pnpm}"
STATE_DIR="${T3CODE_MAC_STATE_DIR:-$HOME/.local/state/t3code-custom}"
NTFY_SCRIPT="${T3CODE_NTFY_SCRIPT:-$HOME/.copilot/skills/deploy-pr/scripts/monitor-deploy.py}"
DEPLOY_LOCK="$STATE_DIR/deploy.flock"
DEPLOY_HOLD_FILE="$STATE_DIR/deploy-hold"

mkdir -p "$STATE_DIR" "$MAC_PNPM_CACHE"

send_ntfy_alert() {
  local tier="$1" title="$2" message="$3" scope_id="$4" alert_key="$5"
  if [[ ! -f "$NTFY_SCRIPT" ]]; then
    echo "[deploy-all] WARNING: ntfy helper not found at $NTFY_SCRIPT; skipping push alert ($title)." >&2
    return 0
  fi
  if ! python3 "$NTFY_SCRIPT" notify \
    --tier "$tier" \
    --title "$title" \
    --message "$message" \
    --scope-id "$scope_id" \
    --alert-key "$alert_key"; then
    echo "[deploy-all] WARNING: failed to send ntfy alert ($title)." >&2
  fi
}

# Serialize deploy-all runs so scheduled and manual updates never overlap.
exec 7>>"$DEPLOY_LOCK"
if ! /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 7) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' 2>/dev/null; then
  echo "[deploy-all] Another deploy-all run is already in progress ($DEPLOY_LOCK)." >&2
  exit 1
fi

if [[ -f "$DEPLOY_HOLD_FILE" && "$FORCE_DEPLOY" != "1" ]]; then
  hold_details="$(tr '\n' ' ' < "$DEPLOY_HOLD_FILE" | sed 's/[[:space:]]\+/ /g')"
  echo "[deploy-all] Refusing to deploy while $DEPLOY_HOLD_FILE is active: $hold_details" >&2
  echo "[deploy-all] Clear the hold with: rm \"$DEPLOY_HOLD_FILE\" (or re-run with --force)." >&2
  send_ntfy_alert \
    high \
    "T3 Code deploy paused (deploy-hold)" \
    "Skipped automatic deploy because deploy-hold is active (${hold_details}). Clear deploy-hold or run update-t3code --force once fixed." \
    "t3code-deploy:hold" \
    "deploy-hold"
  exit 1
fi

cd "$MAC_WORKTREE"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "[deploy-all] Refusing to run with dirty working tree in $MAC_WORKTREE" >&2
  git status -sb >&2
  exit 1
fi

HEAD_SHA="$(git rev-parse HEAD)"
BASE_VER="$(node -p 'require("./apps/server/package.json").version')"

compute_next_version() {
  local base="$1"
  local major minor patch next_patch today prefix seq candidate
  IFS='.' read -r major minor patch <<< "${base%%-*}"
  next_patch=$((patch + 1))
  today="$(date -u +%Y%m%d)"
  prefix="${major}.${minor}.${next_patch}-copilot.${today}."
  seq=1
  local existing_ubuntu
  existing_ubuntu="$(ssh "$UBUNTU_HOST" 'ls -1 ~/.t3/runtime/versions 2>/dev/null; cat ~/.t3/runtime/service-state.json 2>/dev/null || true')"
  while true; do
    candidate="${prefix}${seq}"
    if ! grep -Fxq "$candidate" <<<"$existing_ubuntu" &&
       [[ "$existing_ubuntu" != *"\"$candidate\""* ]] &&
       [[ "$(cat "$STATE_DIR/installed-mac-version" 2>/dev/null || true)" != "$candidate" ]] &&
       [[ "$(cat "$STATE_DIR/staged-version" 2>/dev/null || true)" != "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
    seq=$((seq + 1))
  done
}

VERSION="${POSITIONAL[0]:-$(compute_next_version "$BASE_VER")}"
echo "[deploy-all] Building & verifying version $VERSION from commit $HEAD_SHA (build-before-promote)"

echo "[deploy-all] Step 1/5: Building JS bundle, Linux CLI, Linux Desktop & Mac pnpm cache on $UBUNTU_HOST (no activation yet)..."
ssh "$UBUNTU_HOST" bash -s -- "$UBUNTU_REPO" "$HEAD_SHA" "$VERSION" "$UBUNTU_MAC_PNPM_CACHE" <<'EOF_UBUNTU_BUILD'
set -euo pipefail
export PATH="$HOME/.vite-plus/bin:$HOME/.local/share/vite-plus/fallback-bin:$HOME/.local/share/mise/shims:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

REPO_DIR="$1"
TARGET_SHA="$2"
VERSION="$3"
MAC_CACHE_DIR="$4"

cd "$REPO_DIR"
git checkout -- .
git fetch origin --prune
git checkout -B main "$TARGET_SHA"

ENGINE_NODE="$(node -p 'require("./package.json").engines.node')"
export VP_NODE_VERSION="$ENGINE_NODE"

cleanup() {
  git -C "$REPO_DIR" checkout -- . >/dev/null 2>&1 || true
  if [[ -n "${TMP_STAGE:-}" && -d "${TMP_STAGE:-}" ]]; then
    rm -rf "$TMP_STAGE"
  fi
}
trap cleanup EXIT

vp install --frozen-lockfile

node scripts/update-release-package-versions.ts "$VERSION"

export T3CODE_RELAY_URL="https://relay.crandalls.cloud"
export T3CODE_TELEMETRY_CHANNEL="dev"
export APP_VERSION="$VERSION"

rm -rf apps/server/dist apps/desktop/dist-electron
vp run --concurrency-limit 2 build:desktop:bundle
node scripts/apply-web-brand-assets.ts production apps/server/dist/client

cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target x86_64-unknown-linux-gnu

TMP_STAGE="$(mktemp -d /tmp/t3code-linux-cli-XXXXXX)"
mkdir -p "$TMP_STAGE/cli-resource-monitor/linux-x64" "$TMP_STAGE/release-cli"
cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor \
  "$TMP_STAGE/cli-resource-monitor/linux-x64/t3-resource-monitor"

node apps/server/scripts/cli.ts build-exe
node scripts/build-cli-archive.ts \
  --platform linux \
  --arch x64 \
  --version "$VERSION" \
  --resource-monitor-dir "$TMP_STAGE/cli-resource-monitor" \
  --output-dir "$TMP_STAGE/release-cli"

ARCHIVE="$TMP_STAGE/release-cli/t3-${VERSION}-linux-x64.tar.gz"
node scripts/smoke-cli-archive.ts --archive "$ARCHIVE" --expect-version "$VERSION"

echo "[ubuntu] Prewarming darwin-arm64 pnpm cache/store for offline Mac packaging..."
node copilot-fork/prewarm-mac-stage.ts "$MAC_CACHE_DIR" "$VERSION"

echo "[ubuntu] Building Linux Desktop candidate ($VERSION)..."
HOST_GLIBC="$(ldd --version 2>/dev/null | head -n1 | grep -oE '[0-9]+\.[0-9]+$' || true)"
if [[ -n "$HOST_GLIBC" ]]; then
  export T3CODE_LINUX_GLIBC_CEILING="$HOST_GLIBC"
fi
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="true"
LINUX_DESKTOP_OUT="$TMP_STAGE/linux-desktop"
vp run dist:desktop:artifact \
  --platform linux \
  --target dir \
  --arch x64 \
  --build-version "$VERSION" \
  --output-dir "$LINUX_DESKTOP_OUT" \
  --skip-build

BUILD_STAGE_ROOT="$HOME/.local/state/t3code-custom/build-stage"
BUILD_STAGE_DIR="$BUILD_STAGE_ROOT/$VERSION"
mkdir -p "$BUILD_STAGE_ROOT"
# Prune older unpromoted candidate build dirs before staging this version.
for old in "$BUILD_STAGE_ROOT"/*; do
  [[ -e "$old" && "$old" != "$BUILD_STAGE_DIR" ]] && rm -rf "$old"
done
rm -rf "$BUILD_STAGE_DIR"
mkdir -p "$BUILD_STAGE_DIR"
mv "$ARCHIVE" "$BUILD_STAGE_DIR/cli.tar.gz"
mv "$LINUX_DESKTOP_OUT/linux-unpacked" "$BUILD_STAGE_DIR/linux-unpacked"
echo "[ubuntu] Staged unpromoted Linux candidates at $BUILD_STAGE_DIR."
EOF_UBUNTU_BUILD

echo "[deploy-all] Step 2/5: Syncing prebuilt JS bundle + darwin-arm64 pnpm cache from $UBUNTU_HOST to Mac..."
rsync -a --whole-file --timeout=120 --delete "${UBUNTU_HOST}:${UBUNTU_REPO}/apps/server/dist/" "$MAC_WORKTREE/apps/server/dist/"
rsync -a --whole-file --timeout=120 --delete "${UBUNTU_HOST}:${UBUNTU_REPO}/apps/desktop/dist-electron/" "$MAC_WORKTREE/apps/desktop/dist-electron/"
rsync -a --whole-file --timeout=120 --exclude='_tmp' "${UBUNTU_HOST}:${UBUNTU_MAC_PNPM_CACHE}/" "$MAC_PNPM_CACHE/"
mkdir -p "$HOME/Library/Caches/pnpm"
if [[ -f "$MAC_PNPM_CACHE/cache/lockfile-verified.jsonl" ]]; then
  cp "$MAC_PNPM_CACHE/cache/lockfile-verified.jsonl" "$HOME/Library/Caches/pnpm/lockfile-verified.jsonl"
fi

echo "[deploy-all] Step 3/5: Building & signing macOS arm64 T3 Code (Beta).app completely offline..."
cleanup_mac() {
  git -C "$MAC_WORKTREE" checkout -- . >/dev/null 2>&1 || true
  if [[ -n "${MAC_OUT_DIR:-}" && -d "${MAC_OUT_DIR:-}" ]]; then
    rm -rf "$MAC_OUT_DIR"
  fi
  if [[ -n "${STAGE_TMP:-}" && -d "${STAGE_TMP:-}" ]]; then
    rm -rf "$STAGE_TMP"
  fi
}
trap cleanup_mac EXIT

MAC_ENGINE_NODE="$(node -p 'require("./package.json").engines.node')"
export VP_NODE_VERSION="$MAC_ENGINE_NODE"
MAC_ENGINE_PNPM="$(node -p 'const pm = require("./package.json").packageManager || ""; pm.startsWith("pnpm@") ? pm.slice(5).split("+")[0] : ""')"
if [[ -n "$MAC_ENGINE_PNPM" && ! -x "$HOME/.vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM/pnpm/bin/pnpm" && ! -x "$HOME/.local/share/vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM/pnpm/bin/pnpm" && -x "$MAC_PNPM_CACHE/pnpm-engine/$MAC_ENGINE_PNPM/pnpm/bin/pnpm.native" ]]; then
  echo "[deploy-all] Installing prewarmed darwin-arm64 pnpm@$MAC_ENGINE_PNPM into ~/.vite-plus/package_manager/pnpm/..."
  mkdir -p "$HOME/.vite-plus/package_manager/pnpm"
  rm -rf "$HOME/.vite-plus/package_manager/pnpm/.stage-$MAC_ENGINE_PNPM"
  cp -a "$MAC_PNPM_CACHE/pnpm-engine/$MAC_ENGINE_PNPM" "$HOME/.vite-plus/package_manager/pnpm/.stage-$MAC_ENGINE_PNPM"
  xattr -cr "$HOME/.vite-plus/package_manager/pnpm/.stage-$MAC_ENGINE_PNPM" 2>/dev/null || true
  rm -rf "$HOME/.vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM"
  mv "$HOME/.vite-plus/package_manager/pnpm/.stage-$MAC_ENGINE_PNPM" "$HOME/.vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM"
  : > "$HOME/.vite-plus/package_manager/pnpm/${MAC_ENGINE_PNPM}.lock"
fi
if [[ -n "$MAC_ENGINE_PNPM" ]]; then
  for pnpm_dir in \
    "$HOME/.local/share/vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM/pnpm/bin" \
    "$HOME/.vite-plus/package_manager/pnpm/$MAC_ENGINE_PNPM/pnpm/bin"; do
    if [[ -x "$pnpm_dir/pnpm" ]]; then
      export PATH="$pnpm_dir:$PATH"
      break
    fi
  done
fi

export pnpm_config_cache_dir="$MAC_PNPM_CACHE/cache"
export pnpm_config_store_dir="$MAC_PNPM_CACHE/store"
export pnpm_config_offline="true"
# Isolate offline cache metadata lookup from host ~/.npmrc registry/auth hashes so
# Mac resolves the exact cache directory prewarmed on Ubuntu with zero network access.
export npm_config_userconfig="/dev/null"
export npm_config_globalconfig="/dev/null"
export pnpm_config_userconfig="/dev/null"
export pnpm_config_globalconfig="/dev/null"

vp install --frozen-lockfile --offline --ignore-scripts

# Mac installs offline with --ignore-scripts, skipping react-native-enriched-markdown's
# postinstall (RaTeX iOS math + tree-sitter grammars). Mirror those vendored assets from
# Ubuntu's full install so copilot-fork/build-ios-app.sh stays ready after deploy-all.
if [[ -d "$MAC_WORKTREE/apps/mobile/node_modules/react-native-enriched-markdown" ]]; then
  MAC_ENRICHED_MD="$(cd "$MAC_WORKTREE/apps/mobile/node_modules/react-native-enriched-markdown" && pwd -P)"
  UBUNTU_ENRICHED_MD="${UBUNTU_REPO}/apps/mobile/node_modules/react-native-enriched-markdown"
  echo "[deploy-all] Syncing react-native-enriched-markdown vendored native assets from $UBUNTU_HOST..."
  if mkdir -p "$MAC_ENRICHED_MD/ios/vendor" "$MAC_ENRICHED_MD/cpp/highlight/vendor"; then
    rsync -a --whole-file --timeout=120 --delete "${UBUNTU_HOST}:${UBUNTU_ENRICHED_MD}/ios/vendor/" "$MAC_ENRICHED_MD/ios/vendor/" || rm -f "$MAC_ENRICHED_MD/ios/vendor/.stamp" || true
    rsync -a --whole-file --timeout=120 --delete "${UBUNTU_HOST}:${UBUNTU_ENRICHED_MD}/cpp/highlight/vendor/" "$MAC_ENRICHED_MD/cpp/highlight/vendor/" || rm -f "$MAC_ENRICHED_MD/cpp/highlight/vendor/grammars/.stamp" || true
  fi
  if [[ ! -f "$MAC_ENRICHED_MD/ios/vendor/.stamp" || ! -f "$MAC_ENRICHED_MD/cpp/highlight/vendor/grammars/.stamp" ]]; then
    echo "[deploy-all] WARNING: react-native-enriched-markdown vendor assets are incomplete; copilot-fork/build-ios-app.sh may fail or omit syntax highlighting." >&2
  fi
fi

cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target aarch64-apple-darwin
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="true"

node scripts/update-release-package-versions.ts "$VERSION"

MAC_OUT_DIR="$(mktemp -d /tmp/t3code-mac-dist-XXXXXX)"
vp run dist:desktop:artifact \
  --platform mac \
  --target dir \
  --arch arm64 \
  --build-version "$VERSION" \
  --output-dir "$MAC_OUT_DIR" \
  --skip-build

BUILT_APP="$MAC_OUT_DIR/mac-arm64/T3 Code (Beta).app"
node copilot-fork/sign-mac-app.mjs "$BUILT_APP"
git -C "$MAC_WORKTREE" checkout -- .

echo "[deploy-all] Step 4/5: Running Mac pre-swap smoke gate against signed candidate..."
if ! node "$MAC_WORKTREE/copilot-fork/smoke-mac-app.mjs" --app "$BUILT_APP" --expect-version "$VERSION" --state-dir "$STATE_DIR"; then
  err_detail="see $STATE_DIR/smoke-last/error.txt"
  if [[ -f "$STATE_DIR/smoke-last/error.txt" ]]; then
    err_detail="$(tr '\n' ' ' < "$STATE_DIR/smoke-last/error.txt" | cut -c1-240)"
  fi
  echo "[deploy-all] ABORTED: Mac pre-swap smoke gate failed for $VERSION ($err_detail). Neither Ubuntu nor Mac was promoted." >&2
  ssh "$UBUNTU_HOST" bash -s -- "$VERSION" <<'EOF_UBUNTU_CLEANUP' >/dev/null 2>&1 || true
rm -rf "$HOME/.local/state/t3code-custom/build-stage/$1"
EOF_UBUNTU_CLEANUP
  send_ntfy_alert \
    urgent \
    "T3 Code deploy aborted ($VERSION)" \
    "Mac pre-swap smoke gate failed: ${err_detail}. Ubuntu and Mac remain on their previous working builds." \
    "t3code-deploy:${VERSION}" \
    "mac-smoke-failed"
  exit 1
fi

echo "[deploy-all] Step 5/5: Smoke passed! Promoting Ubuntu and staging Mac..."
if ! ssh "$UBUNTU_HOST" bash -s -- "$UBUNTU_REPO" "$VERSION" <<'EOF_UBUNTU_PROMOTE'
set -euo pipefail
export PATH="$HOME/.vite-plus/bin:$HOME/.local/share/vite-plus/fallback-bin:$HOME/.local/share/mise/shims:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

REPO_DIR="$1"
VERSION="$2"
STATE_DIR="$HOME/.local/state/t3code-custom"
BUILD_STAGE_DIR="$STATE_DIR/build-stage/$VERSION"
LINUX_STAGED_DIR="$STATE_DIR/staged/linux-unpacked"

# Promote Linux Desktop before committing the CLI runtime/DB so any Desktop
# staging or install failure aborts without touching t3code.service or statev2.sqlite.
# Hold aside the prior Linux Desktop rollback slot under linux-desktop-swap.lock until
# CLI activation commits so bundle + version metadata never split and failure restores both.
PREV_LINUX_DIR="$STATE_DIR/previous/linux-unpacked"
PREV_LINUX_VER_FILE="$STATE_DIR/previous/linux-desktop-version"
PREV_DESKTOP_BACKUP="$STATE_DIR/.prev-linux-backup.$$"
LINUX_SWAP_LOCK="$STATE_DIR/linux-desktop-swap.lock"
mkdir -p "$STATE_DIR"

backup_saved_desktop_slot() {
  (
    exec 9>>"$LINUX_SWAP_LOCK"
    flock -x 9
    if [[ -d "$PREV_LINUX_DIR" ]]; then
      rm -rf "$PREV_DESKTOP_BACKUP"
      mkdir -p "$PREV_DESKTOP_BACKUP"
      mv "$PREV_LINUX_DIR" "$PREV_DESKTOP_BACKUP/linux-unpacked"
      if [[ -f "$PREV_LINUX_VER_FILE" ]]; then
        mv "$PREV_LINUX_VER_FILE" "$PREV_DESKTOP_BACKUP/linux-desktop-version"
      fi
    fi
  )
}

restore_saved_desktop_slot() {
  local force="${1:-0}"
  (
    exec 9>>"$LINUX_SWAP_LOCK"
    flock -x 9
    if [[ -d "$PREV_DESKTOP_BACKUP/linux-unpacked" ]] && { ((force == 1)) || [[ ! -d "$PREV_LINUX_DIR" ]]; }; then
      mkdir -p "$STATE_DIR/previous"
      rm -rf "$PREV_LINUX_DIR" "$PREV_LINUX_VER_FILE"
      mv "$PREV_DESKTOP_BACKUP/linux-unpacked" "$PREV_LINUX_DIR"
      if [[ -f "$PREV_DESKTOP_BACKUP/linux-desktop-version" ]]; then
        mv "$PREV_DESKTOP_BACKUP/linux-desktop-version" "$PREV_LINUX_VER_FILE"
      fi
    fi
    rm -rf "$PREV_DESKTOP_BACKUP"
  )
}

compensate_linux_desktop() {
  local need_reswap=0
  local prev_ver="unknown"
  local tmp_desktop_restore=""
  local check_rc=0
  (
    exec 9>>"$LINUX_SWAP_LOCK"
    flock -x 9
    if [[ -d "$LINUX_STAGED_DIR" ]]; then
      rm -rf "$LINUX_STAGED_DIR" "$STATE_DIR/staged-linux-desktop-version" "$STATE_DIR/staged-linux-desktop-skip-retain"
      exit 0
    fi
    if [[ -d "$PREV_LINUX_DIR" ]] && [[ "$(tr -d '\r\n' < "$STATE_DIR/installed-linux-desktop-version" 2>/dev/null || true)" == "$VERSION" ]]; then
      exit 10
    fi
    exit 0
  ) || check_rc=$?
  if [[ "$check_rc" -eq 10 ]]; then
    need_reswap=1
    tmp_desktop_restore="$(mktemp -d /tmp/t3code-linux-desktop-restore-XXXXXX)"
    (
      exec 9>>"$LINUX_SWAP_LOCK"
      flock -x 9
      if [[ -d "$PREV_LINUX_DIR" ]]; then
        cp -a "$PREV_LINUX_DIR" "$tmp_desktop_restore/linux-unpacked"
        if [[ -f "$PREV_LINUX_VER_FILE" ]]; then
          cp -p "$PREV_LINUX_VER_FILE" "$tmp_desktop_restore/version"
        fi
      fi
    ) || true
    if [[ -f "$tmp_desktop_restore/version" ]]; then
      prev_ver="$(tr -d '\r\n' < "$tmp_desktop_restore/version")"
    fi
    if [[ -d "$tmp_desktop_restore/linux-unpacked" ]]; then
      "$REPO_DIR/copilot-fork/swap-linux-app.sh" --skip-retain-previous --stage-from "$tmp_desktop_restore/linux-unpacked" "$LINUX_STAGED_DIR" "$prev_ver" || true
    fi
    rm -rf "$tmp_desktop_restore"
  fi
  restore_saved_desktop_slot "$need_reswap" || true
}

backup_saved_desktop_slot

desktop_rc=0
if "$REPO_DIR/copilot-fork/swap-linux-app.sh" --stage-from "$BUILD_STAGE_DIR/linux-unpacked" "$LINUX_STAGED_DIR" "$VERSION"; then
  desktop_rc=0
else
  desktop_rc=$?
  if [[ "$desktop_rc" -eq 2 ]]; then
    echo "[ubuntu] Linux Desktop build $VERSION staged at $LINUX_STAGED_DIR (will swap automatically on next launch after T3 Code exits)."
  else
    compensate_linux_desktop || true
    exit "$desktop_rc"
  fi
fi

if ! "$REPO_DIR/copilot-fork/activate-linux-runtime.sh" "$VERSION" --archive "$BUILD_STAGE_DIR/cli.tar.gz"; then
  compensate_linux_desktop || true
  exit 1
fi

restore_saved_desktop_slot 0 || true

rm -rf "$BUILD_STAGE_DIR"
EOF_UBUNTU_PROMOTE
then
  echo "[deploy-all] ABORTED: Ubuntu promotion failed for $VERSION; Mac was not staged." >&2
  send_ntfy_alert \
    urgent \
    "T3 Code Ubuntu promote failed ($VERSION)" \
    "Ubuntu promotion failed after Mac smoke passed. Mac was not staged; check Ubuntu t3code.service status." \
    "t3code-deploy:${VERSION}" \
    "ubuntu-promote-failed"
  exit 1
fi

STAGED_DIR="$STATE_DIR/staged"
STAGED_APP="$STAGED_DIR/T3 Code (Beta).app"
STAGE_TMP="$STATE_DIR/.staged.tmp.$$"
rm -rf "$STAGE_TMP" && mkdir -p "$STAGE_TMP"
ditto "$BUILT_APP" "$STAGE_TMP/T3 Code (Beta).app"
exec 8>>"$STATE_DIR/stage.flock"
/usr/bin/perl -MFcntl=:flock -e 'open(my $fh, "+<&=", 8) or exit 1; flock($fh, LOCK_EX) or exit 1;'
rm -rf "$STAGED_DIR" && mv "$STAGE_TMP" "$STAGED_DIR"
printf '%s\n' "$VERSION" > "$STATE_DIR/staged-version"
exec 8>&-

if ((FORCE_DEPLOY == 1)) && [[ -f "$DEPLOY_HOLD_FILE" ]]; then
  rm -f "$DEPLOY_HOLD_FILE"
  echo "[deploy-all] Cleared $DEPLOY_HOLD_FILE after forced promotion of $VERSION."
fi

if "$MAC_WORKTREE/copilot-fork/swap-mac-app.sh" "$STAGED_APP" "$VERSION"; then
  echo "[deploy-all] Complete! Ubuntu and Mac are both updated to $VERSION."
else
  rc=$?
  if [[ "$rc" -eq 2 ]]; then
    echo "[deploy-all] Ubuntu promoted to $VERSION; Mac build $VERSION passed smoke and is staged at $STAGED_APP (waiting for T3 Code (Beta).app to exit)."
    exit 0
  fi
  exit "$rc"
fi
