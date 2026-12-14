#!/usr/bin/env bash
# Replaces /Applications/T3 Code (Nightly).app on this Mac with a fork desktop release from kargnas/t3code.
# The swap runs as a one-shot LaunchAgent in the GUI session: an app started from SSH cannot use the
# login Keychain, and a caller whose own session runs inside this app dies when the app quits.
# Usage: scripts/fork-install-desktop.sh <version> [delay-seconds]
#   another Mac: ssh <mac> 'bash -s -- <version>' < scripts/fork-install-desktop.sh
set -euo pipefail

version=$1
delay=${2:-0}
dir=~/t3code-swap-$version
zip=T3-Code-$version-arm64.zip
release=https://github.com/kargnas/t3code/releases/download/v$version
label=as.kargn.t3code-swap
uid=$(id -u)

mkdir -p "$dir"
cd "$dir"
curl -fsSL -o nightly-mac.yml "$release/nightly-mac.yml"
[[ -f $zip ]] || curl -fsSL -o "$zip" "$release/$zip"
[[ $(openssl dgst -sha512 -binary "$zip" | base64) == "$(awk '/^sha512:/{print $2}' nightly-mac.yml)" ]] ||
  { rm -f "$zip"; echo "checksum mismatch" >&2; exit 1; }
rm -rf new
ditto -x -k "$zip" new
codesign --verify --deep --strict "new/T3 Code (Nightly).app"
grep -q "owner: kargnas" "new/T3 Code (Nightly).app/Contents/Resources/app-update.yml"

cat > swap.sh <<'SWAP'
#!/bin/bash
set -u
dir=$1
delay=$2
app="/Applications/T3 Code (Nightly).app"
# LaunchServices follows a moved bundle, so `open` would start the old copy unless it is unregistered.
lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
exec >>"$dir/swap.log" 2>&1
echo "start $(date)"
sleep "$delay"

app_pid() { launchctl list | awk '/application\.com\.t3tools\.t3code\./ && $1 != "-" {print $1; exit}'; }
port_open() { lsof -nP -iTCP:3773 -sTCP:LISTEN >/dev/null 2>&1; }
stop_app() {
  local pid
  pid=$(app_pid)
  [[ -n $pid ]] && kill -TERM "$pid"
  for _ in $(seq 150); do
    [[ -z $(app_pid) ]] && ! port_open && return 0
    sleep 2
  done
  return 1
}
start_app() {
  "$lsregister" -f "$app"
  /usr/bin/open -a "$app"
  for _ in $(seq 150); do
    local pid exe
    pid=$(app_pid)
    if [[ -n $pid ]] && port_open; then
      exe=$(lsof -p "$pid" 2>/dev/null | awk '$4 == "txt" && /MacOS\/T3 Code/' | sed -E 's/.* (\/.*)$/\1/' | head -1)
      echo "running pid $pid from $exe"
      [[ $exe == "$app/Contents/MacOS/"* ]] && return 0
      return 1
    fi
    sleep 2
  done
  return 1
}

if ! stop_app; then
  [[ -z $(app_pid) ]] && /usr/bin/open -a "$app"
  echo "result: failed, the running app did not quit"
  exit 1
fi
mkdir -p "$dir/db"
for f in statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm; do
  [[ -f ~/.t3/userdata/$f ]] && cp -c ~/.t3/userdata/$f "$dir/db/"
done
old=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist")
mv "$app" "$dir/old-$old.app"
"$lsregister" -u "$dir/old-$old.app"
mv "$dir/new/T3 Code (Nightly).app" "$app"
if start_app; then
  echo "result: ok, replaced $old with $(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist")"
  exit 0
fi
echo "new app did not start serving, restoring $old"
stop_app || { echo "result: failed, the new app did not quit; $old is in $dir"; exit 1; }
# The new build may already have migrated the database, which the old build cannot open.
for f in statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm; do
  rm -f ~/.t3/userdata/$f
  [[ -f $dir/db/$f ]] && cp -c "$dir/db/$f" ~/.t3/userdata/
done
mv "$app" "$dir/failed.app"
"$lsregister" -u "$dir/failed.app"
mv "$dir/old-$old.app" "$app"
start_app
echo "result: failed, restored $old"
exit 1
SWAP

cat > "$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array>
    <string>/bin/bash</string><string>$dir/swap.sh</string><string>$dir</string><string>$delay</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
PLIST

rm -f swap.log
launchctl bootout "gui/$uid/$label" 2>/dev/null || true
launchctl bootstrap "gui/$uid" "$dir/$label.plist"
if [[ $delay != 0 ]]; then
  echo "swap starts in ${delay}s; log: $dir/swap.log"
  exit 0
fi
for _ in $(seq 600); do
  grep -q '^result:' swap.log 2>/dev/null && break
  sleep 2
done
cat swap.log
launchctl bootout "gui/$uid/$label" 2>/dev/null || true
grep -q '^result: ok' swap.log
