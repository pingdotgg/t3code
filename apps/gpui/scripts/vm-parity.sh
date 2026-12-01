#!/usr/bin/env bash
# Runs native GPUI against a disposable Conn Server for design-lab comparisons in nick-vm.
#
#   scripts/vm-parity.sh seed                      # create throwaway repos and a seeded database
#   scripts/vm-parity.sh start-gpui [theme]        # launch Conn GPUI.app
#   scripts/vm-parity.sh e2e                       # run native end-to-end checks
#   scripts/vm-parity.sh capture <owner> <out.png> # capture a window
#   scripts/vm-parity.sh stop                      # stop tracked GPUI and server processes
set -euo pipefail

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="${CONN_GPUI_DEV:-/tmp/conn-gpui-dev}"
PORT="${CONN_GPUI_PORT:-3891}"
CONN_SERVER_BIN="${CONN_SERVER_BIN:-$ROOT/target-conn-server/release/conn-server}"

stop_pid_file() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local pid
    pid="$(cat "$f" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.1
      done
    fi
    rm -f "$f"
  fi
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  seed)
    stop_pid_file "$DEV/gpui.pid"
    stop_pid_file "$DEV/server.pid"
    rm -rf "$DEV/userdata" "$DEV/state" "$DEV/bearer" "$DEV/automation-port"
    python3 "$ROOT/scripts/seed-parity.py" --dev-dir "$DEV" --state-subdir userdata
    ln -sfn "$DEV/userdata" "$DEV/state"
    echo "parity seed ready under $DEV/userdata"
    ;;

  start-gpui)
    THEME="${1:-ocean-dark}"
    stop_pid_file "$DEV/gpui.pid"
    "$ROOT/scripts/dev-server.sh" start
    if [[ ! -s "$DEV/bearer" ]]; then
      "$CONN_SERVER_BIN" auth session issue --state-dir "$DEV/state" --token-only --label conn-gpui-parity > "$DEV/bearer"
    fi
    (cd "$ROOT/../.." && cargo build -p conn-browser-panel-spike)
    (cd "$ROOT" && cargo build -p conn-app --features automation ${CARGO_FLAGS:-})
    APP_PATH="$(CONN_DEV_SIGNING_IDENTITY="${CONN_DEV_SIGNING_IDENTITY:--}" "$ROOT/scripts/bundle-app.sh" debug | tail -n 1)"
    # Resolve symlinks (e.g. shared Cargo `target/`) so LaunchServices never fails
    # `sandbox_extension_issue_file_to_process` on a symlinked bundle path.
    APP_PATH="$(cd "$(dirname "$APP_PATH")" && pwd -P)/$(basename "$APP_PATH")"
    rm -f "$DEV/automation-port"
    : > "$DEV/app.log"
    open -n "$APP_PATH" \
      --env CONN_GPUI_WINDOW=20,41,1440,900 \
      --env CONN_GPUI_SERVER="http://127.0.0.1:$PORT" \
      --env CONN_GPUI_TOKEN_FILE="$DEV/bearer" \
      --env CONN_GPUI_AUTOMATION="$DEV/automation-port" \
      --env CONN_GPUI_CONTROL_STATE_DIR="$DEV/state" \
      --env CONN_GPUI_ORBIT_SYNC=0 \
      --env CONN_GPUI_THEME="$THEME" \
      --stdout "$DEV/app.log" --stderr "$DEV/app.log"
    for _ in $(seq 1 300); do
      if [[ -s "$DEV/automation-port" ]]; then
        break
      fi
      LOG_PORT="$(sed -n 's/.*automation: listening on 127\.0\.0\.1:\([0-9][0-9]*\).*/\1/p' "$DEV/app.log" | tail -n 1)"
      if [[ -n "$LOG_PORT" ]]; then
        echo "$LOG_PORT" > "$DEV/automation-port"
        break
      fi
      sleep 0.1
    done
    AUTO_PORT="$(cat "$DEV/automation-port" 2>/dev/null || true)"
    if [[ -n "$AUTO_PORT" ]]; then
      lsof -nP -tiTCP:"$AUTO_PORT" -sTCP:LISTEN | head -1 > "$DEV/gpui.pid"
    fi
    echo "Conn GPUI.app started (pid $(cat "$DEV/gpui.pid" 2>/dev/null || echo unknown), automation port $AUTO_PORT)"
    ;;

  e2e)
    CONN_GPUI_DEV="$DEV" CONN_E2E_ALLOW_NO_VAULT=1 python3 "$ROOT/scripts/e2e.py"
    ;;

  capture)
    OWNER="${1:?window owner name}"
    OUT="${2:?output png path}"
    if [[ "$OWNER" == "conn-app" ]]; then
      OWNER="Conn GPUI"
    fi
    "$ROOT/scripts/shot.sh" "$OWNER" "$OUT"
    ;;

  stop)
    stop_pid_file "$DEV/gpui.pid"
    stop_pid_file "$DEV/server.pid"
    echo "stopped VM parity processes"
    ;;

  *)
    sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
