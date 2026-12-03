#!/usr/bin/env bash
# The Mac app's Info.plist, before and after it is signed: its id is the fork's (fork/ids.ts), its copyright line says it
# is unofficial, no text macOS asks with names T3, every text it needs is there (macOS ends an app that asks without one),
# and there is no update feed (Resources/app-update.yml): it is updated from its source, never from a release.
# usage: plist.sh <Invincible.app>            before it is signed
#        plist.sh --check <Invincible.app>    of one that is signed
set -euo pipefail
ID=sh.invincible.desk
NEEDED=(NSLocalNetworkUsageDescription NSCalendarsUsageDescription NSCameraUsageDescription NSMicrophoneUsageDescription NSAppleEventsUsageDescription NSScreenCaptureUsageDescription)
CHECK=; [ "${1:-}" = --check ] && { CHECK=1; shift; }
APP=${1:?app} PLIST=${1:?app}/Contents/Info.plist
has() { /usr/libexec/PlistBuddy -c "Print :$1" "$PLIST" >/dev/null 2>&1; }
[ -n "$CHECK" ] || /usr/libexec/PlistBuddy -c "Set :NSHumanReadableCopyright Unofficial. Derived from MIT-licensed source, © 2026 T3 Tools Inc." "$PLIST"
wrong=0
[ "$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$PLIST")" = "$ID" ] || { echo "$PLIST isn't $ID's" >&2; wrong=1; }
for key in "${NEEDED[@]}"; do has "$key" || { echo "$PLIST has no $key" >&2; wrong=1; }; done
if /usr/bin/plutil -convert json -o - "$PLIST" | grep -q 'T3 Code'; then echo "$PLIST still names T3 Code" >&2; wrong=1; fi
[ ! -e "$APP/Contents/Resources/app-update.yml" ] || { echo "$APP has an update feed" >&2; wrong=1; }
exit $wrong
