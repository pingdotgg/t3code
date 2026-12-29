#!/usr/bin/env bash
# macOS half of the desktop update-path gate. Each phase is one workflow step.
#   mac.sh <phase>
# Env: WORK (with feed/ and from/), FROM_VERSION, TO_VERSION, FEED_PORT, CDP_PORT.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${WORK:?}" "${FROM_VERSION:?}" "${TO_VERSION:?}"
FEED_PORT=${FEED_PORT:-8443}
CDP_PORT=${CDP_PORT:-9222}
feed=$WORK/feed
from=$WORK/from
out=$WORK/out
mkdir -p "$out"
report=$out/report.md

say() { echo "$*" | tee -a "$report"; }
die() {
  say "FAIL: $*"
  exit 1
}
plist() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist"; }
team_of() { codesign -dv "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }
extract_app() {
  local zip=$1 dir=$2
  rm -rf "$dir"
  mkdir -p "$dir"
  ditto -x -k "$zip" "$dir"
  find "$dir" -maxdepth 1 -name '*.app' -print -quit
}
arch() { [[ $(uname -m) == arm64 ]] && echo arm64 || echo x64; }
app_pids() { ps -axo pid=,args= | awk -v p="$APP/" 'index($0, p) && $2 != "awk" { print $1 }'; }

# Gate 3 (Mac): every app the feed serves is Developer ID signed, notarized, and from the same team.
signatures() {
  local from_app from_team
  from_app=$(extract_app "$from/TheHub-$FROM_VERSION-$(arch).zip" "$WORK/sig/from")
  from_team=$(team_of "$from_app")
  say "from $FROM_VERSION TeamIdentifier: $from_team"
  [[ -n $from_team ]] || die "cannot read TeamIdentifier of $FROM_VERSION"
  local zips=("$feed"/*.zip)
  [[ -e ${zips[0]} ]] || die "the feed has no .zip files"
  for zip in "${zips[@]}"; do
    local name app spctl_out team version
    name=$(basename "$zip")
    app=$(extract_app "$zip" "$WORK/sig/$name")
    [[ -n $app ]] || die "$name has no .app"
    say "### $name ($(basename "$app"))"
    codesign --verify --deep --strict --verbose=2 "$app" 2>&1 | tee -a "$report" ||
      die "codesign --verify --deep --strict failed for $name"
    spctl_out=$(spctl -a -t exec -vv "$app" 2>&1) || {
      say "$spctl_out"
      die "spctl rejected $name"
    }
    say "$spctl_out"
    grep -q "source=Notarized Developer ID" <<<"$spctl_out" || die "$name is not notarized (spctl: $spctl_out)"
    if xcrun stapler validate "$app" 2>&1 | tee -a "$report"; then
      say "stapler: ticket stapled to $name's app"
    else
      say "WARN: stapler validate failed on the app inside $name (online notarization still passed)"
    fi
    team=$(team_of "$app")
    version=$(plist "$app" CFBundleShortVersionString)
    say "TeamIdentifier=$team CFBundleShortVersionString=$version CFBundleVersion=$(plist "$app" CFBundleVersion)"
    [[ $team == "$from_team" ]] || die "$name TeamIdentifier $team != $FROM_VERSION's $from_team"
    [[ $version == "$TO_VERSION" ]] || die "$name contains version $version, expected $TO_VERSION"
  done
  # Updates install from the zips; the dmgs are only for first installs, so they are reported.
  for dmg in "$feed"/*.dmg; do
    [[ -e $dmg ]] || continue
    say "### $(basename "$dmg") (first-install image, not served to the updater)"
    spctl -a -t open --context context:primary-signature -vv "$dmg" 2>&1 | tee -a "$report" ||
      say "NOTE: $(basename "$dmg") has no code signature of its own"
    xcrun stapler validate "$dmg" 2>&1 | tee -a "$report" || say "NOTE: no stapled ticket on $(basename "$dmg")"
  done
  say "PASS: feed apps signed, notarized, team $from_team"
}

install_from() {
  local app name
  app=$(extract_app "$from/TheHub-$FROM_VERSION-$(arch).zip" "$WORK/install-from")
  name=$(basename "$app")
  rm -rf "/Applications/$name"
  ditto "$app" "/Applications/$name"
  APP="/Applications/$name"
  echo "APP=$APP" >>"$GITHUB_ENV"
  [[ $(plist "$APP" CFBundleShortVersionString) == "$FROM_VERSION" ]] || die "installed app is not $FROM_VERSION"
  say "installed $FROM_VERSION ($(arch)) at $APP"
}

start_feed() {
  bash "$here/make-certs.sh" "$WORK/certs"
  if ! sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$WORK/certs/ca.pem"; then
    sudo security authorizationdb write com.apple.trust-settings.admin allow
    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$WORK/certs/ca.pem"
  fi
  security verify-cert -c "$WORK/certs/leaf.pem" -p ssl -s localhost || die "the system does not trust the feed certificate"
  nohup node "$here/serve-feed.mjs" "$feed" "$FEED_PORT" "$WORK/certs/leaf.pem" "$WORK/certs/leaf.key" \
    "$out/feed-access.log" >"$out/feed-server.log" 2>&1 &
  for _ in $(seq 1 20); do
    curl -fsS --cacert "$WORK/certs/ca.pem" "https://localhost:$FEED_PORT/latest-mac.yml" -o /dev/null && break
    sleep 1
  done
  curl -fsS --cacert "$WORK/certs/ca.pem" "https://localhost:$FEED_PORT/latest-mac.yml" | head -3

  sudo mkdir -p "/Library/Application Support/T3Code"
  printf '{"schemaVersion":1,"organization":"Update path CI","limits":{"updates":{"mode":"auto","feedUrl":"https://localhost:%s/"}}}\n' \
    "$FEED_PORT" | sudo tee "/Library/Application Support/T3Code/policy.json"
  say "feed at https://localhost:$FEED_PORT/ via managed policy"
}

drive() {
  open -a "$APP" --args "--remote-debugging-port=$CDP_PORT"
  FEED_PROBE_URL="https://localhost:$FEED_PORT/latest-mac.yml" node "$here/drive-update.mjs" \
    "$CDP_PORT" "$TO_VERSION" "$out/updater-states.jsonl" 2>&1 | tee -a "$report" || {
    find "$HOME/.thehub" "$HOME/.trucode" -name desktop.trace.ndjson -exec grep -h updater {} + 2>/dev/null |
      tail -15 | cut -c1-1500 | tee -a "$report"
    die "driving the updater failed"
  }
}

await_update() {
  local deadline=$((SECONDS + 600)) version=""
  while ((SECONDS < deadline)); do
    version=$(plist "$APP" CFBundleShortVersionString 2>/dev/null || true)
    [[ $version == "$TO_VERSION" ]] && break
    sleep 5
  done
  [[ $version == "$TO_VERSION" ]] || die "after 600s $APP is still version ${version:-unreadable}"
  say "installed bundle is now $version"
  deadline=$((SECONDS + 180))
  while ((SECONDS < deadline)) && [[ -z $(app_pids) ]]; do sleep 5; done
  if [[ -n $(app_pids) ]]; then
    say "the updater relaunched the app"
  else
    say "WARN: the updater did not relaunch the app within 180s; launching it"
    open -a "$APP"
    sleep 20
    [[ -n $(app_pids) ]] || die "the updated app does not stay running"
  fi
}

verify_after() {
  local short build team pids ports
  short=$(plist "$APP" CFBundleShortVersionString)
  build=$(plist "$APP" CFBundleVersion)
  say "Info.plist: CFBundleShortVersionString=$short CFBundleVersion=$build"
  [[ $short == "$TO_VERSION" ]] || die "CFBundleShortVersionString $short != $TO_VERSION"
  codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 | tee -a "$report" || die "updated app fails codesign"
  spctl -a -t exec -vv "$APP" 2>&1 | tee -a "$report" || die "Gatekeeper rejects the updated app"
  say "running from the updated bundle:"
  ps -axo pid=,args= | awk -v p="$APP/" 'index($0, p) && $2 != "awk"' | cut -c1-200 | tee -a "$report"
  local deadline=$((SECONDS + 180))
  while ((SECONDS < deadline)); do
    pids=$(app_pids | paste -sd, - || true)
    ports=$(lsof -nP -a -iTCP -sTCP:LISTEN -p "$pids" 2>/dev/null | awk 'NR > 1 { n = split($9, a, ":"); print a[n] }' | sort -u || true)
    # shellcheck disable=SC2086 # one argument per port
    if [[ -n $ports ]] && node "$here/server-version.mjs" "$TO_VERSION" $ports | tee "$out/server-version.txt"; then
      cat "$out/server-version.txt" >>"$report"
      say "PASS: the app's server reports $TO_VERSION"
      screenshot
      return
    fi
    sleep 10
  done
  cat "$out/server-version.txt" >>"$report" 2>/dev/null || true
  die "no server owned by the updated app reported serverVersion $TO_VERSION"
}

# The whole screen, so the window's own controls (traffic lights) show beside the app's content.
screenshot() {
  open -a "$APP"
  sleep 8
  if screencapture -x "$out/screenshot-after-update.png"; then
    say "screenshot: screenshot-after-update.png ($(sips -g pixelWidth -g pixelHeight "$out/screenshot-after-update.png" | awk '/pixel/ { printf "%s ", $2 }'))"
  else
    say "WARN: screencapture failed"
  fi
  # A locked runner screen shows only the login window, so also capture the page itself.
  osascript -e "quit app \"$APP\"" || true
  local deadline=$((SECONDS + 60))
  while ((SECONDS < deadline)) && [[ -n $(app_pids) ]]; do sleep 2; done
  open -a "$APP" --args "--remote-debugging-port=$CDP_PORT"
  node "$here/capture-page.mjs" "$CDP_PORT" "$out/screenshot-page.png" 2>&1 | tee -a "$report" ||
    say "WARN: page screenshot failed"
  say "macOS draws the traffic lights at x=16 over the page (trafficLightPosition); they are not in screenshot-page.png"
}

collect() {
  {
    find "$HOME/.thehub" "$HOME/.trucode" -type f -size -50M \( -name '*.log' -o -name '*.json' -o -name '*.jsonl' -o -name '*.ndjson' -o -name '*.txt' \) 2>/dev/null
    find "$HOME/Library/Logs" "$HOME/Library/Caches" "$HOME/Library/Application Support" -type f -size -20M \
      \( -ipath '*thehub*' -o -ipath '*The Hub*' -o -ipath '*ShipIt*' \) \( -name '*.log' -o -name '*.json' -o -name '*.yml' -o -name '*.txt' \) 2>/dev/null
  } | tr '\n' '\0' | tar --null -czf "$out/app-logs.tgz" -T - 2>/dev/null || true
}

"${1//-/_}"
