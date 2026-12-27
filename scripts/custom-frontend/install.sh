#!/bin/bash
# Installs this fork's build-folder custom frontend for the desktop app:
#   local.t3code.custom-frontend.update   rebuilds the fork when the app updates (update.sh)
#   local.t3code.custom-frontend.service  serves the GitHub calendar and the frontend switch
#                                         on 127.0.0.1:5734 (service.ts)
#   ~/.local/bin/t3-frontend              switches between this fork and the standard frontend
# Point the app once at the folder this prints. Rerun after changing these scripts, and remove
# everything with uninstall.sh.
#
# Environment overrides: T3CODE_APP (default: the Nightly app), T3CODE_BRANCH (default: current
# branch), T3CODE_NODE_VERSION (default: engines.node in package.json), T3CODE_CONFLICT_PUSH (a git remote: an
# agent then resolves conflicting updates itself and pushes there; default: keep the current choice,
# or only explain the conflict and ask), T3CODE_PUBLISH (a GitHub remote: only remote main is updated
# and published there for people who installed with get.sh; default: keep the current choice, or don't).
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
APP=${T3CODE_APP:-"/Applications/T3 Code (Nightly).app"}
BRANCH=${T3CODE_BRANCH:-$(git -C "$REPO" symbolic-ref --short HEAD)}
# The version the repo asks for: "engines": { "node": "…" } in package.json.
NODE_VERSION=${T3CODE_NODE_VERSION:-$(plutil -extract engines.node raw -o - "$REPO/package.json")}
NODE_VERSION=${NODE_VERSION#v}
NODE_BIN="$HOME/.nvm/versions/node/v$NODE_VERSION/bin/node"
STATE="$HOME/Library/Application Support/T3 Code Custom Frontend"
AGENTS="$HOME/Library/LaunchAgents"
LOGS="$HOME/Library/Logs"
UPDATE_LABEL=local.t3code.custom-frontend.update
SERVICE_LABEL=local.t3code.custom-frontend.service
SERVICE="$STATE/service"
SWITCH="$SERVICE/apps/web/scripts/custom-frontend/frontendSwitch.ts"
# .env is optional: without it the calendar uses the gh CLI's active account.
LOGIN=$( (sed -n 's/^T3CODE_GITHUB_LOGIN=//p' "$REPO/.env" 2>/dev/null || true) | tail -1)

[ -d "$APP" ] || { echo "No app at $APP (set T3CODE_APP)"; exit 1; }
[ -x "$NODE_BIN" ] || { echo "Missing $NODE_BIN (run: nvm install $NODE_VERSION)"; exit 1; }

CONFLICT_PUSH=${T3CODE_CONFLICT_PUSH-$(. "$STATE/config" 2>/dev/null && echo "${CONFLICT_PUSH:-}" || true)}
RELEASE_REMOTE=${T3CODE_PUBLISH-$(. "$STATE/config" 2>/dev/null && echo "${RELEASE_REMOTE:-}" || true)}

# The maintainer receives signed builds too. Only the publish watcher needs the checkout.
signed=0
if [ "$BRANCH" = main ] && [ -n "$CONFLICT_PUSH" ] && [ -z "$RELEASE_REMOTE" ]; then
  case "$(git -C "$REPO" remote get-url "$CONFLICT_PUSH")" in
    https://github.com/paolo-auletta/better-t3|https://github.com/paolo-auletta/better-t3.git|git@github.com:paolo-auletta/better-t3.git) signed=1 ;;
  esac
fi

mkdir -p "$SERVICE/apps/web/scripts/custom-frontend" "$SERVICE/apps/web/vite" "$AGENTS" "$LOGS" \
  "$HOME/.local/bin"
cat >"$STATE/config.next" <<EOF
REPO=$(printf %q "$REPO")
APP=$(printf %q "$APP")
BRANCH=$(printf %q "$BRANCH")
NODE_VERSION=$(printf %q "$NODE_VERSION")
SERVICE_LABEL=$SERVICE_LABEL
CONFLICT_PUSH=$(printf %q "$CONFLICT_PUSH")
RELEASE_REMOTE=$(printf %q "$RELEASE_REMOTE")
EOF
install -m 755 "$REPO/scripts/custom-frontend/update.sh" "$STATE/update.sh"
# The service runs from a copy outside ~/Documents, so launchd needs no folder access.
cp "$REPO/apps/web/scripts/custom-frontend/service.ts" "$REPO/apps/web/scripts/custom-frontend/frontendSwitch.ts" \
  "$SERVICE/apps/web/scripts/custom-frontend/"
cp "$REPO/apps/web/vite/githubContributionsData.ts" "$SERVICE/apps/web/vite/"
if [ "$signed" = 1 ]; then
  cp "$REPO"/apps/web/scripts/custom-frontend/{frontendDownload,frontendRelease}.ts "$SERVICE/apps/web/scripts/custom-frontend/"
  cp "$REPO/scripts/custom-frontend/release-key.pub" "$STATE/"
  printf '%s\n' SOURCE=download RELEASES=https://github.com/paolo-auletta/better-t3/releases/download >>"$STATE/config.next"
fi
mv "$STATE/config.next" "$STATE/config"
rm -rf "$STATE/github"
if [ -f "$REPO/apps/web/dist/index.html" ] && [ ! -e "$STATE/frontend" ] &&
  [ ! -e "$STATE/builds/custom" ]; then
  "$NODE_BIN" "$SWITCH" install-custom "$REPO/apps/web/dist"
fi
"$NODE_BIN" "$SWITCH" refresh-standard >/dev/null

cat >"$HOME/.local/bin/t3-frontend" <<EOF
#!/bin/bash
# Switches T3 Code between your fork and the standard frontend. No argument toggles.
#   t3-frontend [toggle|custom|standard|status]
[ \$# -gt 0 ] || set -- toggle
exec $(printf %q "$NODE_BIN") $(printf %q "$SWITCH") "\$@"
EOF
chmod 755 "$HOME/.local/bin/t3-frontend"
# The release tag the fork is based on, so the next rebase moves only the fork's own commits.
[ -f "$STATE/base-tag" ] ||
  git -C "$REPO" describe --tags --abbrev=0 --match 'v*' >"$STATE/base-tag"

# A tiny helper app runs update.sh, so macOS asks once for Documents access for this app alone
# instead of for every bash script launchd runs.
UPDATER_APP="$STATE/T3 Code Frontend Updater.app"
if [ ! -x "$UPDATER_APP/Contents/MacOS/applet" ]; then
osacompile -o "$UPDATER_APP" \
  -e "try" \
  -e "  do shell script \"/bin/bash \" & quoted form of \"$STATE/update.sh\"" \
  -e "end try"
defaults write "$UPDATER_APP/Contents/Info" LSBackgroundOnly -bool true
defaults write "$UPDATER_APP/Contents/Info" CFBundleIdentifier local.t3code.custom-frontend.updater
defaults write "$UPDATER_APP/Contents/Info" NSDocumentsFolderUsageDescription \
  "Rebuilds your T3 Code fork when the app updates."
plutil -convert xml1 "$UPDATER_APP/Contents/Info.plist"
codesign --force --sign - "$UPDATER_APP"
fi

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

for task in update prepare publish watchdog; do
  program="<string>$(xml "$UPDATER_APP/Contents/MacOS/applet")</string>"
  interval=600
  if [ "$task" = watchdog ]; then
    program="<string>/bin/bash</string><string>$(xml "$STATE/update.sh")</string><string>--watchdog</string>"
    interval=60
  fi
  watch="$APP/Contents/Info.plist"
  if [ "$task" = prepare ]; then watch="$HOME/Library/Caches/t3code-updater/pending/update-info.json"; fi
  label="local.t3code.custom-frontend.$task"
  cat >"$AGENTS/$label.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>$program</array>
  <key>EnvironmentVariables</key>
  <dict><key>BETTER_T3_TASK</key><string>$task</string></dict>
  <key>WatchPaths</key>
  <array><string>$(xml "$watch")</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>$interval</integer>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
</dict>
</plist>
EOF
done

launchctl bootout "gui/$(id -u)/local.t3code.custom-frontend.github" 2>/dev/null || true
rm -f "$AGENTS/local.t3code.custom-frontend.github.plist"

cat >"$AGENTS/$SERVICE_LABEL.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$SERVICE_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$NODE_BIN")</string>
    <string>$(xml "$SERVICE/apps/web/scripts/custom-frontend/service.ts")</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>T3CODE_GITHUB_LOGIN</key><string>$(xml "$LOGIN")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$LOGS/t3code-custom-frontend-service.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOGS/t3code-custom-frontend-service.log")</string>
</dict>
</plist>
EOF

for label in "$SERVICE_LABEL" "$UPDATE_LABEL" local.t3code.custom-frontend.prepare local.t3code.custom-frontend.publish local.t3code.custom-frontend.watchdog; do
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  # launchd can return before the old registration has disappeared.
  for attempt in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist" 2>"$STATE/bootstrap.log"; then break; fi
    if [ "$attempt" = 5 ]; then cat "$STATE/bootstrap.log" >&2; exit 1; fi
    sleep 1
  done
done

echo "Installed. Point T3 Code at this folder once (View → Use Custom Frontend…):"
echo "  $STATE/frontend"
echo "Then press ⇧⌘F in the app, or run t3-frontend, to switch frontends."
echo "Update log: $LOGS/t3code-custom-frontend.log"
