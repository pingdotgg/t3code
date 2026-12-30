#!/bin/bash
# Replays recorded pill speech through VoiceEndpointing.swift, and checks StopSignal.swift,
# RequestLines.swift,
# CursorStyle.swift, FrameTiling.swift, SessionPill.swift, ControlKeyGesture.swift,
# TandemGeometry.swift, TandemCardPlacement.swift, TandemCallHearing.swift, TandemCall.swift,
# ScreenLock.swift, SpeechRelay.swift (Apple's recognizer, on files of the system's voice)
# and ReplyPlayer.swift (rendered to memory, silent).
# macOS only.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
# The recognizer serves only a bundle, and this one must not be the app's.
plutil -create xml1 "$output/Info.plist"
plutil -insert CFBundleIdentifier -string com.trulyfree.thehub.desktop-control-tests "$output/Info.plist"
xcrun swiftc -swift-version 5 -module-cache-path "$output/module-cache" \
  "$root/VoiceEndpointing.swift" "$root/StopSignal.swift" \
  "$root/RequestLines.swift" "$root/CursorStyle.swift" \
  "$root/FrameTiling.swift" "$root/SessionPill.swift" "$root/ControlKeyGesture.swift" \
  "$root/CursorSprites.swift" "$root/NamedPointerSprite.swift" "$root/TandemGeometry.swift" \
  "$root/TandemCardPlacement.swift" "$root/ReplyPlayer.swift" "$root/SpokenTurn.swift" \
  "$root/TandemCallHearing.swift" "$root/TandemCall.swift" "$root/SpeechRelay.swift" \
  "$root/ScreenLock.swift" "$root/PointerLease.swift" \
  "$root/tests/CursorStyleTests.swift" "$root/tests/TandemCallTests.swift" \
  "$root/tests/SpeechRelayTests.swift" "$root/tests/ScreenLockTests.swift" \
  "$root/tests/PointerLeaseTests.swift" \
  "$root/tests/main.swift" -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$output/Info.plist" \
  -o "$output/helper-tests"
"$output/helper-tests"
