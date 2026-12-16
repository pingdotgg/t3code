#!/usr/bin/env bash
# end-left.sh --gone <gates folder> | --in <folder>: ends, by PID, what the running user has left behind, and says each
# (fork/ultra/tests.sh). --gone: every process whose working folder was under a gate folder of <gates folder> that is no
# longer there (a gate's own folder goes once three newer ones are kept: ultra.yml), so a server an earlier gate's test
# left can't load this one. --in: every process whose working folder is under <folder>, once a gate's suites have all
# run, so nothing a test started outlives its gate. Never another user's process, never what runs this. TERM, then KILL
# five seconds on, each only to the very process chosen (its start time, read again before each signal: a PID used again
# is never signalled). Each line, once the process is gone: "ended, left by <what>: <pid> <name>, in <folder>"; nothing
# at all where nothing was left. One that outlives its KILL is said, and the exit is 1.
set -euo pipefail
mode=${1:-} where=${2:-}
case "$mode" in --gone | --in) ;; *) echo "end-left.sh --gone <gates folder> | --in <folder>" >&2; exit 2 ;; esac
[ -n "$where" ] && [ "${where#/}" != "$where" ] || { echo "end-left.sh: $mode takes an absolute folder" >&2; exit 2; }
where=${where%/}
# What runs this, to 1 (left.sh's way): never ended.
mine=" " pid=$$
while [ -n "$pid" ]; do
  mine+="$pid "
  [ "$pid" -gt 1 ] || break
  pid=$(awk '/^PPid:/ {print $2}' "/proc/$pid/status" 2> /dev/null) || break
done
# A process's start time, in clock ticks since boot (stat's 22nd field, counted after its name): the same PID with another
# start time is another process. Empty, and no failure, for one that's gone: it may end between its discovery and this.
started() { awk '{sub(/^.*\) /, ""); print $20}' "/proc/$1/stat" 2> /dev/null || true; }
gone() { # <pid> <start time>: ended, or a zombie, or its PID another process's now
  local now state
  now=$(started "$1")
  [ "$now" = "$2" ] || return 0
  state=$(awk '/^State:/ {print $2}' "/proc/$1/status" 2> /dev/null) || return 0
  [ "$state" = Z ]
}
targets=() starts=() lines=()
while read -r pid name; do
  [[ $mine != *" $pid "* ]] || continue
  at=$(readlink "/proc/$pid/cwd" 2> /dev/null) || continue
  folder=${at% (deleted)}
  case "$mode" in
    --gone)
      case "$folder" in "$where"/*) ;; *) continue ;; esac
      gate=${folder#"$where"/}
      gate=${gate%%/*}
      [ ! -d "$where/$gate" ] || continue
      by="a gate whose folder is gone ($gate)"
      ;;
    --in)
      case "$folder" in "$where" | "$where"/*) ;; *) continue ;; esac
      by="this run"
      ;;
  esac
  start=$(started "$pid")
  [ -n "$start" ] || continue
  targets+=("$pid") starts+=("$start")
  lines+=("$(printf 'ended, left by %s: %s %s, in %s' "$by" "$pid" "$name" "$at")")
done < <({ ps -u "$(id -un)" -o pid=,comm= || [ $? = 1 ]; })
[ "${#targets[@]}" -gt 0 ] || exit 0
# signal <name>: to each target still the process it was, then wait (ten looks, half a second apart) for each to go.
pending=("${!targets[@]}")
signal() {
  local i left
  for i in "${pending[@]}"; do gone "${targets[i]}" "${starts[i]}" || kill -"$1" "${targets[i]}" 2> /dev/null || true; done
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    left=()
    for i in "${pending[@]}"; do
      if gone "${targets[i]}" "${starts[i]}"; then echo "${lines[i]}$2"; else left+=("$i"); fi
    done
    pending=("${left[@]}")
    [ "${#pending[@]}" -gt 0 ] || return 0
    sleep 0.5
  done
}
signal TERM ""
[ "${#pending[@]}" -gt 0 ] && signal KILL " (at KILL)"
[ "${#pending[@]}" -eq 0 ] || {
  for i in "${pending[@]}"; do echo "still running after its KILL: ${targets[i]}"; done
  exit 1
}
