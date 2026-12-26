#!/usr/bin/env bash
set -euo pipefail

# Sync Cue with the latest upstream T3 Code stable release, rebuild /Applications/Cue.app,
# and optionally publish a GitHub Release to ImLukeF/cue for Cue's built-in auto-updater.
#
# Usage:
#   ./scripts/update-cue.sh                           # sync latest T3 stable + rebuild /Applications/Cue.app
#   ./scripts/update-cue.sh --no-sync                 # rebuild /Applications/Cue.app as <base>-beta.<N>
#   ./scripts/update-cue.sh --no-sync --release       # build signed + notarized DMG/ZIP + latest-mac.yml and publish GitHub Release
#   ./scripts/update-cue.sh --no-sync --release --version 0.2.0  # publish explicit clean SemVer release
#   ./scripts/update-cue.sh --no-sync --release --version 0.2.0 --no-publish  # build + notarize locally without creating a GitHub Release

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"
export PATH="$REPO_DIR/node_modules/.bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
# build-desktop-artifact.ts reads native/resource-monitor/target/<triple>/release directly.
unset CARGO_TARGET_DIR
export pnpm_config_prefer_offline="${pnpm_config_prefer_offline:-true}"

RM_RUST_TARGET="aarch64-apple-darwin"
RM_TARGET_BIN="native/resource-monitor/target/${RM_RUST_TARGET}/release/t3-resource-monitor"
RM_CACHE_DIR="${CUE_BUILD_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cue-build}"
RM_CACHE_FILE=""
RM_REUSE="false"

prepare_resource_monitor_cache() {
  RM_CACHE_FILE=""
  RM_REUSE="false"
  [[ -f native/resource-monitor/Cargo.toml && -f native/resource-monitor/Cargo.lock ]] || return 0
  local rustc_ver key
  rustc_ver="$(rustc --version 2>/dev/null || echo none)"
  key="$(
    {
      printf 'target=%s\nrustc=%s\nrustflags=%s\nmacosx=%s\n' \
        "$RM_RUST_TARGET" "$rustc_ver" "${RUSTFLAGS:-}" "${MACOSX_DEPLOYMENT_TARGET:-}"
      for f in .cargo/config.toml native/resource-monitor/Cargo.toml native/resource-monitor/Cargo.lock native/resource-monitor/build.rs; do
        if [[ -f "$f" ]]; then
          printf 'FILE:%s\n' "$f"
          cat "$f"
        fi
      done
      if [[ -d native/resource-monitor/src ]]; then
        while IFS= read -r f; do
          printf 'FILE:%s\n' "$f"
          cat "$f"
        done < <(find native/resource-monitor/src -type f | LC_ALL=C sort)
      fi
    } | shasum -a 256 | awk '{print $1}'
  )"
  RM_CACHE_FILE="${RM_CACHE_DIR}/resource-monitor-${RM_RUST_TARGET}-${key}"
  if [[ -s "$RM_CACHE_FILE" ]]; then
    mkdir -p "$(dirname "$RM_TARGET_BIN")"
    cp "$RM_CACHE_FILE" "$RM_TARGET_BIN"
    chmod +x "$RM_TARGET_BIN"
    RM_REUSE="true"
  fi
}

save_resource_monitor_cache() {
  [[ -n "$RM_CACHE_FILE" && "$RM_REUSE" != "true" && -s "$RM_TARGET_BIN" ]] || return 0
  mkdir -p "$RM_CACHE_DIR"
  local tmp_file="${RM_CACHE_FILE}.tmp.$$"
  if cp "$RM_TARGET_BIN" "$tmp_file" && mv -f "$tmp_file" "$RM_CACHE_FILE"; then
    # Retain only the 5 newest cached binaries so the cache dir stays small.
    ls -1t "${RM_CACHE_DIR}/resource-monitor-${RM_RUST_TARGET}-"* 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true
  else
    rm -f "$tmp_file"
  fi
}

install_cue_app_bundle() {
  local src_app="$1"
  local dest_app="/Applications/Cue.app"
  xattr -cr "$src_app"
  local src_dev apps_dev tmp_dev
  src_dev="$(stat -f '%d' "$src_app" 2>/dev/null || echo "")"
  apps_dev="$(stat -f '%d' /Applications 2>/dev/null || echo "")"
  tmp_dev="$(stat -f '%d' "${TMPDIR:-/tmp}" 2>/dev/null || echo "")"
  if [[ -n "$src_dev" && "$src_dev" == "$apps_dev" && "$tmp_dev" == "$apps_dev" ]]; then
    # Stage the old bundle outside /Applications so LaunchServices never indexes a leftover backup.
    local old_stage=""
    old_stage="$(mktemp -d "${TMPDIR:-/tmp}/cue-old-app.XXXXXX")"
    if [[ -e "$dest_app" ]]; then
      mv "$dest_app" "$old_stage/Cue.app"
    fi
    if mv "$src_app" "$dest_app"; then
      rm -rf "$old_stage"
      return 0
    fi
    if [[ -e "$old_stage/Cue.app" ]] && ! mv "$old_stage/Cue.app" "$dest_app"; then
      echo "Could not put the previous Cue back. It is safe at $old_stage/Cue.app" >&2
      return 1
    fi
    rm -rf "$old_stage"
    return 1
  fi
  rm -rf "$dest_app"
  ditto "$src_app" "$dest_app"
  xattr -cr "$dest_app"
  rm -rf "$src_app"
}

DO_SYNC=1
DO_RELEASE=0
DO_PUBLISH=1
ALLOW_UNSIGNED=0
EXPLICIT_VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-sync) DO_SYNC=0; shift ;;
    --release) DO_RELEASE=1; shift ;;
    --no-publish) DO_PUBLISH=0; shift ;;
    --unsigned) ALLOW_UNSIGNED=1; shift ;;
    --version)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "--version requires a SemVer argument (e.g. 0.1.14 or 0.1.14-beta.1)." >&2
        exit 1
      fi
      EXPLICIT_VERSION="${2#v}"
      shift 2
      ;;
    --version=*)
      EXPLICIT_VERSION="${1#--version=}"
      EXPLICIT_VERSION="${EXPLICIT_VERSION#v}"
      shift
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "$DO_SYNC" -eq 1 ]]; then
  echo "==> Fetching upstream T3 Code tags..."
  git fetch upstream --tags
  LATEST_TAG="$(git tag -l 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1)"
  if [[ -z "$LATEST_TAG" ]]; then
    echo "Could not find a stable upstream tag." >&2
    exit 1
  fi
  echo "==> Latest T3 Code stable tag: $LATEST_TAG"
  if git merge-base --is-ancestor "$LATEST_TAG" HEAD; then
    echo "==> Cue is already up to date with $LATEST_TAG."
  else
    echo "==> Merging $LATEST_TAG into $(git branch --show-current)..."
    git merge "$LATEST_TAG" -m "chore(sync): merge upstream t3code $LATEST_TAG into Cue"
  fi
fi

BASE_VERSION="$(node -p 'require("./apps/desktop/package.json").version')"
BASE_CORE="${BASE_VERSION%%-*}"
UPDATE_REPO="${CUE_UPDATE_REPO:-ImLukeF/cue}"

if [[ "$DO_RELEASE" -eq 1 ]]; then
  # Public GitHub Releases must use clean SemVer so electron-updater's stable channel sees them.
  VERSION="${EXPLICIT_VERSION:-$BASE_VERSION}"
  if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    echo "Release version must be valid SemVer (e.g. 0.1.14 or 0.1.14-beta.1), got: $VERSION" >&2
    exit 1
  fi
  if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    RELEASE_TAG="core-v$VERSION"
    RELEASE_FLAGS=()
    TELEMETRY_CHANNEL="stable"
  else
    RELEASE_TAG="v$VERSION"
    RELEASE_FLAGS=(--prerelease)
    TELEMETRY_CHANNEL="preview"
  fi
  echo "==> Building Cue release v$VERSION (tag: $RELEASE_TAG)..."
  rm -rf release
  RELEASE_BUILD_FLAGS=()
  if [[ "$ALLOW_UNSIGNED" -eq 0 ]]; then
    if [[ -z "${APPLE_API_KEY:-}" || -z "${APPLE_API_KEY_ID:-}" || -z "${APPLE_API_ISSUER:-}" ]]; then
      ASC_ENV="${CUE_ASC_ENV:-$HOME/.appstoreconnect/asc.env}"
      if [[ -f "$ASC_ENV" ]]; then
        # shellcheck disable=SC1090
        source "$ASC_ENV"
        export APPLE_API_KEY_ID="${APPLE_API_KEY_ID:-${ASC_KEY_ID:-}}"
        export APPLE_API_ISSUER="${APPLE_API_ISSUER:-${ASC_ISSUER_ID:-}}"
        export APPLE_API_KEY="${APPLE_API_KEY:-$HOME/.appstoreconnect/private_keys/AuthKey_${APPLE_API_KEY_ID}.p8}"
      fi
    fi
    if [[ -z "${APPLE_API_KEY:-}" || ! -f "${APPLE_API_KEY:-}" || -z "${APPLE_API_KEY_ID:-}" || -z "${APPLE_API_ISSUER:-}" ]]; then
      echo "Missing Apple notarization credentials (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER or ~/.appstoreconnect/asc.env). Pass --unsigned to build an unnotarized release." >&2
      exit 1
    fi
    if [[ -z "${CSC_NAME:-}" ]]; then
      CSC_NAME="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/"Developer ID Application: /{sub(/^Developer ID Application: /, "", $2); print $2; exit}')"
    fi
    CSC_NAME="${CSC_NAME#Developer ID Application: }"
    export CSC_NAME
    if [[ -z "${CSC_NAME:-}" ]]; then
      echo "No 'Developer ID Application' signing identity found in the login keychain. Set CSC_NAME or pass --unsigned." >&2
      exit 1
    fi
    echo "==> Signing & notarizing with Developer ID: $CSC_NAME"
    RELEASE_BUILD_FLAGS+=(--signed)
  else
    echo "==> Warning: building --unsigned release (not notarized)."
  fi

  prepare_resource_monitor_cache
  T3CODE_DESKTOP_UPDATE_REPOSITORY="$UPDATE_REPO" \
    T3CODE_TELEMETRY_CHANNEL="$TELEMETRY_CHANNEL" \
    T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="$RM_REUSE" \
    node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --output-dir release --build-version "$VERSION" "${RELEASE_BUILD_FLAGS[@]}" --verbose
  save_resource_monitor_cache
  if [[ -d release/mac-arm64/Cue.app ]]; then
    install_cue_app_bundle release/mac-arm64/Cue.app
  else
    for dmg in release/*.dmg; do
      [[ -f "$dmg" ]] || continue
      MOUNT_DIR="$(mktemp -d /tmp/cue-release-install.XXXXXX)"
      hdiutil attach -readonly -nobrowse -mountpoint "$MOUNT_DIR" "$dmg" >/dev/null
      if [[ -d "$MOUNT_DIR/Cue.app" ]]; then
        rm -rf /Applications/Cue.app
        ditto "$MOUNT_DIR/Cue.app" /Applications/Cue.app
        xattr -cr /Applications/Cue.app
      fi
      hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || true
      rmdir "$MOUNT_DIR" 2>/dev/null || true
      break
    done
  fi
  if [[ ! -f release/latest-mac.yml ]]; then
    echo "Expected release/latest-mac.yml for auto-updater metadata, but it was not generated." >&2
    exit 1
  fi
  if [[ "$ALLOW_UNSIGNED" -eq 0 ]]; then
    for dmg in release/*.dmg; do
      [[ -f "$dmg" ]] || continue
      echo "==> Signing, notarizing, and stapling $dmg..."
      codesign --force --sign "Developer ID Application: $CSC_NAME" --timestamp "$dmg"
      notary_result="$(xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait --output-format json)"
      if [[ ! "$notary_result" =~ \"status\"[[:space:]]*:[[:space:]]*\"Accepted\" ]]; then
        echo "Apple notarization failed for $dmg: $notary_result" >&2
        exit 1
      fi
      xcrun stapler staple "$dmg"
      spctl -a -t open --context context:primary-signature -vv "$dmg"
      # Remove stale blockmap and refresh sha512/size in latest-mac.yml after stapling mutates DMG bytes.
      rm -f "${dmg}.blockmap"
      node -e '
        const crypto = require("node:crypto");
        const fs = require("node:fs");
        const path = require("node:path");
        const dmgPath = process.argv[1];
        const ymlPath = "release/latest-mac.yml";
        const name = path.basename(dmgPath);
        const buf = fs.readFileSync(dmgPath);
        const sha512 = crypto.createHash("sha512").update(buf).digest("base64");
        const size = buf.length;
        const lines = fs.readFileSync(ymlPath, "utf8").split("\n");
        let inEntry = false;
        const updated = [];
        for (const line of lines) {
          if (line.trim() === `- url: ${name}`) {
            inEntry = true;
            updated.push(line);
            continue;
          }
          if (
            inEntry &&
            (line.startsWith("  - url:") || (!line.startsWith(" ") && line.trim().length > 0))
          ) {
            inEntry = false;
          }
          if (inEntry && line.startsWith("    blockMapSize:")) continue;
          if (inEntry && line.startsWith("    sha512:")) {
            updated.push(`    sha512: ${sha512}`);
            continue;
          }
          if (inEntry && line.startsWith("    size:")) {
            updated.push(`    size: ${size}`);
            continue;
          }
          updated.push(line);
        }
        fs.writeFileSync(ymlPath, updated.join("\n"));
      ' "$dmg"
      if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -f Casks/cue.rb ]]; then
        node scripts/update-homebrew-cask.ts --version "$VERSION" --dmg "$dmg"
      fi
    done
  fi
  if [[ "$DO_PUBLISH" -eq 1 ]]; then
    echo "==> Publishing GitHub Release $RELEASE_TAG to $UPDATE_REPO..."
    ASSETS=()
    for f in release/*.dmg release/*.zip release/latest-mac.yml release/*.blockmap; do
      [[ -f "$f" ]] && ASSETS+=("$f")
    done
    gh release create "$RELEASE_TAG" "${ASSETS[@]}" \
      --repo "$UPDATE_REPO" \
      --target "$(git rev-parse HEAD)" \
      --title "Cue v$VERSION" \
      --notes "Cue v$VERSION." \
      "${RELEASE_FLAGS[@]}"
  else
    echo "==> Skipping GitHub Release (--no-publish). Signed artifacts are in $REPO_DIR/release/."
  fi
else
  # Beta builds count first-parent commits since the last Cue release tag (or fork base),
  # staying monotonic across upstream merges and graduating cleanly to <base> on --release.
  BASE_TAG="$(git tag -l 'core-v*' --merged HEAD --sort=-v:refname | head -n 1 || true)"
  if [[ -z "$BASE_TAG" ]] && git rev-parse -q --verify refs/tags/v0.1.13 >/dev/null 2>&1; then
    BASE_TAG="v0.1.13"
  fi
  if [[ -n "$BASE_TAG" ]]; then
    BETA_NUM="$(git rev-list --first-parent --count "${BASE_TAG}..HEAD")"
  else
    BETA_NUM="$(git rev-list --first-parent --count HEAD)"
  fi
  [[ "$BETA_NUM" -lt 1 ]] && BETA_NUM=1
  VERSION="${EXPLICIT_VERSION:-${BASE_CORE}-beta.${BETA_NUM}}"
  echo "==> Building Cue v$VERSION..."
  prepare_resource_monitor_cache
  T3CODE_DESKTOP_UPDATE_REPOSITORY="$UPDATE_REPO" \
    T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR="$RM_REUSE" \
    node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --output-dir release --build-version "$VERSION" --verbose
  save_resource_monitor_cache
  install_cue_app_bundle release/mac-arm64/Cue.app
fi

echo "==> Verifying signature..."
codesign -dv -r- /Applications/Cue.app 2>&1 | grep -E "Identifier=|Authority=|TeamIdentifier=|designated =>" || true

# Stamp (and push when already on origin) the matching beta tag so GitHub Actions builds and
# publishes Linux server archives (SHA256SUMS + t3-<version>-linux-{x64,arm64}.tar.gz) for remote
# servers. When run inside ReleaseService before pushing main, ReleaseService pushes this tag
# immediately after `git push origin main` succeeds.
if [[ "$DO_RELEASE" -eq 0 && "${CUE_SKIP_RELEASE_TAG:-0}" != "1" && "$VERSION" == *-beta.* ]]; then
  COMMIT="$(git rev-parse HEAD)"
  SERVER_TAG="v$VERSION"
  if git ls-remote --exit-code --tags origin "refs/tags/$SERVER_TAG" >/dev/null 2>&1; then
    echo "==> Server release tag $SERVER_TAG already exists on origin."
  else
    git tag -f "$SERVER_TAG" "$COMMIT" >/dev/null 2>&1 || true
    if git branch -r --contains "$COMMIT" 2>/dev/null | grep -q 'origin/'; then
      if git push origin "refs/tags/$SERVER_TAG" >/dev/null 2>&1; then
        echo "==> Pushed $SERVER_TAG — GitHub Actions is building Linux server archives."
      else
        echo "==> Skipped pushing server release tag $SERVER_TAG (offline or push rejected)."
      fi
    else
      echo "==> Stamped local tag $SERVER_TAG on $COMMIT (will push after main lands on origin)."
    fi
  fi
fi

# Optional remote Linux server rebuilds: configure SSH host aliases via CUE_VPS_HOSTS
# (space- or comma-separated), CUE_VPS_HOST, or one host per line in ~/.cue/vps-hosts.
VPS_HOSTS=()
if [[ -n "${CUE_VPS_HOSTS:-}" ]]; then
  IFS=', ' read -r -a VPS_HOSTS <<< "$CUE_VPS_HOSTS"
elif [[ -n "${CUE_VPS_HOST:-}" ]]; then
  VPS_HOSTS=("$CUE_VPS_HOST")
else
  VPS_HOSTS_FILE="${CUE_HOME:-$HOME/.cue}/vps-hosts"
  if [[ -f "$VPS_HOSTS_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%%#*}"
      line="${line#"${line%%[![:space:]]*}"}"
      line="${line%"${line##*[![:space:]]}"}"
      [[ -n "$line" ]] && VPS_HOSTS+=("$line")
    done < "$VPS_HOSTS_FILE"
  fi
fi

if [[ "${#VPS_HOSTS[@]}" -gt 0 ]]; then
  COMMIT="$(git rev-parse HEAD)"
  if ! git branch -r --contains "$COMMIT" 2>/dev/null | grep -q 'origin/'; then
    echo "==> Skipped remote server builds: commit $COMMIT is not pushed to origin."
  else
    REMOTE_VPS_DIR="${CUE_VPS_DIR:-}"
    QUOTED_DIR="$(printf '%q' "$REMOTE_VPS_DIR")"
    QUOTED_VERSION="$(printf '%q' "$VERSION")"
    QUOTED_COMMIT="$(printf '%q' "$COMMIT")"
    for HOST in "${VPS_HOSTS[@]}"; do
      [[ -z "$HOST" ]] && continue
      if ssh -o ConnectTimeout=10 -o BatchMode=yes "$HOST" \
        "bash -c 'set -euo pipefail; VPS_DIR=\"\${1:-\$HOME/.cue/server-build}\"; LOG_PATH=\"\$VPS_DIR/logs/cue-vps-server.log\"; mkdir -p \"\$VPS_DIR/logs\"; cat > \"\$VPS_DIR/cue-vps-server.sh\"; chmod +x \"\$VPS_DIR/cue-vps-server.sh\"; nohup env CUE_VPS_DIR=\"\$VPS_DIR\" CUE_VPS_LOG=\"\$LOG_PATH\" bash \"\$VPS_DIR/cue-vps-server.sh\" \"\$2\" \"\$3\" > \"\$LOG_PATH\" 2>&1 < /dev/null &' _ $QUOTED_DIR $QUOTED_VERSION $QUOTED_COMMIT" \
        < scripts/cue-vps-server.sh; then
        echo "==> Building the matching remote server on ${HOST} (log: ${HOST}:${REMOTE_VPS_DIR:-~/.cue/server-build}/logs/cue-vps-server.log)."
      else
        echo "==> Skipped remote server build on ${HOST}: SSH failed or host unreachable."
      fi
    done
  fi
fi

echo "==> Done! Installed /Applications/Cue.app (v$VERSION). Quit and reopen Cue to pick it up."
