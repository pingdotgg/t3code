#!/bin/sh
# Stand-in for dp in tests. With FAKE_DP_DIR set it logs each call's arguments, tab-joined, to
# calls.log, and replays scripted outcomes <n>.out, <n>.err and <n>.code while next names one.
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

# The digest verb writes digest-state.json, so nothing that reads runs may reach it. This is checked
# before any scripted reply so that a reply meant for another verb cannot hide the call.
forbid_digest() {
  if [ "$1 $2" = "pair digest" ]; then
    printf 'dp: pair digest must not be called by tests of the runs view\nERROR_CODE=forbidden\n' >&2
    exit 64
  fi
}

if [ -n "${FAKE_DP_DIR:-}" ]; then
  tab=$(printf '\t')
  line=""
  sep=""
  for arg in "$@"; do
    line="$line$sep$arg"
    sep=$tab
  done
  printf '%s\n' "$line" >>"$FAKE_DP_DIR/calls.log"
  forbid_digest "$@"

  if [ -f "$FAKE_DP_DIR/next" ]; then
    n=$(cat "$FAKE_DP_DIR/next")
    case "$n" in
      '' | *[!0-9]*) ;;
      *)
        if [ -f "$FAKE_DP_DIR/$n.out" ]; then
          cat "$FAKE_DP_DIR/$n.out"
          if [ -f "$FAKE_DP_DIR/$n.err" ]; then cat "$FAKE_DP_DIR/$n.err" >&2; fi
          code=0
          if [ -f "$FAKE_DP_DIR/$n.code" ]; then code=$(cat "$FAKE_DP_DIR/$n.code"); fi
          printf '%s\n' "$((n + 1))" >"$FAKE_DP_DIR/next"
          exit "$code"
        fi
        ;;
    esac
  fi
fi

forbid_digest "$@"

case "$1 $2" in
  "pair status") cat "$here/pair-status.json" ;;
  "tab caps")
    printf '%s\n' '{"v":1,"type":"tab-caps","available":true,"reason":"ok","tmux_version":"3.8","socket":"/tmp/tmux-1000/default","inside_tmux":true,"caller_pane":"%54","session_id":"$17","session_name":"main","session_group":"main","claude_found":true,"claude_path":"/home/user/.local/bin/claude","claude_version":"2.1.332","messaging":{"usable":false,"reason":"probe_not_passed"}}'
    ;;
  "initiative show")
    printf '{"initiative":{"slug":"%s","title":null,"repos":null},"parts":null,"waves":null,"closed":false}\n' "$3"
    ;;
  catalog*) printf '%s\n' '{"version":"0.81.0","nouns":[]}' ;;
  *)
    printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
    exit 2
    ;;
esac
