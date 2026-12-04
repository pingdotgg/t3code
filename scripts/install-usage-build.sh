#!/bin/bash
# Installs or updates T3 Code (Usage Build) on an Apple Silicon Mac from its release feed.
set -euo pipefail

feed="${T3_USAGE_BUILD_FEED:-__FEED__}"

if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  echo "T3 Code (Usage Build) needs a Mac with Apple Silicon." >&2
  exit 1
fi

work="$(mktemp -d)"
mount="$work/mount"
cleanup() {
  hdiutil detach "$mount" -force >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

curl -fsSL "$feed/latest.json" -o "$work/latest.json"
artifact="$(plutil -extract artifact raw -o - "$work/latest.json")"
sha256="$(plutil -extract sha256 raw -o - "$work/latest.json")"
version="$(plutil -extract version raw -o - "$work/latest.json")"

echo "Downloading T3 Code (Usage Build) $version..."
curl -fL --progress-bar "$feed/$artifact" -o "$work/installer.dmg"
if [ "$(shasum -a 256 "$work/installer.dmg" | cut -d ' ' -f 1)" != "$sha256" ]; then
  echo "The download does not match its checksum. Nothing was installed." >&2
  exit 1
fi

mkdir "$mount"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mount" "$work/installer.dmg" >/dev/null
bundle="$(find "$mount" -maxdepth 1 -name '*.app' | head -n 1)"
if [ -z "$bundle" ]; then
  echo "The download contains no app. Nothing was installed." >&2
  exit 1
fi
name="$(basename "$bundle" .app)"
target="${T3_USAGE_BUILD_APPLICATIONS:-/Applications}/$name.app"

is_running() {
  [ "$(osascript -e 'on run argv' -e 'return running of application (item 1 of argv)' -e 'end run' "$target")" = "true" ]
}

if is_running; then
  echo "Closing the running copy..."
  osascript -e "quit app \"$name\"" >/dev/null 2>&1 || true
  for _ in $(seq 1 60); do
    is_running || break
    sleep 0.5
  done
  if is_running; then
    echo "$name is still running. Quit it, then run this again." >&2
    exit 1
  fi
fi

# Copy beside the target first so a failed copy leaves the installed app in place.
staged="$(dirname "$target")/.$name.installing.app"
rm -rf "$staged"
ditto "$bundle" "$staged"
backup="$(dirname "$target")/.$name.previous.app"
rm -rf "$backup"
if [ -d "$target" ]; then mv "$target" "$backup"; fi
if ! mv "$staged" "$target"; then
  [ ! -d "$backup" ] || mv "$backup" "$target"
  echo "Installation failed; the previous app was restored." >&2
  exit 1
fi
rm -rf "$backup"
xattr -dr com.apple.quarantine "$target" 2>/dev/null || true

echo "Installed $name $version."
[ -n "${T3_USAGE_BUILD_NO_OPEN:-}" ] || open "$target"
