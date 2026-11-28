#!/usr/bin/env bash
# Switches this Linux host's T3 background service to a fork build, once no agent is working.
#
#   bash ship.sh <t3-<version>-linux-x64.tar.gz> [--now] [--notify-thread <id>] [--commit <sha>]
#                [--from-desktop [--desktop-home <dir>]]
#
# --from-desktop moves a host whose T3 runs inside the desktop app (embedded server) to the
# service: the service takes over the same T3 home (threads stay in place), and the desktop app
# gets a T3 home of its own and pairs with the service as a client. See README.md.
#
# It copies itself to ~/.t3/fork-switch and, when started from inside the T3 service (an agent
# shell), re-runs there as a transient systemd unit, because stopping the service ends its whole
# cgroup. Log: ~/.t3/fork-switch/ship.log. See README.md.
set -euo pipefail

ARCHIVE=""
NOW=0
NOTIFY=""
COMMIT=""
FROM_DESKTOP=0
DESKTOP_HOME=$HOME/.t3-desktop
QUIET_CHECKS=${T3_SHIP_QUIET_CHECKS:-4}
CHECK_SECONDS=${T3_SHIP_CHECK_SECONDS:-30}
MAX_WAIT_HOURS=${T3_SHIP_MAX_WAIT_HOURS:-8}
DETACHED=0
while [ $# -gt 0 ]; do
  case "$1" in
    --now) NOW=1 ;;
    --notify-thread) NOTIFY=$2; shift ;;
    --commit) COMMIT=$2; shift ;;
    --from-desktop) FROM_DESKTOP=1 ;;
    --desktop-home) DESKTOP_HOME=$2; shift ;;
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
  if [ "$FROM_DESKTOP" = 1 ]; then args+=(--from-desktop --desktop-home "$DESKTOP_HOME"); fi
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
log "start archive=$ARCHIVE now=$NOW notify=$NOTIFY from_desktop=$FROM_DESKTOP"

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
if [ "$FROM_DESKTOP" = 1 ]; then
  OLD_EXEC=""
  OLD_VERSION=desktop-$("$NODE" -p 'JSON.parse(process.argv[1]).serverVersion' "$OLD_RT" 2>/dev/null || echo unknown)
else
  OLD_EXEC=$(sed -n 's/^ExecStart=\(.*\)\/t3 __service-launcher$/\1/p' "$UNIT_FILE")
  OLD_VERSION=$(basename "$OLD_EXEC")
fi
log "quiet; old server $OLD_VERSION ($OLD_RT); interrupting ${#INTERRUPTED[@]} threads"

# The desktop app's server is a child of the app; quitting the app stops it and its agents.
# Its GUI session environment is kept, because this script runs in a unit without one.
DESKTOP_EXE=""
DESKTOP_ENV=()
quit_desktop() {
  local server app parent exe var val
  server=$("$NODE" -p 'JSON.parse(process.argv[1]).pid' "$OLD_RT" 2>/dev/null || true)
  [ -n "$server" ] && kill -0 "$server" 2>/dev/null || { log "desktop server not running"; return 0; }
  app=$(ps -o ppid= -p "$server" | tr -d ' ')
  DESKTOP_EXE=$(readlink -f "/proc/$app/exe" 2>/dev/null || true)
  # Electron may run the server under a helper process: climb to the app's main process.
  while parent=$(ps -o ppid= -p "$app" 2>/dev/null | tr -d ' ') && [ -n "$parent" ] && [ "$parent" != 1 ]; do
    exe=$(readlink -f "/proc/$parent/exe" 2>/dev/null || true)
    [ -n "$exe" ] && [ "$exe" = "$DESKTOP_EXE" ] || break
    app=$parent
  done
  for var in DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR XDG_SESSION_TYPE XDG_CURRENT_DESKTOP; do
    val=$(tr '\0' '\n' <"/proc/$app/environ" 2>/dev/null | sed -n "s/^$var=//p" | head -1 || true)
    if [ -n "$val" ]; then DESKTOP_ENV+=("--setenv=$var=$val"); fi
  done
  log "quitting the desktop app (pid $app, $DESKTOP_EXE; server pid $server)"
  kill -TERM "$app" 2>/dev/null || true
  for _ in $(seq 1 60); do
    if ! kill -0 "$server" 2>/dev/null && [ -z "$(desktop_pids)" ]; then return 0; fi
    sleep 1
  done
  log "desktop app still alive after 60 s; killing it"
  desktop_pids | xargs -r kill -KILL 2>/dev/null || true
  kill -KILL "$server" 2>/dev/null || true
  sleep 2
}
desktop_pids() {
  local d
  for d in /proc/[0-9]*; do
    [ "$(readlink -f "$d/exe" 2>/dev/null)" = "$DESKTOP_EXE" ] && printf '%s\n' "${d#/proc/}"
  done
  return 0
}
# A GUI process in a unit of its own: one started from this transient unit dies with it.
launch_gui() {
  systemd-run --user --collect --quiet --unit "t3-desktop-$(date +%s%N)" "${DESKTOP_ENV[@]}" \
    -p WorkingDirectory="$HOME" "$@" >>"$LOG" 2>&1
}

# --- 4. Stop, back up the database, the unit and the old runtime -------------------------------
mkdir -p "$BACKUP"
if [ "$FROM_DESKTOP" = 1 ]; then
  quit_desktop
  printf '%s\n' "$DESKTOP_EXE" >"$BACKUP/desktop-exe"
  # The whole userdata (threads, attachments, logs), kept until the move is verified.
  need=$(du -sk "$USERDATA" 2>/dev/null | cut -f1 || true)
  free=$(df -Pk "$WORK" | awk 'NR==2 {print $4}' || true)
  if [ -n "$need" ] && [ "${free:-0}" -gt $((need + 1048576)) ]; then
    if ! cp -a "$USERDATA" "$BACKUP/userdata"; then
      log "userdata backup failed; reopening the desktop app and stopping"
      if [ -n "$DESKTOP_EXE" ]; then launch_gui "$DESKTOP_EXE" || true; fi
      exit 4
    fi
    log "full userdata backup at $BACKUP/userdata (${need} KiB)"
  else
    log "not enough space for a full userdata backup (${need} KiB, ${free} KiB free); backing up the databases only"
  fi
else
  systemctl --user stop "$UNIT"
fi
for f in statev2.sqlite statev2.sqlite-wal statev2.sqlite-shm server-owner.sqlite server-owner.sqlite-journal settings.json; do
  if [ -e "$USERDATA/$f" ]; then cp -p "$USERDATA/$f" "$BACKUP/$f"; fi
done
if [ "$FROM_DESKTOP" = 0 ]; then
  cp -p "$UNIT_FILE" "$BACKUP/$UNIT"
  cp -p "$T3HOME/runtime/service-state.json" "$BACKUP/service-state.json"
fi
cp -p "$HOME/.local/bin/t3" "$BACKUP/t3-launcher" 2>/dev/null || true
cp -p "$T3HOME/bin/t3" "$BACKUP/t3-home-launcher" 2>/dev/null || true
# The new server prunes runtimes it does not run; a hardlinked copy outside versions/ survives.
ROLLBACK=$WORK/rollback/$OLD_VERSION
if [ -n "$OLD_EXEC" ] && [ "$OLD_VERSION" != "$VERSION" ] && [ ! -e "$ROLLBACK/t3" ]; then
  mkdir -p "$WORK/rollback"
  cp -al "$OLD_EXEC" "$ROLLBACK"
fi
printf '%s\n' "$BACKUP" >"$WORK/last-backup"
if [ "$FROM_DESKTOP" = 1 ]; then ROLLBACK="the desktop app ($DESKTOP_EXE), unchanged"; fi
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
# Coming from the desktop app, its CLI shims would run the app's bundled server CLI; they go too.
write_launcher() {
  mkdir -p "$(dirname "$1")"
  printf '#!/bin/sh\nexec %s "$@"\n' "'$2'" >"$1.tmp" && chmod 755 "$1.tmp" && mv "$1.tmp" "$1"
}
repoint_launcher() {
  if [ "$FROM_DESKTOP" = 1 ]; then
    write_launcher "$HOME/.local/bin/t3" "$1"
    if [ -e "$T3HOME/bin/t3" ]; then write_launcher "$T3HOME/bin/t3" "$1"; fi
    return 0
  fi
  grep -q "$VERSIONS/" "$HOME/.local/bin/t3" 2>/dev/null || return 0
  write_launcher "$HOME/.local/bin/t3" "$1"
}

# The desktop app gets its own T3 home: every launcher of it (menu entry, autostart) sets
# T3CODE_HOME, so it never competes with the service for this one.
DESKTOP_ENTRIES=$WORK/desktop-entries
desktop_as_client() {
  [ -n "$DESKTOP_EXE" ] || DESKTOP_EXE=$(cat "$BACKUP/desktop-exe" 2>/dev/null || true)
  [ -n "$DESKTOP_EXE" ] || { log "desktop app executable unknown; launchers left alone"; return 0; }
  mkdir -p "$DESKTOP_HOME" "$HOME/.local/share/applications" "$BACKUP/autostart"
  : >"$DESKTOP_ENTRIES"
  local f out
  for f in /usr/share/applications/*.desktop "$HOME"/.local/share/applications/*.desktop; do
    [ -f "$f" ] && grep -q "^Exec=.*$(basename "$DESKTOP_EXE")" "$f" || continue
    grep -q "T3CODE_HOME=" "$f" && continue
    out=$HOME/.local/share/applications/$(basename "$f")
    if [ "$f" = "$out" ]; then cp -p "$f" "$BACKUP/$(basename "$f").local"; fi
    sed "s|^Exec=|Exec=env T3CODE_HOME=$DESKTOP_HOME |" "$f" >"$out.tmp" && mv "$out.tmp" "$out"
    printf '%s\n' "$out" >>"$DESKTOP_ENTRIES"
  done
  for f in "$HOME"/.config/autostart/*.desktop; do
    [ -f "$f" ] && grep -q "^Exec=.*$(basename "$DESKTOP_EXE")" "$f" || continue
    grep -q "T3CODE_HOME=" "$f" && continue
    cp -p "$f" "$BACKUP/autostart/"
    sed -i "s|^Exec=|Exec=env T3CODE_HOME=$DESKTOP_HOME |" "$f"
    printf '%s\n' "$f" >>"$DESKTOP_ENTRIES"
  done
  command -v update-desktop-database >/dev/null && update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
  log "desktop launchers now use T3CODE_HOME=$DESKTOP_HOME: $(tr '\n' ' ' <"$DESKTOP_ENTRIES")"

  # Pair it with the service and open it there; a link it could not open is kept for a person.
  local link
  link=$("$NEW" pair --base-dir "$T3HOME" --label "Desktop app on $(hostname)" --ttl 24h 2>>"$LOG" | sed -n 's/^App link: //p' | head -1 || true)
  if [ -z "$link" ]; then log "t3 pair printed no app link"; return 0; fi
  ( umask 077; printf '%s\n' "$link" >"$WORK/desktop-pair-link" )
  launch_gui --setenv=T3CODE_HOME="$DESKTOP_HOME" "$DESKTOP_EXE" || log "could not start the desktop app"
  sleep 20
  if command -v xdg-open >/dev/null && launch_gui xdg-open "$link"; then
    log "desktop app started with its own home and handed the pairing link ($WORK/desktop-pair-link)"
  else
    log "could not open the pairing link; it is in $WORK/desktop-pair-link"
  fi
}
undo_desktop_client() {
  local f
  while read -r f; do
    [ -n "$f" ] || continue
    if [ -e "$BACKUP/autostart/$(basename "$f")" ] && [ "$(dirname "$f")" = "$HOME/.config/autostart" ]; then
      cp -p "$BACKUP/autostart/$(basename "$f")" "$f"
    elif [ -e "$BACKUP/$(basename "$f").local" ]; then cp -p "$BACKUP/$(basename "$f").local" "$f"
    else rm -f "$f"; fi
  done <"$DESKTOP_ENTRIES" 2>/dev/null || true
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
  if [ "$FROM_DESKTOP" = 1 ]; then desktop_as_client; else diff "$BACKUP/$UNIT" "$UNIT_FILE" >>"$LOG" 2>&1 || true; fi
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
if [ -e "$BACKUP/t3-launcher" ]; then cp -p "$BACKUP/t3-launcher" "$HOME/.local/bin/t3"; fi
if [ -e "$BACKUP/t3-home-launcher" ]; then cp -p "$BACKUP/t3-home-launcher" "$T3HOME/bin/t3"; fi
if [ "$FROM_DESKTOP" = 1 ]; then
  # Back to the desktop app's embedded server: no service, the app on its old home again.
  "$NEW" service uninstall >>"$LOG" 2>&1 || true
  rm -f "$T3HOME/runtime/service-state.json"
  undo_desktop_client
  rt=none
  if [ -n "$DESKTOP_EXE" ]; then
    since=$(date +%s)
    launch_gui "$DESKTOP_EXE" || true
    rt=$(wait_server "$since" || echo "none")
  fi
else
  if [ ! -e "$OLD_EXEC/t3" ]; then cp -al "$ROLLBACK" "$OLD_EXEC"; fi
  cp -p "$BACKUP/service-state.json" "$T3HOME/runtime/service-state.json"
  cp -p "$BACKUP/$UNIT" "$UNIT_FILE"
  systemctl --user daemon-reload
  since=$(date +%s)
  systemctl --user start "$UNIT"
  rt=$(wait_server "$since" || echo "none")
fi
log "rollback server $rt"
resume_interrupted
wake "[Fork-Umstieg] $(hostname): FEHLGESCHLAGEN, alte Version $OLD_VERSION wiederhergestellt. Log: $LOG"
exit 3
