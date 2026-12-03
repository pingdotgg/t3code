#!/bin/sh
# Installs an andrewcai8/t3code runtime release as this user's T3 server: t3code.service under
# systemd on Linux, the com.andrew.t3-host launchd agent on macOS.
#   t3-install.sh stage <tag>    download, verify and unpack it to ~/.t3-server.new, with no downtime
#   t3-install.sh swap <tag>     hand the staged release to the one waiting restart and return
#                                "queued"; it does not wait for the restart or for ready
#   t3-install.sh apply [--now]  that restart: onto whatever release is staged when it runs, and
#                                again after the spacing for any release staged while it ran
# A restart cuts every agent turn and background command the server runs. So releases staged close
# together share one restart, restarts stay T3_RESTART_SPACING_MIN apart, and a restart waits up to
# T3_QUIET_WINDOW_MIN for a minute with at most T3_QUIET_RUNS runs in flight. `apply --now` waits
# for neither.
# The waiting restart runs outside the caller's process tree: a transient systemd unit on Linux, a
# launchd job (com.andrew.t3-apply-release) on macOS. On macOS the server is the agent named by
# T3_SERVICE_LABEL (default com.andrew.t3-host), started from T3_SERVICE_PLIST (default its file in
# ~/Library/LaunchAgents), with its state under T3_BASE_DIR (default ~/.t3-host). Replace this
# script by renaming a new copy over it: a restart that is waiting reads it as it runs.
set -eu
cmd=${1:?usage: t3-install.sh stage <tag> | swap <tag> | apply [--now]}
arg=${2:-}
spacing=${T3_RESTART_SPACING_MIN:-120}
window=${T3_QUIET_WINDOW_MIN:-60}
quiet=${T3_QUIET_RUNS:-5}
node=${T3_NODE:-$HOME/.local/node/bin/node}
pause=${T3_INSTALL_SLEEP:-sleep}
maint=$HOME/t3-maint
log=$maint/deploy.log
staged=$HOME/.t3-server.new
unit=t3-apply-release
lock=$maint/install.lock
armed=$maint/restart-armed
self=$(readlink -f "$0")
mac=
[ "$(uname -s)" != Darwin ] || mac=1
if [ -n "$mac" ]; then
  # Appended, so a tool already on the path wins.
  PATH=$PATH:$HOME/.local/node/bin:/opt/homebrew/bin:/usr/local/bin
  export PATH
  db=${T3_BASE_DIR:-$HOME/.t3-host}/userdata/statev2.sqlite
  label=${T3_SERVICE_LABEL:-com.andrew.t3-host}
  plist=${T3_SERVICE_PLIST:-$HOME/Library/LaunchAgents/$label.plist}
  applier=${T3_APPLIER_LABEL:-com.andrew.$unit}
  applier_plist=$maint/$applier.plist
  domain=gui/$(id -u)
else
  db=${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite
fi
mkdir -p "$maint"
stamp() { if [ -n "$mac" ]; then date +%FT%T%z; else date -Is; fi; }
say() { echo "$(stamp) $*" >> "$log"; }
now() { if [ -n "${T3_INSTALL_CLOCK:-}" ]; then cat "$T3_INSTALL_CLOCK"; else date +%s; fi; }

# Everything below that differs between systemd and launchd.

# Takes the lock on file descriptor 9, which the caller opened on "$lock"; held until it closes.
# macOS has no flock(1), but perl's flock shares the open file with this shell.
lock9() {
  if [ -n "$mac" ]; then
    perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or die "fd 9: $!"; flock($f, LOCK_EX) or die "flock: $!"'
  else
    flock 9
  fi
}

# Formats the epoch time `$1` for the deploy log.
stamp_at() {
  if [ -n "$mac" ]; then date -r "$1" +%FT%T%z; else date -d "@$1" -Is; fi
}

# Whether the waiting restart is running, or on macOS loaded and about to run: only a job that
# finished and is still loaded reads "not running".
applier_active() {
  if [ -n "$mac" ]; then
    out=$(launchctl print "$domain/$applier" 2>/dev/null) || return 1
    job_state=$(echo "$out" | awk '$1 == "state" && $2 == "=" { sub(/^[^=]*= */, ""); print; exit }')
    [ "$job_state" != "not running" ]
  else
    systemctl --user is-active --quiet "$unit"
  fi
}

# Starts the waiting restart, with the quiet-window settings it was queued with.
applier_start() {
  if [ -z "$mac" ]; then
    systemd-run --user --unit="$unit" --collect --quiet \
      --setenv=T3_RESTART_SPACING_MIN="$spacing" --setenv=T3_QUIET_WINDOW_MIN="$window" \
      --setenv=T3_QUIET_RUNS="$quiet" "$self" apply
    return
  fi
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "<key>Label</key><string>$(xml "$applier")</string>"
    echo "<key>ProgramArguments</key><array><string>/bin/sh</string><string>$(xml "$self")</string><string>apply</string></array>"
    echo '<key>EnvironmentVariables</key><dict>'
    plist_env HOME "$HOME"
    plist_env PATH "$PATH"
    plist_env T3_RESTART_SPACING_MIN "$spacing"
    plist_env T3_QUIET_WINDOW_MIN "$window"
    plist_env T3_QUIET_RUNS "$quiet"
    plist_env T3_NODE "${T3_NODE:-}"
    plist_env T3_BASE_DIR "${T3_BASE_DIR:-}"
    plist_env T3_SERVICE_LABEL "${T3_SERVICE_LABEL:-}"
    plist_env T3_SERVICE_PLIST "${T3_SERVICE_PLIST:-}"
    plist_env T3_APPLIER_LABEL "${T3_APPLIER_LABEL:-}"
    plist_env T3_INSTALL_SLEEP "${T3_INSTALL_SLEEP:-}"
    plist_env T3_INSTALL_CLOCK "${T3_INSTALL_CLOCK:-}"
    plist_env T3_RELEASE_BASE "${T3_RELEASE_BASE:-}"
    echo '</dict>'
    echo '<key>RunAtLoad</key><true/>'
    echo "<key>StandardOutPath</key><string>$(xml "$maint/apply.log")</string>"
    echo "<key>StandardErrorPath</key><string>$(xml "$maint/apply.log")</string>"
    echo '</dict></plist>'
  } > "$applier_plist.tmp" || return 1
  mv "$applier_plist.tmp" "$applier_plist" || return 1
  # A job that already finished stays loaded under its label until it is removed.
  if ! applier_active && launchctl print "$domain/$applier" >/dev/null 2>&1; then
    launchctl bootout "$domain/$applier" >/dev/null 2>&1 || true
    i=0
    while launchctl print "$domain/$applier" >/dev/null 2>&1 && [ $i -lt 10 ]; do
      i=$((i + 1))
      $pause 1
    done
  fi
  launchctl bootstrap "$domain" "$applier_plist"
}
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
plist_env() { [ -z "$2" ] || echo "<key>$1</key><string>$(xml "$2")</string>"; }

# The epoch time the server last started, or 0 when it is not running.
host_started() {
  if [ -n "$mac" ]; then
    pid=$(launchctl print "$domain/$label" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }')
    [ -n "$pid" ] || { echo 0; return; }
    # ps prints the age as [[days-]hours:]minutes:seconds.
    age=$(ps -o etime= -p "$pid" 2>/dev/null | awk -F'[-:]' 'NF { n = NF; s = $n + $(n - 1) * 60
      if (n >= 3) s += $(n - 2) * 3600
      if (n == 4) s += $1 * 86400
      print s }')
    [ -n "$age" ] || { echo 0; return; }
    echo $(($(now) - age))
  else
    started=$(systemctl --user show t3code -p ActiveEnterTimestamp --value)
    date -d "$started" +%s 2>/dev/null || echo 0
  fi
}

# Refuses a restart that could not bring the server back up, before it stops anything.
host_startable() {
  [ -z "$mac" ] || [ -f "$plist" ]
}

host_stop() {
  if [ -n "$mac" ]; then
    launchctl bootout "$domain/$label" >&2 || true
    i=0
    while launchctl print "$domain/$label" >/dev/null 2>&1 && [ $i -lt 60 ]; do
      i=$((i + 1))
      $pause 1
    done
  else
    systemctl --user stop t3code >&2 || true
  fi
}

host_start() {
  if [ -n "$mac" ]; then
    # A stopped agent can take a moment to unload before it loads again.
    i=0
    until launchctl bootstrap "$domain" "$plist" >&2; do
      i=$((i + 1))
      [ $i -ge 10 ] && return 1
      $pause 1
    done
  else
    systemctl --user start t3code >&2
  fi
}

# Runs that a restart would cut, read from the server's database without writing to it.
in_flight() {
  "$node" -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 5000 });
    const row = db.prepare(`SELECT count(*) AS n FROM orchestration_v2_projection_runs
      WHERE status IN ('"'preparing', 'starting', 'running', 'waiting'"')`).get();
    console.log(row.n);
  ' "$db" 2>/dev/null
}

case $cmd in
stage)
  tag=$arg
  B=${T3_RELEASE_BASE:-https://github.com/andrewcai8/t3code/releases/download}/$tag
  d=$(mktemp -d "$HOME/.t3-server.stage.XXXXXX")
  trap 'rm -rf "$d"' EXIT
  curl -fsSL -o "$d/rt.tgz" "$B/runtime-linux-amd64.tar.gz"
  curl -fsSL -o "$d/rt.sha" "$B/runtime-linux-amd64.tar.gz.sha256"
  if [ -n "$mac" ]; then
    echo "$(awk '{print $1}' "$d/rt.sha")  $d/rt.tgz" | shasum -a 256 -c --quiet
    mkdir "$d/rt"
    # The tarball's node_modules are Linux builds; the Mac installs its own from the lockfile.
    tar -xzf "$d/rt.tgz" -C "$d/rt" ./dist ./package.json ./package-lock.json
    (cd "$d/rt" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null)
  else
    echo "$(awk '{print $1}' "$d/rt.sha")  $d/rt.tgz" | sha256sum -c --quiet
    mkdir "$d/rt"
    tar -xzf "$d/rt.tgz" -C "$d/rt"
  fi
  "$node" "$d/rt/dist/bin.mjs" --version >/dev/null
  echo "$tag" > "$d/rt/RELEASE"
  # A newer release replaces one still waiting for its restart.
  (
    lock9
    rm -rf "$staged"
    mv "$d/rt" "$staged"
  ) 9>"$lock"
  say "$tag staged" ;;
swap)
  tag=$arg
  [ "$(cat "$staged/RELEASE" 2>/dev/null)" = "$tag" ] || { say "$tag failed: not staged"; exit 1; }
  host_startable || { say "$tag failed: $plist is missing"; exit 1; }
  (
    lock9
    # While armed, the restart checks under this lock for a staged release before it exits.
    if [ -e "$armed" ] && applier_active; then
      say "$tag queued: the waiting restart takes it"
      exit 0
    fi
    # A restart that has just disarmed is on its way out; its name frees when it exits.
    i=0
    while applier_active && [ $i -lt 60 ]; do
      i=$((i + 1))
      $pause 1
    done
    touch "$armed"
    if applier_start; then
      say "$tag queued for the next quiet restart"
    elif applier_active; then
      say "$tag queued: a restart is already pending"
    else
      rm -f "$armed"
      say "$tag failed: could not start the restart"
      exit 1
    fi
  ) 9>"$lock" ;;
apply)
  # The waiting restart stays armed until, under the lock, it finds nothing staged.
  disarm() { [ "$arg" = --now ] || rm -f "$armed"; }
  [ "$arg" = --now ] || touch "$armed"
  # Once the server is stopped, every way out of the swap ends with it started again: on the new
  # release, else on the one it replaced. launchd never retries an agent that is not loaded.
  restart_in_place() {
    host_stop
    host_start
  }
  recover() {
    code=$?
    # A second signal must not stop it between its stop and its start.
    trap - EXIT
    trap '' HUP INT TERM
    [ $code -ne 0 ] || code=1
    # A move that failed halfway leaves nothing in place; the release before is in .prev.
    [ -e "$HOME/.t3-server" ] || mv "$HOME/.t3-server.prev" "$HOME/.t3-server" || true
    in_place=$(cat "$HOME/.t3-server/RELEASE" 2>/dev/null) || in_place=
    if restart_in_place; then
      say "$t failed: stopped early, started ${in_place:-the server} again"
    else
      say "$t failed: stopped early, and the server did not start again"
    fi
    disarm
    exit $code
  }
  while :; do
    if [ "$arg" != --now ]; then
      last=$(host_started)
      earliest=$((last + spacing * 60))
      if [ "$(now)" -lt "$earliest" ]; then say "waiting until $(stamp_at "$earliest") to restart"; fi
      while [ "$(now)" -lt "$earliest" ]; do $pause 60; done
      deadline=$(($(now) + window * 60))
      while :; do
        runs=$(in_flight) || runs=
        [ -n "$runs" ] && [ "$runs" -le "$quiet" ] && break
        [ "$(now)" -ge "$deadline" ] && break
        $pause 60
      done
      say "restarting with ${runs:-an unknown number of} runs in flight"
    fi
    tag=$(
      {
        lock9
        t=$(cat "$staged/RELEASE" 2>/dev/null) || { disarm; exit 0; }
        host_startable || { say "$t failed: $plist is missing"; disarm; exit 1; }
        say "$t stopping"
        trap recover EXIT
        trap 'exit 1' HUP INT TERM
        host_stop
        rm -rf "$HOME/.t3-server.prev"
        mv "$HOME/.t3-server" "$HOME/.t3-server.prev"
        mv "$staged" "$HOME/.t3-server"
        if ! host_start; then
          trap '' HUP INT TERM
          if [ ! -d "$HOME/.t3-server.prev" ]; then
            # Nothing to roll back to, so the new release stays and gets a second try.
            if restart_in_place; then
              trap - EXIT
              say "$t started on a second try"
              echo "$t"
              exit 0
            fi
            trap - EXIT
            say "$t failed: could not start, and there is no earlier release to roll back to"
            disarm
            exit 1
          fi
          old=$(cat "$HOME/.t3-server.prev/RELEASE" 2>/dev/null) || old=the previous release
          rm -rf "$HOME/.t3-server"
          mv "$HOME/.t3-server.prev" "$HOME/.t3-server"
          if restart_in_place; then
            trap - EXIT
            say "$t failed: rolled back to $old"
          else
            trap - EXIT
            say "$t failed: could not start, and $old did not start again"
          fi
          disarm
          exit 1
        fi
        trap - EXIT HUP INT TERM
        say "$t started"
        echo "$t"
      } 9>"$lock"
    )
    # Another restart, such as `apply --now`, took the release first.
    [ -n "$tag" ] || { say "nothing staged to restart onto"; exit 0; }
    # A release with index migrations can take minutes on a big database.
    status=0
    i=0
    until [ "$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ]; do
      i=$((i + 1))
      [ $i -gt 3600 ] && { say "$tag failed: not ready after 60m"; status=1; break; }
      $pause 1
    done
    [ $status -ne 0 ] || say "$tag ready"
    [ "$arg" != --now ] || exit $status
    # A release staged since this restart took its own is still this restart's to apply.
    next=$({
      lock9
      if [ -e "$staged/RELEASE" ]; then cat "$staged/RELEASE"; else disarm; fi
    } 9>"$lock")
    [ -n "$next" ] || exit $status
    say "$next staged during the restart: it waits for the next quiet restart"
  done ;;
*)
  echo "usage: t3-install.sh stage <tag> | swap <tag> | apply [--now]" >&2
  exit 2 ;;
esac
