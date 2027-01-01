#!/usr/bin/env bash
# The ACP agent orchestration-scale delegates to. One bash process per child thread costs a few
# MB, where a node agent costs about 50, so 1000 children fit on one machine. It plays the
# directive in its prompt and never reads files or runs commands:
#
#   bench-child id=<n> steps=<m> k=<k> gate=<name> step_ms=<ms>
#
# It emits k steps, waits until <gate dir>/release-<name> exists (or the turn is cancelled), then
# emits the rest. With k=m it never waits. Every state change is appended to the events log, one
# line per write so concurrent appends stay whole: "<epoch seconds> <id> <event> [detail]".
#
# Usage: child-agent.sh <events log> <gate dir>
set -u
LOG=$1
GATES=$2
PARTIAL=""
CANCELLED=0
SESSION=""

log() { printf '%s %s %s %s\n' "$EPOCHREALTIME" "$1" "$2" "${3:-}" >>"$LOG"; }
send() { printf '%s\n' "$1"; }
reply() { send "{\"jsonrpc\":\"2.0\",\"id\":$1,\"result\":$2}"; }
fail() { send "{\"jsonrpc\":\"2.0\",\"id\":$1,\"error\":{\"code\":-32601,\"message\":\"$2\"}}"; }

# Reads one line within $1 seconds into LINE. 0: a line, 1: timeout, 2: end of input.
next_line() {
  local chunk status
  IFS= read -r -t "$1" chunk
  status=$?
  if ((status == 0)); then
    LINE="$PARTIAL$chunk"
    PARTIAL=""
    return 0
  fi
  # A timeout keeps what arrived of a line; the rest comes with the next read.
  if ((status > 128)); then
    PARTIAL="$PARTIAL$chunk"
    return 1
  fi
  return 2
}

# Answers everything but a prompt. Returns 0 when it handled the line.
handle() {
  local line=$1 id="" method=""
  [[ $line =~ \"method\":\"([^\"]+)\" ]] && method=${BASH_REMATCH[1]}
  [[ $line =~ ^\{\"jsonrpc\":\"2.0\",\"id\":(\"[^\"]*\"|[0-9]+) || $line =~ [,{]\"id\":(\"[^\"]*\"|[0-9]+)[,}] ]] && id=${BASH_REMATCH[1]}
  case $method in
    session/cancel)
      CANCELLED=1
      return 0
      ;;
    initialize)
      reply "$id" '{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":false,"audio":false,"embeddedContext":false}},"authMethods":[],"agentInfo":{"name":"t3-bench-child","version":"1"}}'
      ;;
    session/new | session/load)
      if [[ $method == session/load && $line =~ \"sessionId\":\"([^\"]+)\" ]]; then
        SESSION=${BASH_REMATCH[1]}
        reply "$id" '{"models":{"currentModelId":"bench-child","availableModels":[{"modelId":"bench-child","name":"Bench child"}]}}'
      else
        SESSION="bench-$$-$RANDOM$RANDOM"
        reply "$id" "{\"sessionId\":\"$SESSION\",\"models\":{\"currentModelId\":\"bench-child\",\"availableModels\":[{\"modelId\":\"bench-child\",\"name\":\"Bench child\"}]}}"
      fi
      ;;
    session/close)
      CANCELLED=1
      reply "$id" '{}'
      ;;
    authenticate | session/set_mode | session/set_model | session/set_config_option)
      reply "$id" '{}'
      ;;
    session/prompt)
      return 1
      ;;
    "")
      ;;
    *)
      [[ -n $id ]] && fail "$id" "Method not found: $method"
      ;;
  esac
  return 0
}

# Waits $1 seconds while still answering the client. Returns 1 when the turn was cancelled.
pause() {
  local deadline=$((${EPOCHREALTIME/./} + $1)) now left
  while true; do
    now=${EPOCHREALTIME/./}
    left=$((deadline - now))
    ((left <= 0)) && return 0
    printf -v wait '%d.%06d' $((left / 1000000)) $((left % 1000000))
    if next_line "$wait"; then
      handle "$LINE" || log "$TASK" "unexpected-prompt"
      ((CANCELLED)) && return 1
    elif (($? == 2)); then
      exit 0
    fi
  done
}

# Waits for the gate file, checking once a second. Returns 1 when the turn was cancelled.
await_gate() {
  while [[ ! -e "$GATES/release-$1" ]]; do
    pause 1000000 || return 1
  done
}

step() {
  send "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$SESSION\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"$1\"}}}}"
}

prompt() {
  local id=$1 line=$2 steps=1 k=1 gate=none step_us=0 i
  TASK=unknown
  if [[ $line =~ bench-child\ id=([0-9]+)\ steps=([0-9]+)\ k=([0-9]+)\ gate=([a-z]+)\ step_ms=([0-9]+) ]]; then
    TASK=${BASH_REMATCH[1]}
    steps=${BASH_REMATCH[2]}
    k=${BASH_REMATCH[3]}
    gate=${BASH_REMATCH[4]}
    step_us=$((BASH_REMATCH[5] * 1000))
  fi
  CANCELLED=0
  # A prompt without a directive is T3 resuming the turn after a restart: answer and end.
  if [[ $TASK == unknown ]]; then
    log continuation start "$$"
    step "bench-child continuation."
    reply "$id" '{"stopReason":"end_turn"}'
    return
  fi
  log "$TASK" start "$$"
  for ((i = 1; i <= steps; i++)); do
    if ((i == k + 1 && k < steps)); then
      log "$TASK" waiting "$gate"
      await_gate "$gate" || break
    fi
    pause "$step_us" || break
    step "step $i of $steps. "
    log "$TASK" step "$i"
  done
  if ((CANCELLED)); then
    log "$TASK" end cancelled
    reply "$id" '{"stopReason":"cancelled"}'
  else
    step "bench-child $TASK done."
    log "$TASK" end done
    reply "$id" '{"stopReason":"end_turn"}'
  fi
}

while true; do
  next_line 3600
  case $? in
    0) ;;
    1) continue ;;
    *) exit 0 ;;
  esac
  if ! handle "$LINE"; then
    [[ $LINE =~ ^\{\"jsonrpc\":\"2.0\",\"id\":(\"[^\"]*\"|[0-9]+) || $LINE =~ [,{]\"id\":(\"[^\"]*\"|[0-9]+)[,}] ]]
    prompt "${BASH_REMATCH[1]}" "$LINE"
  fi
done
