#!/bin/bash
# Installs Better T3, the unofficial frontend, on a Mac that already has T3 Code (Nightly). It
# downloads finished builds: no checkout, no build tools. To change the code, use setup.sh instead.
#
#   curl -fsSL https://raw.githubusercontent.com/paolo-auletta/better-t3/main/scripts/custom-frontend/get.sh | bash
#
# Safe to rerun. Everything lives in one folder plus a launchd agent and ~/.local/bin/t3-frontend,
# and `t3-frontend uninstall` removes all of it.
#
# Environment overrides: T3CODE_APP (default: the Nightly app), T3CODE_CUSTOM_FRONTEND_STATE (another
# state folder, for tests: installs no launchd agent and no command), T3CODE_SOURCE (a checkout to
# copy the helper from), T3CODE_RELEASES (where builds are downloaded from).
set -euo pipefail

main() {
  local app=${T3CODE_APP:-"/Applications/T3 Code (Nightly).app"}
  local state=${T3CODE_CUSTOM_FRONTEND_STATE:-"$HOME/Library/Application Support/T3 Code Custom Frontend"}
  local testing=${T3CODE_CUSTOM_FRONTEND_STATE:+1}
  local releases=${T3CODE_RELEASES:-https://github.com/paolo-auletta/better-t3/releases/download}
  local raw=https://raw.githubusercontent.com/paolo-auletta/better-t3/main
  local label=local.t3code.custom-frontend.service
  local agents="$HOME/Library/LaunchAgents" logs="$HOME/Library/Logs"

  [ "$(uname -s)" = Darwin ] || die "Better T3 is for macOS only."
  if [ ! -d "$app" ]; then
    [ ! -d "/Applications/T3 Code.app" ] ||
      die "You have the stable T3 Code. Better T3 is made for T3 Code (Nightly)." \
        "Install T3 Code (Nightly) from https://t3.codes/download, open it once, then run this again."
    die "No T3 Code app at $app." "Install T3 Code (Nightly) from https://t3.codes/download, then run this again."
  fi
  if [ -f "$state/config" ] && { grep -q "^REPO=" "$state/config" || ! grep -qx SOURCE=download "$state/config"; }; then
    die "This Mac manages its custom frontend from a checkout ($(sed -n 's/^REPO=//p' "$state/config"))." \
      "Keep using it, or run its scripts/custom-frontend/uninstall.sh first."
  fi

  step "Getting the background helper"
  mkdir -p "$state"
  work=$(mktemp -d "$state/install.XXXXXX")
  trap 'rm -rf "${work:?}"' EXIT
  fetch "$raw" "$work/service" \
    apps/web/scripts/custom-frontend/{frontendDownload,frontendRelease,frontendSwitch,service}.ts \
    apps/web/vite/githubContributionsData.ts scripts/custom-frontend/{release-key.pub,uninstall.sh}
  mv "$work/service/scripts/custom-frontend/"{release-key.pub,uninstall.sh} "$work/"
  rm -r "$work/service/scripts"

  # The app's own runtime runs the helper, the way the app starts its server, so there is no Node to
  # download. macOS lists this file by name under Login Items.
  local run="$state/better-t3"
  cat >"$work/better-t3" <<EOF
#!/bin/bash
app=$(printf %q "$app")
name=\$(/usr/bin/defaults read "\$app/Contents/Info" CFBundleExecutable) || exit 1
ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 exec "\$app/Contents/MacOS/\$name" "\$@"
EOF
  chmod 755 "$work/better-t3"

  cat >"$work/config" <<EOF
SOURCE=download
APP=$(printf %q "$app")
RELEASES=$(printf %q "$releases")
SERVICE_LABEL=$([ -n "$testing" ] || echo "$label")
EOF
  [ -z "$testing" ] || echo "NOTIFY=0" >>"$work/config"
  "$work/better-t3" "$work/service/apps/web/scripts/custom-frontend/service.ts" --check ||
    die "The helper doesn't start." "Update T3 Code (Nightly) to its latest version, then run this again."
  [ -n "$testing" ] || launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  [ ! -d "$state/service" ] || mv "$state/service" "$work/service.old"
  mv -f "$work/service" "$work/release-key.pub" "$work/uninstall.sh" "$work/config" "$work/better-t3" "$state/"
  rm -rf "$state"/node-v* # From installs that brought their own.
  ok "Installed in $state"

  step "Downloading Better T3 for your version of T3 Code"
  local switch="$state/service/apps/web/scripts/custom-frontend/frontendSwitch.ts"
  "$run" "$switch" update | sed -E '/^\[/d; s/^/  /'
  [ -f "$state/installed.json" ] ||
    die "Better T3 isn't installed yet (see above)." "Check the connection, and that T3 Code is up to date, then run this again."

  if [ -z "$testing" ]; then
    mkdir -p "$agents" "$logs" "$HOME/.local/bin"
    cat >"$HOME/.local/bin/t3-frontend" <<EOF
#!/bin/bash
# Better T3: t3-frontend [toggle|custom|standard|status|update|auto-update on|off|uninstall]
if [ "\${1:-}" = uninstall ]; then exec bash $(printf %q "$state/uninstall.sh"); fi
[ \$# -gt 0 ] || set -- toggle
exec $(printf %q "$run") $(printf %q "$switch") "\$@"
EOF
    chmod 755 "$HOME/.local/bin/t3-frontend"
    cat >"$agents/$label.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$run")</string>
    <string>$(xml "$state/service/apps/web/scripts/custom-frontend/service.ts")</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$logs/t3code-custom-frontend-service.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$logs/t3code-custom-frontend-service.log")</string>
</dict>
</plist>
EOF
    launchctl bootstrap "gui/$(id -u)" "$agents/$label.plist"
  fi

  # Rerun on a Mac that already uses it: the app remembers the folder.
  if [ -z "$testing" ] && grep -qF "$state/frontend" "$HOME/.t3/userdata/desktop-settings.json" 2>/dev/null; then
    step "Done. T3 Code already uses Better T3."
    return
  fi

  step "One step left, in T3 Code"
  local paste="Paste this folder:"
  if [ -z "$testing" ] && printf %s "$state/frontend" | pbcopy 2>/dev/null; then
    paste="Press ⌘V to paste this folder, already copied for you:"
  fi
  cat <<EOF
  1. Choose View → Use Custom Frontend…
  2. $paste
       $state/frontend
  3. Choose Trust and Use.

  Better T3 is unofficial: not made, supported or endorsed by T3 Tools, Inc.
  It updates itself from now on. ⇧⌘F switches to the standard frontend and back.
  Turn automatic updates off with: ~/.local/bin/t3-frontend auto-update off
EOF
  # Only for a person at a terminal: an agent runs this from inside the app.
  if [ -z "$testing" ] && [ -t 1 ]; then open "$app"; fi
}

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
die() {
  printf '  ✗ %s\n' "$1" >&2
  [ -z "${2:-}" ] || printf '    Fix: %s\n' "$2" >&2
  exit 1
}
xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
# fetch <address> <folder> <file>...: all files at once.
fetch() {
  local from=$1 to=$2 file args=()
  shift 2
  for file in "$@"; do
    mkdir -p "$to/$(dirname "$file")"
    if [ -n "${T3CODE_SOURCE:-}" ]; then
      cp "$T3CODE_SOURCE/$file" "$to/$file"
    else
      args+=(-o "$to/$file" "$from/$file")
    fi
  done
  [ ${#args[@]} -eq 0 ] || curl -fsSL --parallel --fail-early --retry 3 "${args[@]}" ||
    die "Couldn't download the helper." "Check the connection, then run this again."
}

# Called last, so a download cut short runs nothing.
main
