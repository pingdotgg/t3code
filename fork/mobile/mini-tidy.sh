#!/usr/bin/env bash
# Removes a release's copy on the mini and what it built, unless a build of it may still run there: mini-build.sh, a process
# of this user working in the copy or naming a path in it (a build's children outlive it when it is killed, and some run
# from elsewhere with the copy's paths). When that can't be known, the copy stays. Runs on the mini, sent by
# fork/mobile/release.sh over ssh's stdin. usage: mini-tidy.sh <copy>
set -euo pipefail
COPY=${1:-}
[[ $COPY =~ ^phone-[0-9a-f]{12}-[0-9]{12}$ ]] || { echo "not a copy's name: $COPY" >&2; exit 1; }
W=$HOME/work/invapp-desk.noindex
# Every working folder of this user's processes, read whole before it is searched; a listing that fails keeps the copy.
if ! cwds=$(lsof -a -u "$(id -un)" -d cwd -Fn 2> /dev/null); then
  echo "couldn't list what works in $COPY on the mini: its copy stays" >&2
  exit 1
fi
# Whether a process's command line matches: pgrep's 1 is "none", and a status it gives for its own failure keeps the copy.
running() {
  local code=0
  pgrep -f "$1" > /dev/null || code=$?
  [ "$code" = 0 ] && return 0
  [ "$code" = 1 ] && return 1
  echo "couldn't search the processes on the mini (pgrep $code): $COPY's copy stays" >&2
  exit 1
}
# "[m]" and "[/]" keep pgrep from matching the shell that asks (its own command line names the copy without a slash).
if running "[m]ini-build.sh $COPY " || running "[/]$COPY/" || grep -qxE "n$W/$COPY(/.*)?" <<< "$cwds"; then
  echo "a build of $COPY still runs on the mini: its copy stays" >&2
  exit 1
fi
rm -rf "$W/$COPY" "$W/out/$COPY.xcarchive" "$W/out/$COPY-arm64-unsigned.apk"
