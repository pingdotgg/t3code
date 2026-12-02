#!/bin/sh
# Installs an andrewcai8/t3code runtime release as this user's T3 server (t3code.service).
#   t3-install.sh stage <tag>    download, verify and unpack it to ~/.t3-server.new, with no downtime
#   t3-install.sh swap <tag>     hand the staged release to the one waiting restart and return
#                                "queued"; it does not wait for the restart or for ready
#   t3-install.sh apply [--now]  that restart: onto whatever release is staged when it runs, and
#                                again after the spacing for any release staged while it ran
# A restart cuts every agent turn and background command the server runs. So releases staged close
# together share one restart, restarts stay T3_RESTART_SPACING_MIN apart, and a restart waits up to
# T3_QUIET_WINDOW_MIN for a minute with at most T3_QUIET_RUNS runs in flight. `apply --now` waits
# for neither.
set -eu
cmd=${1:?usage: t3-install.sh stage <tag> | swap <tag> | apply [--now]}
arg=${2:-}
spacing=${T3_RESTART_SPACING_MIN:-120}
window=${T3_QUIET_WINDOW_MIN:-60}
quiet=${T3_QUIET_RUNS:-5}
node=${T3_NODE:-$HOME/.local/node/bin/node}
db=${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite
pause=${T3_INSTALL_SLEEP:-sleep}
maint=$HOME/t3-maint
log=$maint/deploy.log
staged=$HOME/.t3-server.new
unit=t3-apply-release
lock=$maint/install.lock
armed=$maint/restart-armed
self=$(readlink -f "$0")
mkdir -p "$maint"
say() { echo "$(date -Is) $*" >> "$log"; }
now() { if [ -n "${T3_INSTALL_CLOCK:-}" ]; then cat "$T3_INSTALL_CLOCK"; else date +%s; fi; }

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
  echo "$(awk '{print $1}' "$d/rt.sha")  $d/rt.tgz" | sha256sum -c --quiet
  mkdir "$d/rt"
  tar -xzf "$d/rt.tgz" -C "$d/rt"
  "$node" "$d/rt/dist/bin.mjs" --version >/dev/null
  echo "$tag" > "$d/rt/RELEASE"
  # A newer release replaces one still waiting for its restart.
  (
    flock 9
    rm -rf "$staged"
    mv "$d/rt" "$staged"
  ) 9>"$lock"
  say "$tag staged" ;;
swap)
  tag=$arg
  [ "$(cat "$staged/RELEASE" 2>/dev/null)" = "$tag" ] || { say "$tag failed: not staged"; exit 1; }
  (
    flock 9
    # While armed, the restart checks under this lock for a staged release before it exits.
    if [ -e "$armed" ] && systemctl --user is-active --quiet "$unit"; then
      say "$tag queued: the waiting restart takes it"
      exit 0
    fi
    # A restart that has just disarmed is on its way out; its name frees when it exits.
    i=0
    while systemctl --user is-active --quiet "$unit" && [ $i -lt 60 ]; do
      i=$((i + 1))
      $pause 1
    done
    touch "$armed"
    if systemd-run --user --unit="$unit" --collect --quiet \
      --setenv=T3_RESTART_SPACING_MIN="$spacing" --setenv=T3_QUIET_WINDOW_MIN="$window" \
      --setenv=T3_QUIET_RUNS="$quiet" "$self" apply; then
      say "$tag queued for the next quiet restart"
    elif systemctl --user is-active --quiet "$unit"; then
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
  while :; do
    if [ "$arg" != --now ]; then
      started=$(systemctl --user show t3code -p ActiveEnterTimestamp --value)
      last=$(date -d "$started" +%s 2>/dev/null || echo 0)
      earliest=$((last + spacing * 60))
      if [ "$(now)" -lt "$earliest" ]; then say "waiting until $(date -d "@$earliest" -Is) to restart"; fi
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
        flock 9
        t=$(cat "$staged/RELEASE" 2>/dev/null) || { disarm; exit 0; }
        say "$t stopping"
        systemctl --user stop t3code >&2 || true
        rm -rf "$HOME/.t3-server.prev"
        mv "$HOME/.t3-server" "$HOME/.t3-server.prev"
        mv "$staged" "$HOME/.t3-server"
        systemctl --user start t3code >&2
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
      flock 9
      if [ -e "$staged/RELEASE" ]; then cat "$staged/RELEASE"; else disarm; fi
    } 9>"$lock")
    [ -n "$next" ] || exit $status
    say "$next staged during the restart: it waits for the next quiet restart"
  done ;;
*)
  echo "usage: t3-install.sh stage <tag> | swap <tag> | apply [--now]" >&2
  exit 2 ;;
esac
