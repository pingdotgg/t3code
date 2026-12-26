#!/bin/bash
# Installs Better T3, the unofficial frontend, on a Mac that already has T3 Code (Nightly). It
# downloads finished builds: no checkout, no build tools. To change the code, use setup.sh instead.
#
#   curl -fsSL https://raw.githubusercontent.com/paolo-auletta/better-t3/my-frontend/scripts/custom-frontend/get.sh | bash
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
  local raw=https://raw.githubusercontent.com/paolo-auletta/better-t3/my-frontend
  local label=local.t3code.custom-frontend.service
  local node_version=26.15.1
  local agents="$HOME/Library/LaunchAgents" logs="$HOME/Library/Logs"

  [ "$(uname -s)" = Darwin ] || die "Better T3 is for macOS only."
  [ -d "$app" ] || die "No T3 Code app at $app." "Install T3 Code (Nightly) from https://t3.codes/download"
  if [ -f "$state/config" ] && ! grep -qx SOURCE=download "$state/config"; then
    die "This Mac builds its custom frontend from a checkout ($(sed -n 's/^REPO=//p' "$state/config"))." \
      "Keep using it, or run its scripts/custom-frontend/uninstall.sh first."
  fi

  step "Getting the background helper"
  mkdir -p "$state"
  work=$(mktemp -d "$state/install.XXXXXX")
  trap 'rm -rf "${work:?}"' EXIT
  local file
  for file in apps/web/scripts/custom-frontend/{frontendDownload,frontendRelease,frontendSwitch,service}.ts \
    apps/web/vite/githubContributionsData.ts; do
    fetch "$raw" "$file" "$work/service/$file"
  done
  fetch "$raw" scripts/custom-frontend/release-key.pub "$work/release-key.pub"
  fetch "$raw" scripts/custom-frontend/uninstall.sh "$work/uninstall.sh"

  # Its own Node, so nothing else on this Mac has to be installed or can break it.
  local node="$state/node-v$node_version/bin/node"
  if [ ! -x "$node" ]; then
    local arch sum
    case "$(uname -m)" in
    arm64) arch=arm64 sum=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515 ;;
    x86_64) arch=x64 sum=e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32 ;;
    *) die "Unknown processor $(uname -m)." ;;
    esac
    local name="node-v$node_version-darwin-$arch"
    curl -fsSL --retry 3 -o "$work/node.tar.gz" "https://nodejs.org/dist/v$node_version/$name.tar.gz" ||
      die "Couldn't download Node." "Check the connection, then run this again."
    echo "$sum  $work/node.tar.gz" | shasum -a 256 -c - >/dev/null || die "The Node download is damaged." "Run this again."
    tar -xzf "$work/node.tar.gz" -C "$work" "$name/bin/node" "$name/LICENSE"
    mv "$work/$name" "$state/node-v$node_version"
  fi

  cat >"$work/config" <<EOF
SOURCE=download
APP=$(printf %q "$app")
RELEASES=$(printf %q "$releases")
SERVICE_LABEL=$([ -n "$testing" ] || echo "$label")
EOF
  [ -z "$testing" ] || echo "NOTIFY=0" >>"$work/config"
  "$node" "$work/service/apps/web/scripts/custom-frontend/service.ts" --check || die "The helper doesn't start."
  [ -n "$testing" ] || launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  [ ! -d "$state/service" ] || mv "$state/service" "$work/service.old"
  mv -f "$work/service" "$work/release-key.pub" "$work/uninstall.sh" "$work/config" "$state/"
  ok "Installed in $state"

  step "Downloading Better T3 for your version of T3 Code"
  local switch="$state/service/apps/web/scripts/custom-frontend/frontendSwitch.ts"
  "$node" "$switch" update | sed 's/^/  /'
  [ -f "$state/frontend/index.html" ] || die "No frontend was installed (see above)."

  if [ -z "$testing" ]; then
    mkdir -p "$agents" "$logs" "$HOME/.local/bin"
    cat >"$HOME/.local/bin/t3-frontend" <<EOF
#!/bin/bash
# Better T3: t3-frontend [toggle|custom|standard|status|update|auto-update on|off|uninstall]
if [ "\${1:-}" = uninstall ]; then exec bash $(printf %q "$state/uninstall.sh"); fi
[ \$# -gt 0 ] || set -- toggle
exec $(printf %q "$node") $(printf %q "$switch") "\$@"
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
    <string>$(xml "$node")</string>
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

  step "One step left, in the T3 Code app"
  cat <<EOF
  1. Choose View → Use Custom Frontend…
  2. Paste this folder:
       $state/frontend
  3. Choose Trust and Use.

  Better T3 is unofficial: not made, supported or endorsed by T3 Tools, Inc.
  It updates itself from now on. ⇧⌘F switches to the standard frontend and back.
  Turn automatic updates off with: ~/.local/bin/t3-frontend auto-update off
EOF
}

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
die() {
  printf '  ✗ %s\n' "$1" >&2
  [ -z "${2:-}" ] || printf '    Fix: %s\n' "$2" >&2
  exit 1
}
xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
fetch() {
  mkdir -p "$(dirname "$3")"
  if [ -n "${T3CODE_SOURCE:-}" ]; then
    cp "$T3CODE_SOURCE/$2" "$3"
  else
    curl -fsSL --retry 3 -o "$3" "$1/$2" || die "Couldn't download $2." "Check the connection, then run this again."
  fi
}

# Called last, so a download cut short runs nothing.
main
