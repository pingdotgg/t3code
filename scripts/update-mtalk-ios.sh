#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MOBILE_DIR="$REPO_ROOT/apps/mobile"
BUNDLE_ID="com.markwai.mtalk"

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

if [ -f "$REPO_ROOT/.env.mtalk.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$REPO_ROOT/.env.mtalk.local"
  set +a
  if [ -n "${MTALK_GITHUB_CLIENT_ID:-}" ] && [ -z "${EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID:-}" ]; then
    export EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID="$MTALK_GITHUB_CLIENT_ID"
  fi
fi

if [ -d "/opt/homebrew/bin" ]; then
  export PATH="/opt/homebrew/bin:$PATH"
fi

CLEAN_PREBUILD="${MTALK_IOS_PREBUILD:-0}"
DEVICE_QUERY="${MTALK_IOS_DEVICE:-}"

for arg in "$@"; do
  case "$arg" in
    --clean|--prebuild) CLEAN_PREBUILD=1 ;;
    *) DEVICE_QUERY="$arg" ;;
  esac
done

# Resolve Apple Developer Team ID from env or Keychain Apple Development certificate.
TEAM_ID="${MTALK_IOS_TEAM_ID:-}"
if [ -z "$TEAM_ID" ]; then
  TEAM_ID="$(
    security find-certificate -c "Apple Development:" -p 2>/dev/null \
      | openssl x509 -noout -subject 2>/dev/null \
      | sed -n 's/.*OU=\([^,\/]*\).*/\1/p' \
      | head -n 1 \
      | tr -d '[:space:]'
  )"
fi

if [ -z "$TEAM_ID" ]; then
  echo "Could not detect an Apple Development Team ID from Keychain." >&2
  echo "Sign in to Xcode with your Apple Developer account or set MTALK_IOS_TEAM_ID=<TEAM_ID>." >&2
  exit 1
fi

# Resolve target physical iOS device via devicectl JSON output.
DEVICE_JSON="$(mktemp)"
trap 'rm -f "$DEVICE_JSON"' EXIT
xcrun devicectl list devices --json-output "$DEVICE_JSON" >/dev/null

DEVICE_INFO="$(
  python3 - "$DEVICE_JSON" "$DEVICE_QUERY" <<'PY'
import json, sys

data = json.load(open(sys.argv[1]))
query = sys.argv[2].strip().lower()

physical = []
for d in data.get("result", {}).get("devices", []):
    hw = d.get("hardwareProperties", {})
    conn = d.get("connectionProperties", {})
    dp = d.get("deviceProperties", {})
    if hw.get("reality") != "physical" or hw.get("platform") != "iOS":
        continue
    if conn.get("pairingState") != "paired":
        continue
    udid = hw.get("udid") or ""
    if not udid:
        continue
    physical.append({
        "name": dp.get("name") or udid,
        "udid": udid,
        "connected": conn.get("tunnelState") in ("connected", "available"),
        "transport": conn.get("transportType") or "unknown",
    })

if not physical:
    sys.stderr.write("No paired physical iOS devices found. Connect your iPhone/iPad and unlock it.\n")
    sys.exit(1)

if query:
    matches = [
        d for d in physical
        if query == d["udid"].lower() or query in d["name"].lower()
    ]
    if len(matches) == 1:
        chosen = matches[0]
    elif len(matches) == 0:
        sys.stderr.write(f"No physical iOS device matching '{sys.argv[2]}'. Available:\n")
        for d in physical:
            sys.stderr.write(f"  - {d['name']} ({d['udid']})\n")
        sys.exit(1)
    else:
        sys.stderr.write(f"Multiple physical iOS devices match '{sys.argv[2]}'. Pass an exact UDID:\n")
        for d in matches:
            sys.stderr.write(f"  - {d['name']} ({d['udid']})\n")
        sys.exit(1)
else:
    connected = [d for d in physical if d["connected"]]
    pool = connected if connected else physical
    if len(pool) == 1:
        chosen = pool[0]
    else:
        sys.stderr.write("Multiple physical iOS devices found. Specify one via MTALK_IOS_DEVICE=<name-or-udid>:\n")
        for d in pool:
            sys.stderr.write(f"  - {d['name']} ({d['udid']}, {d['transport']})\n")
        sys.exit(1)

print(f"{chosen['udid']}\t{chosen['name']}\t{chosen['transport']}")
PY
)"

IFS=$'\t' read -r DEVICE_UDID DEVICE_NAME DEVICE_TRANSPORT <<<"$DEVICE_INFO"
echo "==> Target iOS device: $DEVICE_NAME ($DEVICE_UDID via $DEVICE_TRANSPORT), Team: $TEAM_ID"

# EXConstants regenerates app.config during every Xcode build, including incremental builds.
export MTALK_MOBILE_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD)"
export MTALK_MOBILE_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

cd "$MOBILE_DIR"

if [ "$CLEAN_PREBUILD" = "1" ] || [ ! -d "$MOBILE_DIR/ios/mTalk.xcworkspace" ]; then
  if ! command -v pod >/dev/null 2>&1; then
    echo "CocoaPods ('pod') not found on PATH. Install with: brew install cocoapods" >&2
    exit 1
  fi
  echo "==> Running Expo iOS prebuild + CocoaPods..."
  APP_VARIANT=production EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform ios
fi

# Ensure Automatic signing + Team ID are configured on all mTalk targets (idempotent).
python3 - "$MOBILE_DIR/ios/mTalk.xcodeproj/project.pbxproj" "$TEAM_ID" <<'PY'
import re, sys

pbx_path, team_id = sys.argv[1], sys.argv[2]
text = open(pbx_path).read()

def patch_block(match: re.Match[str]) -> str:
    block = match.group(0)
    if "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk" not in block:
        return block
    if "DEVELOPMENT_TEAM =" in block:
        block = re.sub(r"DEVELOPMENT_TEAM = [^;]+;", f"DEVELOPMENT_TEAM = {team_id};", block)
    else:
        block = block.replace(
            "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            f"DEVELOPMENT_TEAM = {team_id};\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            1,
        )
    if "CODE_SIGN_STYLE =" not in block:
        block = block.replace(
            "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            "CODE_SIGN_STYLE = Automatic;\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            1,
        )
    return block

updated = re.sub(r"buildSettings = \{[^}]*\};", patch_block, text, flags=re.S)
open(pbx_path, "w").write(updated)
PY

echo "==> Building signed mTalk iOS Release app..."
APP_VARIANT=production xcodebuild \
  -workspace "$MOBILE_DIR/ios/mTalk.xcworkspace" \
  -scheme mTalk \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$MOBILE_DIR/ios/build" \
  -allowProvisioningUpdates \
  build

BUILT_APP="$MOBILE_DIR/ios/build/Build/Products/Release-iphoneos/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

node "$REPO_ROOT/scripts/mtalk/mobile-build-info.ts" --verify "$BUILT_APP/EXConstants.bundle/app.config"

echo "==> Installing mTalk onto $DEVICE_NAME..."
xcrun devicectl device install app --device "$DEVICE_UDID" "$BUILT_APP"

if [ "${MTALK_RELAUNCH:-1}" = "1" ]; then
  echo "==> Launching mTalk on $DEVICE_NAME..."
  if ! xcrun devicectl device process launch --device "$DEVICE_UDID" "$BUNDLE_ID"; then
    echo "==> Installed cleanly; unlock $DEVICE_NAME and open mTalk."
  fi
fi

echo "==> Updated mTalk on $DEVICE_NAME successfully."
