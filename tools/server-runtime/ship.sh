#!/usr/bin/env bash
# Switches this Linux host's T3 background service to a fork build, once no agent is working.
#
#   bash ship.sh <t3-<version>-linux-x64.tar.gz> [--now] [--notify-thread <id>] [--commit <sha>]
#
# It copies itself to ~/.t3/fork-switch and, when started from inside the T3 service (an agent
# shell), re-runs there as a transient systemd unit, because stopping the service ends its whole
# cgroup. Log: ~/.t3/fork-switch/ship.log. See README.md.
set -euo pipefail

ARCHIVE=""
NOW=0
NOTIFY=""
COMMIT=""
QUIET_CHECKS=${T3_SHIP_QUIET_CHECKS:-4}
CHECK_SECONDS=${T3_SHIP_CHECK_SECONDS:-30}
MAX_WAIT_HOURS=${T3_SHIP_MAX_WAIT_HOURS:-8}
DETACHED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --now) NOW=1 ;;
    --notify-thread) NOTIFY=$2; shift ;;
    --commit) COMMIT=$2; shift ;;
    --detached) DETACHED=1 ;;
    -*) echo "unknown flag $1" >&2; exit 64 ;;
    *) ARCHIVE=$1 ;;
  esac
  shift
done
[ -n "$ARCHIVE" ] || { echo "usage: ship.sh <archive> [--now] [--notify-thread <id>] [--commit <sha>]" >&2; exit 64; }

T3HOME=${T3CODE_HOME:-$HOME/.t3}
VERSIONS=$T3HOME/runtime/versions
USERDATA=$T3HOME/userdata
WORK=$T3HOME/fork-switch
LOG=$WORK/ship.log
UNIT=t3code.service
UNIT_FILE=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT
mkdir -p "$WORK"

log() { printf '%s %s\n' "$(date -Iseconds)" "$*" >>"$LOG"; }

# --- 1. Leave the service's process tree -------------------------------------------------------
if [ "$DETACHED" = 0 ]; then
  ARCHIVE=$(realpath "$ARCHIVE")
  [ -f "$ARCHIVE" ] || { echo "archive $ARCHIVE missing" >&2; exit 66; }
  install -m 0755 "$0" "$WORK/ship.sh"
  args=("$ARCHIVE" --detached)
  if [ "$NOW" = 1 ]; then args+=(--now); fi
  if [ -n "$NOTIFY" ]; then args+=(--notify-thread "$NOTIFY"); fi
  if [ -n "$COMMIT" ]; then args+=(--commit "$COMMIT"); fi
  name="t3-fork-ship-$(date +%Y%m%d-%H%M%S)"
  systemd-run --user --collect --unit "$name" --setenv=T3CODE_HOME="$T3HOME" \
    --setenv=PATH="$PATH" -p WorkingDirectory="$HOME" bash "$WORK/ship.sh" "${args[@]}" >/dev/null
  echo "started $name; log: $LOG (tail -f it, or: journalctl --user -u $name)"
  exit 0
fi

exec 9>"$WORK/ship.lock"
flock -n 9 || { log "another ship.sh is running"; exit 75; }
trap 'log "FAILED (line $LINENO)"' ERR

STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=$WORK/backup-$STAMP
log "start archive=$ARCHIVE now=$NOW notify=$NOTIFY"

# --- 2. Unpack next to the installed runtimes --------------------------------------------------
STEM=$(basename "$ARCHIVE" .tar.gz)            # t3-<version>-linux-x64
VERSION=${STEM#t3-}
VERSION=${VERSION%-linux-*}
TARGET=$VERSIONS/$VERSION
if [ "$(cat "$TARGET/.install-complete" 2>/dev/null)" != "$VERSION" ]; then
  STAGING=$VERSIONS/.staging-$VERSION
  rm -rf "$STAGING" && mkdir -p "$STAGING"
  tar -xzf "$ARCHIVE" -C "$STAGING"
  got=$("$STAGING/$STEM/t3" --version 2>&1 | tail -1)
  [ "$got" = "t3 v$VERSION" ] || { log "unpacked t3 reports '$got', expected 't3 v$VERSION'"; exit 65; }
  printf '%s' "$VERSION" >"$STAGING/$STEM/.install-complete"
  rm -rf "$TARGET"
  mv "$STAGING/$STEM" "$TARGET"
  rm -rf "$STAGING"
  log "installed runtime $TARGET"
fi
if [ -n "$COMMIT" ]; then
  printf '{"version":"%s","commit":"%s"}\n' "$VERSION" "$COMMIT" >"$TARGET/fork-build.json"
fi
NEW=$TARGET/t3

# --- 3. Wait until no agent works and nobody records a voice message ---------------------------
NODE=$(command -v node || true)
[ -n "$NODE" ] || NODE=$(ls -d "$HOME"/fleet/tools/node*/bin/node 2>/dev/null | tail -1)
busy_threads() {
  "$NODE" --no-warnings -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    for (const r of db.prepare("select distinct thread_id from orchestration_v2_projection_runs where status in (\x27running\x27,\x27starting\x27,\x27queued\x27,\x27preparing\x27,\x27waiting\x27)").all()) console.log(r.thread_id);
  ' "$USERDATA/statev2.sqlite"
}
voice_live() { [ -n "$(ls -A "$HOME/.t3-voice/live" 2>/dev/null)" ]; }

if [ "$NOW" = 1 ]; then QUIET_CHECKS=1; fi
quiet=0
give_up=$(( $(date +%s) + MAX_WAIT_HOURS * 3600 ))
while [ "$quiet" -lt "$QUIET_CHECKS" ]; do
  [ "$(date +%s)" -lt "$give_up" ] || { log "gave up: never quiet for long enough"; exit 2; }
  if [ "$NOW" = 1 ]; then busy=""; elif ! busy=$(busy_threads 2>>"$LOG"); then busy=unreadable; fi
  if [ -z "$busy" ] && ! voice_live; then quiet=$((quiet + 1)); else quiet=0; fi
  [ "$quiet" -ge "$QUIET_CHECKS" ] || sleep "$CHECK_SECONDS"
done
mapfile -t INTERRUPTED < <(busy_threads 2>/dev/null | grep -Ev "^(${NOTIFY:-none})$" || true)
OLD_RT=$(cat "$USERDATA/server-runtime.json" 2>/dev/null || echo '{}')
OLD_EXEC=$(sed -n 's/^ExecStart=\(.*\)\/t3 __service-launcher$/\1/p' "$UNIT_FILE")
OLD_VERSION=$(basename "$OLD_EXEC")
log "quiet; old service $OLD_VERSION ($OLD_RT); interrupting ${#INTERRUPTED[@]} threads"

# --- 4. Stop, back up the database, the unit and the old runtime -------------------------------
systemctl --user stop "$UNIT"
mkdir -p "$BACKUP"
for f in statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm server-owner.sqlite server-owner.sqlite-journal settings.json; do
  if [ -e "$USERDATA/$f" ]; then cp -p "$USERDATA/$f" "$BACKUP/$f"; fi
done
cp -p "$UNIT_FILE" "$BACKUP/$UNIT"
cp -p "$T3HOME/runtime/service-state.json" "$BACKUP/service-state.json"
cp -p "$HOME/.local/bin/t3" "$BACKUP/t3-launcher" 2>/dev/null || true
# The new server prunes runtimes it does not run; a hardlinked copy outside versions/ survives.
ROLLBACK=$WORK/rollback/$OLD_VERSION
if [ -n "$OLD_VERSION" ] && [ "$OLD_VERSION" != "$VERSION" ] && [ ! -e "$ROLLBACK/t3" ]; then
  mkdir -p "$WORK/rollback"
  cp -al "$OLD_EXEC" "$ROLLBACK"
fi
printf '%s\n' "$BACKUP" >"$WORK/last-backup"
log "backup at $BACKUP, old runtime kept at $ROLLBACK"

# A server started after $1 that answers HTTP. Migrations on a large database can take minutes.
wait_server() {
  local since=$1 deadline=$(( $(date +%s) + 900 )) rt started origin
  while [ "$(date +%s)" -lt "$deadline" ]; do
    rt=$(cat "$USERDATA/server-runtime.json" 2>/dev/null || true)
    started=$("$NODE" -p 'Date.parse(JSON.parse(process.argv[1]).startedAt)/1000|0' "$rt" 2>/dev/null || echo 0)
    origin=$("$NODE" -p 'JSON.parse(process.argv[1]).origin' "$rt" 2>/dev/null || true)
    if [ "$started" -ge "$since" ] && curl -fsS -m 5 -o /dev/null "$origin/" 2>/dev/null; then
      printf '%s' "$rt"
      return 0
    fi
    sleep 5
  done
  return 1
}

# Only a launcher that already points into versions/ is rewritten, like `t3 update` does.
repoint_launcher() {
  local launcher=$HOME/.local/bin/t3
  grep -q "$VERSIONS/" "$launcher" 2>/dev/null || return 0
  printf '#!/bin/sh\nexec %s "$@"\n' "'$1'" >"$launcher.tmp" && chmod 755 "$launcher.tmp" && mv "$launcher.tmp" "$launcher"
}

send_thread() {
  for _ in 1 2 3 4 5; do
    if out=$("$HOME/.local/bin/t3" thread send "$1" "$2" 2>&1); then log "thread send $1: $out"; return 0; fi
    log "thread send $1 failed: $out"
    sleep 15
  done
}
resume_interrupted() {
  for t in "${INTERRUPTED[@]}"; do
    send_thread "$t" "[T3 neu gestartet] Der T3-Server auf $(hostname) wurde fuer ein Update neu gestartet und hat deinen Turn unterbrochen. Mach dort weiter, wo du aufgehoert hast."
  done
}
wake() { if [ -n "$NOTIFY" ]; then send_thread "$NOTIFY" "$1"; fi; }

# --- 5. Repoint the service and start it -------------------------------------------------------
since=$(date +%s)
if "$NEW" service install --allow-downgrade >>"$LOG" 2>&1 && rt=$(wait_server "$since") &&
  [ "$("$NODE" -p 'JSON.parse(process.argv[1]).serverVersion' "$rt")" = "$VERSION" ]; then
  repoint_launcher "$NEW"
  diff "$BACKUP/$UNIT" "$UNIT_FILE" >>"$LOG" 2>&1 || true
  log "new server $rt"
  printf '%s %s %s\n' "$STAMP" "$VERSION" "${COMMIT:-}" >"$WORK/done"
  resume_interrupted
  wake "[Fork-Umstieg] $(hostname) laeuft auf dem Fork ($VERSION${COMMIT:+, $COMMIT}). Alte Version $OLD_VERSION liegt in $ROLLBACK. Log: $LOG"
  log "done"
  exit 0
fi

# --- 6. Roll back ------------------------------------------------------------------------------
log "new server did not come up on $VERSION; rolling back to $OLD_VERSION"
# The keeper (hosts job t3-fork-ship) never retries a version that rolled back here.
printf '%s\n' "$STAMP" >"$WORK/failed-$VERSION"
tail -n 40 "$USERDATA/logs/boot-service.log" >>"$LOG" 2>/dev/null || true
systemctl --user stop "$UNIT" || true
# The fork may have migrated the database forward; the old server needs the old files.
for f in statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm server-owner.sqlite server-owner.sqlite-journal; do
  rm -f "$USERDATA/$f"
  if [ -e "$BACKUP/$f" ]; then cp -p "$BACKUP/$f" "$USERDATA/$f"; fi
done
if [ ! -e "$OLD_EXEC/t3" ]; then cp -al "$ROLLBACK" "$OLD_EXEC"; fi
cp -p "$BACKUP/service-state.json" "$T3HOME/runtime/service-state.json"
cp -p "$BACKUP/$UNIT" "$UNIT_FILE"
if [ -e "$BACKUP/t3-launcher" ]; then cp -p "$BACKUP/t3-launcher" "$HOME/.local/bin/t3"; fi
systemctl --user daemon-reload
since=$(date +%s)
systemctl --user start "$UNIT"
rt=$(wait_server "$since" || echo "none")
log "rollback server $rt"
resume_interrupted
wake "[Fork-Umstieg] $(hostname): FEHLGESCHLAGEN, alte Version $OLD_VERSION wiederhergestellt. Log: $LOG"
exit 3
