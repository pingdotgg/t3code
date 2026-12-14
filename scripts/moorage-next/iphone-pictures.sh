#!/usr/bin/env bash
# Photographs the Work screens of the built phone app on an iPhone and an iPad simulator.
#
#   scripts/moorage-next/iphone-pictures.sh <folder for the pictures>
#
# Needs a Mac with Xcode, AXe, and the app built by `node scripts/mobile-native-client.ts ensure ios
# --prepare`. The screens show sample data, so no server is started.
set -euo pipefail

out=$1
mkdir -p "$out"
repo=$(cd "$(dirname "$0")/../.." && pwd)
bundle=com.moorage.next.dev
port=8081
app=$(ls -dt "$HOME"/.cache/t3code/native-clients/artifacts/ios/*/*/MoorageNext.app | head -1)

(cd "$repo/apps/mobile" && APP_VARIANT=development EXPO_NO_TELEMETRY=1 CI=1 \
  node_modules/.bin/expo start --dev-client --scheme moorage-next-dev --localhost --port "$port") \
  >"$out/metro.log" 2>&1 &
metro=$!
trap 'kill "$metro" 2>/dev/null || true' EXIT
for _ in $(seq 1 90); do curl -sf "http://127.0.0.1:$port/status" >/dev/null && break; sleep 2; done
curl --fail --silent --show-error --max-time 900 --output /dev/null \
  "http://127.0.0.1:$port/apps/mobile/index.bundle?platform=ios&dev=true&minify=false"
# The app gives up on this answer after 10 seconds, and the first one takes longer.
for _ in 1 2; do
  curl --silent --show-error --max-time 300 --output /dev/null --header 'expo-platform: ios' \
    --header 'accept: application/expo+json,application/json' \
    --write-out 'manifest: %{http_code} in %{time_total}s\n' "http://127.0.0.1:$port/"
done

# Prints "x y" of the first element whose label starts with the text, or nothing.
centre() {
  axe describe-ui --udid "$udid" 2>/dev/null | python3 -c '
import json, sys
want = sys.argv[1]
def walk(node):
    if isinstance(node, list):
        for child in node: yield from walk(child)
    elif isinstance(node, dict):
        yield node
        yield from walk(node.get("children") or [])
try: screen = json.load(sys.stdin)
except ValueError: sys.exit()
for node in walk(screen):
    label = node.get("AXLabel") or ""
    frame = node.get("frame") or {}
    if label.startswith(want) and frame.get("width", 0) > 0:
        print(int(frame["x"] + frame["width"] / 2), int(frame["y"] + frame["height"] / 2)); break
' "$1" || true
}

# Opens the app on the bundle server. When that answers too slowly the app stays on Expo's own
# start screen, so it is opened again.
open_app() {
  for _ in 1 2 3 4 5; do
    xcrun simctl launch --terminate-running-process "$udid" "$bundle" --initialUrl \
      "http://127.0.0.1:$port?disableOnboarding=1&disableFab=1&disableAutoLaunch=1"
    for try in $(seq 1 60); do
      [ -n "$(centre "Work")" ] && return
      [ "$try" -gt 10 ] && [ -n "$(centre "DEVELOPMENT SERVERS")" ] && break
      sleep 2
    done
    echo "Not open yet on $name"
  done
}

# Taps it, waiting for it to appear.
tap() {
  local spot=""
  for _ in $(seq 1 "${2:-30}"); do
    spot=$(centre "$1")
    [ -n "$spot" ] && break
    sleep 2
  done
  if [ -z "$spot" ]; then
    echo "Nothing labelled '$1' on $name" >&2
    missing="missing-${1//[^A-Za-z0-9]/-}"
    picture "$missing"
    axe describe-ui --udid "$udid" >"$out/$name-$missing.json" 2>&1 || true
    return 1
  fi
  axe tap -x "${spot% *}" -y "${spot#* }" --udid "$udid"
  sleep 3
}

picture() { xcrun simctl io "$udid" screenshot "$out/$name-$1.png"; }

photograph() {
  name=$1
  udid=$(xcrun simctl list devices available -j | python3 -c '
import json, re, sys
runtimes = json.load(sys.stdin)["devices"]
for runtime in sorted(runtimes, key=lambda r: [int(n) for n in re.findall(r"\d+", r)], reverse=True):
    if ".iOS-" not in runtime: continue
    for device in runtimes[runtime]:
        if re.search(sys.argv[1], device["name"]): print(device["udid"]); sys.exit()
' "$2")
  [ -n "$udid" ] || { echo "No simulator matches $2" >&2; return 1; }
  xcrun simctl boot "$udid" || true
  xcrun simctl bootstatus "$udid" -b
  xcrun simctl status_bar "$udid" override --time 9:41 --batteryState charged --batteryLevel 100
  xcrun simctl install "$udid" "$app"
  # Expo's development menu opens by itself on a first launch, and its button covers the screen's.
  for setting in ShowsAtLaunch ShowFloatingActionButton TouchGestureEnabled MotionGestureEnabled; do
    xcrun simctl spawn "$udid" defaults write "$bundle" "EXDevMenu$setting" -bool false
  done
  xcrun simctl spawn "$udid" defaults write "$bundle" EXDevMenuIsOnboardingFinished -bool true
  open_app
  tap "Work"
  picture "1-work"
  tap "128, A trip can be shared"
  picture "2-item"
  if [ "$name" = iphone ]; then tap "Back"; fi
  tap "Milestones"
  picture "3-milestones"
  tap "Share a trip"
  picture "4-milestone"
  xcrun simctl shutdown "$udid"
}

# A step that fails still leaves the pictures of the others, on both devices.
failed=0
photograph iphone '^iPhone [0-9]+( Pro)?$' || failed=1
photograph ipad '^iPad Pro 1[13]' || failed=1
ls "$out"/*-missing-* >/dev/null 2>&1 && failed=1
exit "$failed"
