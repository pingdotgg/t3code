#!/usr/bin/env bash
# gate.sh <gate-folder> <sha>: is there a whole gate of that commit? fork/release-ultra.sh asks it on the build machine, as
# invbuild, before it builds or puts anything in place, and goes no further on any last line but "gate passed: <sha>".
# A whole gate (fork/sync-ultra.sh --gate, then fork/ultra/tests.sh --release):
#   <folder>/.fork-tree     names the commit: the folder was made new for it, from a clean tree
#   gate-out/<sha>/expected lists the suites that were to run, written before any ran
#   gate-out/<sha>/complete lists the suites that ran, once all had: the same suites as expected. A suite that died before
#                           writing its exit (a shard killed, say) is missing from it; a list cut short misses some that ran
#   every listed suite      has an .exit of 0, but where its failures are all upstream's own (verdict below)
#   the list holds          what a release needs: ready, each workspace's tests, web, the server's shards, types, fork
#   gate-out/<sha>/verdict.exit is 0: no test failed that fork/ultra/known-failing.txt doesn't list as failing on upstream's
#                           own commit, on this machine
# A build that only compiled has none of this.
set -uo pipefail
DIR=${1:?gate folder} SHA=${2:?commit}
no() { echo "no gate: $*"; exit 1; }
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || no "not a full commit: $SHA"
[ -d "$DIR" ] || no "no folder $DIR"
[ "$(cat "$DIR/.fork-tree" 2>/dev/null)" = "$SHA" ] || no "$DIR wasn't made new for $SHA from a clean tree (fork/sync-ultra.sh --gate)"
OUT=$DIR/gate-out/$SHA
[ -f "$OUT/complete" ] || no "$OUT has no list of what ran: never run, or still running"
suites=()
while IFS= read -r one; do [ -n "$one" ] && suites+=("$one"); done < "$OUT/complete"
has() { local one; for one in "${suites[@]}"; do [[ $one == $1 ]] && return 0; done; return 1; }
[ -f "$OUT/expected" ] || no "$OUT has no list of what was to run (fork/ultra/tests.sh --release writes it first)"
planned=()
while IFS= read -r one; do [ -z "$one" ] || { planned+=("$one"); has "$one" || no "$one was to run and never finished"; }; done < "$OUT/expected"
for one in "${suites[@]}"; do [[ " ${planned[*]} " == *" $one "* ]] || no "$one ran but wasn't on the list of what was to run"; done
for need in ready web server1 types fork verdict "pkg-*"; do has "$need" || no "$need never ran"; done
[ "$(grep -c '^pkg-' "$OUT/complete")" -ge 20 ] || no "only $(grep -c '^pkg-' "$OUT/complete") workspaces' tests ran"
[ "$(cat "$OUT/verdict.exit" 2>/dev/null)" = 0 ] || no "a test failed that upstream's own commit passes here (see $OUT/verdict.txt)"
for suite in "${suites[@]}"; do
  code=$(cat "$OUT/$suite.exit" 2>/dev/null) || no "$suite has no exit"
  [ "$code" = 0 ] && continue
  # A suite that failed passes the gate only where every failure in it is upstream's own, listed.
  grep -q "^$suite	" "$OUT/known.txt" 2>/dev/null || no "$suite exited $code"
done
echo "gate passed: $SHA (${#suites[@]} suites)"
