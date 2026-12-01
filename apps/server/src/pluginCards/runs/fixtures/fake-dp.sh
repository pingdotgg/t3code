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

# Unscripted close flow outcomes, with dp's real exit codes: FAKE_DP_INITIATIVE (open, closed or
# missing), FAKE_DP_PAIR (none, not_found or a pair state), FAKE_DP_PAIR_CLOSE (closed or refused)
# and FAKE_DP_CLOSE (success, consult_missing or design_sweep_open).
case "$1 $2" in
  "pair status")
    case "${FAKE_DP_PAIR:-}" in
      '') cat "$here/pair-status.json" ;;
      none) printf '%s\n' '{"v":1,"type":"pair-status","pairs":null}' ;;
      not_found)
        printf 'dp: no pair record for %s\nERROR_CODE=pair_not_found\n' "$3" >&2
        exit 2
        ;;
      *) printf '{"v":1,"type":"pair-status","pairs":[{"initiative":"%s","state":"%s"}]}\n' "$3" "$FAKE_DP_PAIR" ;;
    esac
    ;;
  "pair close")
    case "${FAKE_DP_PAIR_CLOSE:-}" in
      closed)
        printf '{"v":1,"type":"pair-close","ok":true,"record":{"initiative":"%s","state":"closed","roles":{"supervisor":{"session_id":"","incarnation":1}}},"next":[]}\n' "$3"
        ;;
      refused)
        printf 'dp: pair %s refused to close: supervisor lease held\nERROR_CODE=pair_refused\n' "$3" >&2
        exit 21
        ;;
      *)
        printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
        exit 2
        ;;
    esac
    ;;
  "initiative close")
    case "${FAKE_DP_CLOSE:-}" in
      success) printf 'Initiative %s closed.\n' "$3" ;;
      consult_missing)
        printf 'dp: no consult covers HEAD of the checkout; run a consult or pass --consult-skip\nERROR_CODE=consult_missing\n' >&2
        exit 7
        ;;
      design_sweep_open)
        printf 'dp: design sweep for %s is still open\nERROR_CODE=design_sweep_open\n' "$3" >&2
        exit 4
        ;;
      *)
        printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
        exit 2
        ;;
    esac
    ;;
  "tab caps")
    printf '%s\n' '{"v":1,"type":"tab-caps","available":true,"reason":"ok","tmux_version":"3.8","socket":"/tmp/tmux-1000/default","inside_tmux":true,"caller_pane":"%54","session_id":"$17","session_name":"main","session_group":"main","claude_found":true,"claude_path":"/home/user/.local/bin/claude","claude_version":"2.1.332","messaging":{"usable":false,"reason":"probe_not_passed"}}'
    ;;
  "initiative show")
    case "${FAKE_DP_INITIATIVE:-open}" in
      missing)
        printf 'dp: initiative %s does not exist\nERROR_CODE=not_found\n' "$3" >&2
        exit 2
        ;;
      closed) closed=true ;;
      *) closed=false ;;
    esac
    printf '{"initiative":{"slug":"%s","title":null,"repos":null},"parts":null,"waves":null,"closed":%s}\n' "$3" "$closed"
    ;;
  catalog*) printf '%s\n' '{"version":"0.81.0","nouns":[]}' ;;
  *)
    printf 'dp: unknown command: %s\nERROR_CODE=usage\n' "$*" >&2
    exit 2
    ;;
esac
