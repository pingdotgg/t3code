#!/bin/bash
# Builds and ships a whole S3 Code release from this Mac, with no CI and no EAS:
#   - server: the `t3` CLI archive for darwin-arm64 (native) and linux-arm64 (in Docker);
#   - desktop: slop3.app for macOS arm64, signed and notarized;
#   - iOS: archived with Xcode, signed with our own App Store profiles, uploaded to TestFlight.
# Then it publishes to the release feed exactly like release-slop3.yml: server archives first,
# installers next, every latest*.yml last, and tags the commit s3-v<version>.
#
# Usage: scripts/release-local/release.sh [--dry-run] [--no-ios] [--ref <git ref>]
#          [--version <version>] [--stage-only --publish-meta-dir <dir>]
#   --dry-run           build and sign everything, but publish, upload and tag nothing.
#   --version <ver>     build this exact release version instead of resolving the next one.
#   --stage-only        upload immutable versioned artifacts to R2 and write publish metadata
#                       for a downstream publish step (used by release-slop3-local.yml to merge
#                       both Linux archives before updating latest*.yml).
#
# Builds origin/main (or --ref) in its own clone under ~/Library/Caches/slop3-release (or
# $SLOP3_RELEASE_WORKTREE), so no checkout of yours is touched and caches stay warm.
# Secrets are read from $SLOP3_RELEASE_SECRETS (default ~/.config/slop3-release). The
# "Release slop3 (fast)" workflow writes that folder from the repo's Actions secrets on each run;
# docs/operations/s3-fast-release.md lists the files.
# Running this script standalone on a Mac skips linux-x64 (latest-linux.yml is left alone);
# the "Release slop3 (fast)" workflow builds both Linux archives on native Ubuntu runners.
set -euo pipefail

DRY_RUN=0 IOS=1 REF=origin/main EXPLICIT_VERSION="" STAGE_ONLY=0 PUBLISH_META_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --no-ios) IOS=0 ;;
    --ref) REF="$2"; shift ;;
    --version) EXPLICIT_VERSION="$2"; shift ;;
    --stage-only) STAGE_ONLY=1 ;;
    --publish-meta-dir) PUBLISH_META_DIR="$2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
SECRETS="${SLOP3_RELEASE_SECRETS:-$HOME/.config/slop3-release}"
CACHE="$HOME/Library/Caches/slop3-release"
WORKTREE="${SLOP3_RELEASE_WORKTREE:-$CACHE/src}"
FEED_URL=https://downloads.bpafreereceipts.com/desktop
R2_BUCKET_PREFIX=s3://slop3-downloads/desktop
TEAM_ID=9F8XR7QHYM
ASC_APP_ID=6843806365
ASC_KEY_ID="${ASC_KEY_ID:-KRNGV62AA5}"
export SLOP3_RELEASE_SECRETS="$SECRETS" ASC_KEY_ID

log() { printf '\033[1m[%s] %s\033[0m\n' "$(date +%H:%M:%S)" "$*"; }
die() { echo "error: $*" >&2; exit 1; }

for f in devid.key devid.pem slop3-desktop.provisionprofile "AuthKey_$ASC_KEY_ID.p8" asc-issuer-id r2env.sh ios-dist.key ios-dist.pem; do
  [ -f "$SECRETS/$f" ] || die "missing $SECRETS/$f"
done
if [ "$STAGE_ONLY" = 0 ]; then
  docker info >/dev/null 2>&1 || die "Docker is not running"
fi
if [ $STAGE_ONLY = 1 ] && [ -z "$PUBLISH_META_DIR" ]; then
  die "--stage-only requires --publish-meta-dir"
fi
if [ $DRY_RUN = 0 ]; then
  # Fail now, not after the builds, if the upload keys cannot reach the bucket.
  (. "$SECRETS/r2env.sh" && aws s3 ls "$R2_BUCKET_PREFIX/latest-mac.yml" --endpoint-url "$R2_ENDPOINT" >/dev/null) \
    || die "the R2 keys in $SECRETS/r2env.sh cannot read the release bucket"
fi

# --- Source -------------------------------------------------------------------------------
if [ ! -e "$WORKTREE/.git" ]; then
  mkdir -p "$(dirname "$WORKTREE")"
  git clone -q "$(git -C "$REPO" remote get-url origin)" "$WORKTREE"
fi
cd "$WORKTREE"
git fetch -q origin
git checkout -q -f --detach "$REF"
# Keep dependency and build caches; everything else starts clean.
git clean -q -fdx -e node_modules -e target
SHA="$(git rev-parse HEAD)"
log "Source: $(git log --oneline -1)"

NODE_VERSION="$(jq -r .engines.node package.json)"
vp env install "$NODE_VERSION" >/dev/null
# vp can resolve a newer 26.x than engines.node; the CLI executable build requires the exact one.
export VP_NODE_VERSION="$NODE_VERSION" PATH="$HOME/.local/share/vite-plus/js_runtime/node/$NODE_VERSION/bin:$PATH"
[ "$(node --version)" = "v$NODE_VERSION" ] || die "could not activate Node $NODE_VERSION"

cp .env.example .env
vp install >/dev/null

# --- Version ------------------------------------------------------------------------------
# As in release-slop3.yml: upstream's version plus one more than the highest S3 counter on
# the feed or the s3-v* tags (unless --version was passed by the calling workflow).
if [ -n "$EXPLICIT_VERSION" ]; then
  VERSION="$EXPLICIT_VERSION"
else
  BASE="$(jq -r .version apps/desktop/package.json)"
  ON_FEED="$(curl -fsS "$FEED_URL/latest-mac.yml" | sed -nE "s#^version: *${BASE//./\\.}-s3\.([0-9]+)\$#\1#p" || true)"
  ON_TAGS="$(git ls-remote --tags origin "refs/tags/s3-v${BASE}-s3.*" | sed -nE 's#.*-s3\.([0-9]+)$#\1#p')"
  LAST="$(printf '%s\n%s\n' "$ON_FEED" "$ON_TAGS" | grep -E '^[0-9]+$' | sort -n | tail -1 || true)"
  VERSION="${BASE}-s3.$(( ${LAST:-0} + 1 ))"
fi
node scripts/update-release-package-versions.ts "$VERSION" >/dev/null

OUT_ROOT="$HOME/slop3-release-out"
OUT="$OUT_ROOT/$VERSION"
rm -rf "$OUT"
mkdir -p "$OUT/cli" "$OUT/desktop" "$OUT/ios" "$OUT/logs" "$CACHE"
# Each release leaves about 1.2 GB here, and everything it publishes is already on R2, so keep
# only the newest few folders (this one included) for debugging.
ls -1dt "$OUT_ROOT"/*/ | tail -n +4 | while IFS= read -r old; do rm -rf "$old"; done
log "Releasing S3 Code $VERSION ($([ $DRY_RUN = 1 ] && echo 'dry run' || echo 'for real')) -> $OUT"
PREVIOUS="$(curl -fsS "$FEED_URL/latest-mac.yml" | sed -n 's/^releaseCommit: //p' || true)"

# --- Signing material -----------------------------------------------------------------------
P12_PASS="$(openssl rand -hex 16)"
KEYCHAIN="$OUT/ios-signing.keychain-db"
ORIGINAL_KEYCHAINS=()
while IFS= read -r k; do ORIGINAL_KEYCHAINS+=("$(echo "$k" | tr -d ' "')"); done < <(security list-keychains -d user)
cleanup() {
  security list-keychains -d user -s "${ORIGINAL_KEYCHAINS[@]}" 2>/dev/null || true
  security delete-keychain "$KEYCHAIN" 2>/dev/null || true
  rm -f "$OUT"/*.p12
  jobs -p | xargs kill 2>/dev/null || true
}
trap cleanup EXIT

# macOS imports only legacy-encrypted .p12 files. OpenSSL 3+ needs -legacy for that; the
# LibreSSL in /usr/bin rejects the flag and always writes them that way.
p12_export() { openssl pkcs12 -export -legacy "$@" 2>/dev/null || openssl pkcs12 -export "$@"; }
p12_export -inkey "$SECRETS/devid.key" -in "$SECRETS/devid.pem" \
  -out "$OUT/devid.p12" -passout "pass:$P12_PASS" -name "slop3 Developer ID"

if [ $IOS = 1 ]; then
  p12_export -inkey "$SECRETS/ios-dist.key" -in "$SECRETS/ios-dist.pem" \
    -out "$OUT/ios-dist.p12" -passout "pass:$P12_PASS" -name "slop3 Apple Distribution"
  # A throwaway keychain so codesign never prompts and the login keychain stays untouched.
  # It joins the search list before the parallel jobs start: electron-builder edits that list too.
  security create-keychain -p "$P12_PASS" "$KEYCHAIN"
  security set-keychain-settings -lut 7200 "$KEYCHAIN"
  security unlock-keychain -p "$P12_PASS" "$KEYCHAIN"
  security import "$OUT/ios-dist.p12" -k "$KEYCHAIN" -P "$P12_PASS" -T /usr/bin/codesign -T /usr/bin/security >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$P12_PASS" "$KEYCHAIN" >/dev/null
  security list-keychains -d user -s "$KEYCHAIN" "${ORIGINAL_KEYCHAINS[@]}"

  # Install the App Store profiles where Xcode looks, and map bundle ID -> profile name.
  PROFILE_DIR="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
  mkdir -p "$PROFILE_DIR"
  echo '{}' > "$OUT/ios/profiles.json"
  PROFILE_EXPORT=""
  for p in "$SECRETS"/ios-*.mobileprovision; do
    plist="$(security cms -D -i "$p")"
    uuid="$(plutil -extract UUID raw - <<<"$plist")"
    name="$(plutil -extract Name raw - <<<"$plist")"
    bundle="$(plutil -extract Entitlements.application-identifier raw - <<<"$plist")"
    bundle="${bundle#"$TEAM_ID".}"
    cp "$p" "$PROFILE_DIR/$uuid.mobileprovision"
    jq --arg b "$bundle" --arg n "$name" '. + {($b): $n}' "$OUT/ios/profiles.json" > "$OUT/ios/profiles.tmp"
    mv "$OUT/ios/profiles.tmp" "$OUT/ios/profiles.json"
    PROFILE_EXPORT+="<key>$bundle</key><string>$name</string>"
  done

  # Build numbers only have to increase per app version; one more than any upload so far.
  LAST_BUILD="$(node "$HERE/asc.mjs" GET "/v1/builds?filter[app]=$ASC_APP_ID&sort=-uploadedDate&limit=50" | jq '[.data[].attributes.version | tonumber] | max // 0')"
  IOS_BUILD=$(( LAST_BUILD + 1 ))
fi

# --- Jobs -----------------------------------------------------------------------------------
linux_job() {
  docker build -q -t slop3-release-linux -f "$HERE/linux.Dockerfile" "$HERE" >/dev/null
  git -C "$WORKTREE" archive "$SHA" | docker run --rm -i \
    -e VERSION="$VERSION" -e ARCH=arm64 -e RUST_TARGET=aarch64-unknown-linux-gnu \
    -e CARGO_TARGET_DIR=/cache/cargo-target -e npm_config_store_dir=/cache/pnpm-store \
    -v slop3-release-linux-cache:/cache \
    -v slop3-release-linux-cargo:/root/.cargo/registry \
    -v slop3-release-linux-vp:/root/.local/share/vite-plus \
    -v "$OUT/cli-linux:/out" \
    -v "$HERE/linux-build.sh:/linux-build.sh:ro" \
    slop3-release-linux bash /linux-build.sh
  mv "$OUT"/cli-linux/* "$OUT/cli/"
}

# The darwin server and the desktop app build into the same dist folders, so one after the other.
mac_job() {
  cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target aarch64-apple-darwin
  vp run --filter t3 build
  node scripts/apply-web-brand-assets.ts production apps/server/dist/client
  node apps/server/scripts/cli.ts build-exe --verbose
  mkdir -p "$OUT/resource-monitor/darwin-arm64"
  cp native/resource-monitor/target/aarch64-apple-darwin/release/t3-resource-monitor "$OUT/resource-monitor/darwin-arm64/"
  node scripts/build-cli-archive.ts --platform mac --arch arm64 --version "$VERSION" \
    --resource-monitor-dir "$OUT/resource-monitor" --output-dir "$OUT/cli-mac"
  node scripts/smoke-cli-archive.ts --archive "$OUT"/cli-mac/* --expect-version "$VERSION"
  mv "$OUT"/cli-mac/* "$OUT/cli/"

  CSC_LINK="$OUT/devid.p12" CSC_KEY_PASSWORD="$P12_PASS" \
  APPLE_API_KEY="$SECRETS/AuthKey_$ASC_KEY_ID.p8" APPLE_API_KEY_ID="$ASC_KEY_ID" \
  APPLE_API_ISSUER="$(cat "$SECRETS/asc-issuer-id")" \
  T3CODE_APPLE_TEAM_ID="$TEAM_ID" T3CODE_MACOS_PROVISIONING_PROFILE="$SECRETS/slop3-desktop.provisionprofile" \
  T3CODE_DESKTOP_APP_ID=com.alexgodfrey.slop3.desktop T3CODE_DESKTOP_PRODUCT_NAME=slop3 \
  T3CODE_DESKTOP_UPDATE_URL="$FEED_URL" T3CODE_DESKTOP_OUTPUT_DIR="$OUT/desktop" \
    vp run dist:desktop:artifact --platform mac --target dmg --arch arm64 --build-version "$VERSION" --signed --verbose

  local app_dir
  app_dir="$(mktemp -d)"
  ditto -x -k "$OUT"/desktop/*-arm64.zip "$app_dir"
  spctl -a -vv -t exec "$app_dir"/*.app
  xcrun stapler validate "$app_dir"/*.app
  rm -rf "$app_dir"
}

ios_job() {
  cd apps/mobile
  # The `slop3` profile in eas.json, minus EAS.
  export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 LANG=en_US.UTF-8 NODE_OPTIONS=--max-old-space-size=4096 \
    T3CODE_MOBILE_APP_NAME="S3 Code" T3CODE_MOBILE_IOS_BUNDLE_ID=com.alexgodfrey.slop3 \
    T3CODE_MOBILE_APPLE_TEAM_ID="$TEAM_ID" T3CODE_MOBILE_EAS_OWNER=godfreyy T3CODE_MOBILE_EAS_SLUG=slop3 \
    T3CODE_MOBILE_EAS_PROJECT_ID=31314546-737b-4c5f-b389-7530b4c02aaa
  if [ $DRY_RUN = 0 ]; then export T3CODE_MOBILE_DEFER_TESTFLIGHT=1; fi
  npx expo prebuild --clean --platform ios
  node "$HERE/sign-ios-project.mjs" ios/S3Code.xcodeproj/project.pbxproj "$OUT/ios/profiles.json" "$TEAM_ID"
  for plist in ios/*/Info.plist; do
    if plutil -extract CFBundleVersion raw "$plist" >/dev/null 2>&1; then
      plutil -replace CFBundleVersion -string "$IOS_BUILD" "$plist"
    fi
  done

  xcodebuild -workspace ios/S3Code.xcworkspace -scheme S3Code -configuration Release \
    -destination generic/platform=iOS -derivedDataPath "$CACHE/ios-derived-data" \
    -archivePath "$OUT/ios/S3Code.xcarchive" \
    CURRENT_PROJECT_VERSION="$IOS_BUILD" OTHER_CODE_SIGN_FLAGS="--keychain $KEYCHAIN" \
    archive

  cat > "$OUT/ios/ExportOptions.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict>$PROFILE_EXPORT</dict>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
EOF
  xcodebuild -exportArchive -archivePath "$OUT/ios/S3Code.xcarchive" \
    -exportOptionsPlist "$OUT/ios/ExportOptions.plist" -exportPath "$OUT/ios/export"

  if [ $DRY_RUN = 0 ]; then
    local app_version archive_info="$OUT/ios/S3Code.xcarchive/Info.plist"
    app_version="$(plutil -extract ApplicationProperties.CFBundleShortVersionString raw "$archive_info")" || return 1
    [ "$(plutil -extract ApplicationProperties.CFBundleVersion raw "$archive_info")" = "$IOS_BUILD" ] || die "unexpected iOS build number"
    API_PRIVATE_KEYS_DIR="$SECRETS" xcrun altool --upload-app -t ios -f "$OUT"/ios/export/*.ipa \
      --apiKey "$ASC_KEY_ID" --apiIssuer "$(cat "$SECRETS/asc-issuer-id")" || return 1
    cd "$WORKTREE" || return 1
    node scripts/release-local/testflight.ts --app-version "$app_version" --build "$IOS_BUILD" --release "$VERSION"
  fi
}

# An agent (opencode on OpenCode Go) turns the commits into descriptive notes (changelog.txt,
# emailed to S3 Connect users); without the key it falls back to the plain commit list.
notes_job() {
  OPENCODE_API_KEY="$(cat "$SECRETS/opencode-api-key" 2>/dev/null || true)" \
    node scripts/release-local/changelog.ts --release "$VERSION" --previous "$PREVIOUS" --output "$OUT" --describe
}

run() {
  local name="$1" start=$SECONDS
  if ( "${name}_job" ) >"$OUT/logs/$name.log" 2>&1; then
    log "$name done in $(( (SECONDS - start) / 60 ))m$(( (SECONDS - start) % 60 ))s"
  else
    log "$name FAILED after $(( SECONDS - start ))s; last lines of $OUT/logs/$name.log:"
    tail -30 "$OUT/logs/$name.log" >&2
    return 1
  fi
}

START=$SECONDS
log "Writing release notes and building $([ $STAGE_ONLY = 0 ] && echo 'linux-arm64, ')macOS (server + desktop)$([ $IOS = 1 ] && echo ' and iOS'); logs in $OUT/logs"
pids=()
run notes & pids+=($!)
if [ "$STAGE_ONLY" = 0 ]; then
  run linux & pids+=($!)
fi
run mac & pids+=($!)
[ $IOS = 1 ] && { run ios & pids+=($!); }
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[ $failed = 0 ] || die "a build failed; nothing was published"
log "All builds done in $(( (SECONDS - START) / 60 ))m$(( (SECONDS - START) % 60 ))s"
grep -q '^warning: no descriptive' "$OUT/logs/notes.log" && log "Release notes fell back to the commit list; see $OUT/logs/notes.log"
awk '/^Every change:/{exit} {print}' "$OUT/changelog.txt"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  awk '/^Every change:/{exit} {print}' "$OUT/changelog.txt" | sed 's/^/    /' >> "$GITHUB_STEP_SUMMARY"
fi

(cd "$OUT/cli" && shasum -a 256 t3-* > SHA256SUMS && cat SHA256SUMS)

[ -s "$OUT/desktop/latest-mac.yml" ] || die "missing macOS update manifest"
cat "$OUT/notes.yml" >> "$OUT/desktop/latest-mac.yml"
if [ $DRY_RUN = 1 ]; then
  log "Dry run: nothing published. Artifacts are in $OUT"
  exit 0
fi

# --- Publish --------------------------------------------------------------------------------
# Server archives and installers first, every latest*.yml last, so no client or server ever
# reads a feed that names a version whose files are missing.
# shellcheck source=/dev/null
. "$SECRETS/r2env.sh"
export AWS_RETRY_MODE=adaptive AWS_MAX_ATTEMPTS=10
put() { aws s3 cp "$1" "$R2_BUCKET_PREFIX/$2" --endpoint-url "$R2_ENDPOINT" --only-show-errors "${@:3}"; }
put "$OUT/changelog.txt" "v$VERSION/changelog.txt" --content-type 'text/plain; charset=utf-8'
if [ $STAGE_ONLY = 1 ]; then
  log "Staging $VERSION artifacts to $FEED_URL"
  for f in "$OUT"/cli/t3-*; do put "$f" "v$VERSION/$(basename "$f")"; done
  for f in "$OUT"/desktop/*-arm64.zip "$OUT"/desktop/*-arm64.zip.blockmap "$OUT"/desktop/*-arm64.dmg "$OUT"/desktop/*-arm64.dmg.blockmap; do
    put "$f" "$(basename "$f")"
  done
  dmg_files=("$OUT"/desktop/*-arm64.dmg)
  [ "${#dmg_files[@]}" -eq 1 ] || die "expected one arm64 dmg in $OUT/desktop"
  mkdir -p "$PUBLISH_META_DIR"
  cp "$OUT/cli/SHA256SUMS" "$PUBLISH_META_DIR/SHA256SUMS.local"
  cp "$OUT/notes.yml" "$OUT/changelog.txt" "$PUBLISH_META_DIR/"
  cp "$OUT/desktop/latest-mac.yml" "$PUBLISH_META_DIR/latest-mac.yml"
  printf '%s\n' "$(basename "${dmg_files[0]}")" > "$PUBLISH_META_DIR/desktop-dmg-name"
  log "Staged S3 Code $VERSION in $(( (SECONDS - START) / 60 ))m$(( (SECONDS - START) % 60 ))s"
  if [ $IOS = 1 ]; then
    echo "  iOS: build $IOS_BUILD processed with TestFlight notes"
  fi
  exit 0
fi

log "Publishing $VERSION to $FEED_URL"
for f in "$OUT"/cli/*; do put "$f" "v$VERSION/$(basename "$f")"; done
for f in "$OUT"/desktop/*-arm64.zip "$OUT"/desktop/*-arm64.zip.blockmap "$OUT"/desktop/*-arm64.dmg "$OUT"/desktop/*-arm64.dmg.blockmap; do
  put "$f" "$(basename "$f")"
done
put "$(ls "$OUT"/desktop/*-arm64.dmg)" slop3-latest-arm64.dmg
released="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
# latest-linux.yml names the linux-x64 version, which this script does not build; leave it alone.
printf "version: %s\nfiles: []\nreleaseDate: '%s'\n" "$VERSION" "$released" > "$OUT/latest-linux-arm64.yml"
cat "$OUT/notes.yml" >> "$OUT/latest-linux-arm64.yml"
put "$OUT/changelog.txt" changelog.txt --cache-control no-cache --content-type 'text/plain; charset=utf-8'
put "$OUT/latest-linux-arm64.yml" latest-linux-arm64.yml --cache-control no-cache --content-type text/yaml
put "$OUT/desktop/latest-mac.yml" latest-mac.yml --cache-control no-cache --content-type text/yaml

for feed in latest-mac.yml latest-linux-arm64.yml; do
  curl -fsS "$FEED_URL/$feed" | grep -qx "version: $VERSION" || die "$feed does not name $VERSION"
done

git tag "s3-v$VERSION" "$SHA"
# A GitHub token in the secrets folder, when present: the self-hosted runner's job cannot read
# gh's token from the keychain.
if [ -f "$SECRETS/github-token" ]; then
  GH_TOKEN="$(cat "$SECRETS/github-token")" git -c credential.helper= \
    -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' \
    push -q origin "s3-v$VERSION" || echo "warning: could not push tag s3-v$VERSION" >&2
else
  git push -q origin "s3-v$VERSION" || echo "warning: could not push tag s3-v$VERSION" >&2
fi

if [ -f "$SECRETS/cloudflare-email-token" ] && [ -f "$SECRETS/clerk-secret-key" ]; then
  CLOUDFLARE_EMAIL_TOKEN="$(cat "$SECRETS/cloudflare-email-token")" CLERK_SECRET_KEY="$(cat "$SECRETS/clerk-secret-key")" \
    node scripts/release-local/email.mjs "$OUT/changelog.txt" || echo "warning: could not email S3 Connect users" >&2
else
  echo "warning: no cloudflare-email-token or clerk-secret-key in $SECRETS; skipped the release email" >&2
fi

log "Released S3 Code $VERSION in $(( (SECONDS - START) / 60 ))m$(( (SECONDS - START) % 60 ))s"
echo "  Desktop: $FEED_URL/slop3-latest-arm64.dmg"
if [ $IOS = 1 ]; then
  echo "  iOS: build $IOS_BUILD processed with TestFlight notes"
fi
