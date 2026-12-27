#!/bin/bash
# Removes everything the installer added. First choose View → Restore Bundled Frontend in the app,
# since this deletes the folder the app loads. The fork and apps/web/dist stay as they are.
default="$HOME/Library/Application Support/T3 Code Custom Frontend"
state=$default
# The copy inside an installed folder removes that folder, so a test install can't take the real
# one with it.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
if [ -f "$here/config" ] && [ -f "$here/release-key.pub" ]; then state=$here; fi
if [ ! "$state" -ef "$default" ] && [ "$state" != "$default" ]; then
  # Only the default folder has background helpers and a command.
  rm -rf "${state:?}"
  echo "Removed the test install in $state."
  exit 0
fi
for label in local.t3code.custom-frontend.watchdog local.t3code.custom-frontend.prepare local.t3code.custom-frontend.publish local.t3code.custom-frontend.update local.t3code.custom-frontend.service \
  local.t3code.custom-frontend.github; do
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null
  rm -f "$HOME/Library/LaunchAgents/$label.plist"
done
rm -rf "$default"
rm -f "$HOME/.local/bin/t3-frontend"
echo "Uninstalled."
