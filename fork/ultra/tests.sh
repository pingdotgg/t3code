#!/usr/bin/env bash
# tests.sh <checkout> [--release]: upstream's whole test suite and its typecheck, as its CI runs them (.github/workflows/ci.yml),
# and the fork's own tests, on a checkout fork/ultra/build.sh installed. As invbuild, or as invci (Ultra's CI runner, whose
# gate job runs it: .github/workflows/ultra.yml). Each suite writes <out>/<suite>.log, .json
# (Vitest's report) and .exit:
#   pkg-<name>  each workspace with a test script but the server, the web and the root (CI's "Test" job), four at a time
#   web         the web's unit and browser projects (CI's "Test Web")
#   server<n>   the server in shards (CI's "Test Server"): its files run one at a time, so the shards run side by side
#   types       every workspace's typecheck (CI's "Typecheck")
#   fork        node --test on the fork's own tests
# <out> is <checkout>/test-out. With --release it is <checkout>/gate-out/<sha>, the commit .fork-tree names (fork/sync-ultra.sh
# --gate made the folder new for it), and `complete` there lists every suite once all have run: fork/ultra/gate.sh reads it.
# TESTS_SHARDS (12) and TESTS_NICE (10) for a busy machine.
set -uo pipefail
case "$(id -un)" in invbuild|invci) ;; *) echo "as invbuild or invci, not $(id -un)" >&2; exit 1;; esac
# The Node a zone's server runs (/opt/invz-<zone>/node, fork/ultra/setup.sh): INVAPP_ZONE's, or that of the first zone this
# machine deploys to (/etc/invz-deploy.zones). INVAPP_NODE=/opt/invz-<zone>/node-v<version>: a Node in place beside it.
ZONE=${INVAPP_ZONE:-$(awk 'NF && $1 !~ /^#/ {print $1; exit}' /etc/invz-deploy.zones 2> /dev/null)}
case "$ZONE" in "" | *[!a-z0-9]*) echo "no zone's Node to use: set INVAPP_ZONE, or list the zone in /etc/invz-deploy.zones" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in "" | "/opt/invz-$ZONE/node-v"[0-9]*) ;; *) echo "INVAPP_NODE is a Node beside the zone's: /opt/invz-$ZONE/node-v<version>" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in *[!a-z0-9./-]* | *..*) echo "bad INVAPP_NODE" >&2; exit 1;; esac
# Pinned once, to the folder the link names now: the zone's node switched while this runs (setup.sh) changes nothing of
# what the tests run on, nor of the Node the gate records.
NODE_HOME=$(readlink -f "${INVAPP_NODE:-/opt/invz-$ZONE/node}") && [ -x "$NODE_HOME/bin/node" ] ||
  { echo "no Node at ${INVAPP_NODE:-/opt/invz-$ZONE/node}" >&2; exit 1; }
# As upstream's CI runs them: CI is set, DO_NOT_TRACK isn't (its telemetry tests read the process's own). The zone's Node
# comes first: a node of the user's own (~/.local/bin, beside pnpm) runs nothing.
export PATH="$NODE_HOME/bin:$HOME/.local/bin:/usr/bin:/bin" CI=1 VP_REMOTE_CACHE=off NO_COLOR=1
# The zone named only which Node to run on. The suites see none, as on CI and a workstation: a test that reads
# INVAPP_ZONE (fork/baseline's run.mjs, inv2t by default) would otherwise check the deploy's zone (ultra.yml's inv2a).
unset INVAPP_ZONE INVAPP_NODE
cd "$1" && [ -f fork/ultra/tests.sh ] || { echo "not a checkout: $1" >&2; exit 1; }
CHECKOUT=$(pwd)
if [ "${2:-}" = --release ]; then
  SHA=$(cat .fork-tree 2>/dev/null)
  [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "a release's tests are of a commit, in a folder made for it (fork/sync-ultra.sh --gate): .fork-tree says ${SHA:-nothing}" >&2; exit 1; }
  OUT=$CHECKOUT/gate-out/$SHA
  [ ! -e "$OUT" ] || { echo "$OUT is there already: a gate is run once" >&2; exit 1; }
else
  OUT=$CHECKOUT/test-out
  rm -rf "$OUT"
fi
mkdir -p "$OUT"
# What earlier gates' tests left running, their folders since deleted, ends first: it would load this gate's timed tests.
[ ! -d "$HOME/gates" ] || bash fork/ultra/end-left.sh --gone "$HOME/gates" || echo "what earlier gates left couldn't be ended"
NICE=${TESTS_NICE:-10} SHARDS=${TESTS_SHARDS:-12} WEB_WORKERS=${TESTS_WEB_WORKERS:-4}
echo "node $(node -v), pnpm $(pnpm --version), $(nproc) cores, out $OUT"
# The Node it ran on: a release of it runs only on that one (fork/ultra/runner/deploy.sh).
node -v > "$OUT/node-version"

# What the tests run with, as CI readies it: Electron's runtime, and the headless Chromium of the browser tests.
nice -n "$NICE" pnpm exec vp run --filter @t3tools/desktop ensure:electron > "$OUT/ready.log" 2>&1 &&
  node apps/web/node_modules/playwright/cli.js install --only-shell chromium >> "$OUT/ready.log" 2>&1 &&
  node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium >> "$OUT/ready.log" 2>&1
echo $? > "$OUT/ready.exit"; echo "ready exit $(cat "$OUT/ready.exit")"

# The suites whose loopback ports the build user's egress rule refuses (/etc/invapp-egress.nft allows it 32768-60999 alone:
# the web's browser tests take 20000-23999, the SSH launcher's and the server's tests fixed ones) run in a network of their
# own (bwrap, no privilege), where loopback is theirs and nothing reaches out. The others run on the machine's, as upstream's
# CI runs all: in that namespace root's files are nobody's, and OpenCode's driver tests don't pass there on upstream's own
# commit either. The same for a run of upstream's own commit (fork/sync-ultra.sh --baseline) and of the fork's.
NET="bwrap --unshare-net --unshare-user --unshare-pid --die-with-parent --bind / / --dev /dev --proc /proc --"
$NET true || { echo "bwrap can't make a network of its own here" >&2; exit 1; }
NET_SUITES="web pkg-packages-ssh server[0-9]*"
# In that namespace root's files are nobody's, so /tmp is no folder a test can trust (Codex's token broker refuses it): the
# run's temporary files are in one of the build user's own, short enough for a socket's path.
TMPDIR=$(mktemp -d /tmp/inv2t-XXXXXX) && export TMPDIR
# However this ends, and whichever run it is (a gate's, --tests', --baseline's: each a checkout of its own), nothing its
# tests started outlives it. The runner's steps run from its own work folder, never this one, and this script's chain is
# never ended (end-left.sh).
teardown() {
  bash fork/ultra/end-left.sh --in "$CHECKOUT" || echo "what this run left couldn't be ended"
  rm -rf "$TMPDIR"
}
trap teardown EXIT
# Each suite in a process group of its own, its leader's PID written for end_suite: whatever of the suite outlives it is
# ended by that group and said by the suite's name (timeout ends only its own child).
LEAD='echo $$ > "$0"; exec "$@"'
end_suite() { # <suite>
  local suite=$1 group pid name
  group=$(cat "$OUT/$suite.group" 2> /dev/null) && rm -f "$OUT/$suite.group" || return 0
  [[ $group =~ ^[0-9]+$ ]] || return 0
  # Only what is both in that group and in that session (setsid made the leader both), signalled by PID: a group file a
  # suite rewrote, or a PID used again, names no process of another session's.
  ours() { ps -eo pid=,pgid=,sid=,comm= | awk -v g="$group" '$2 == g && $3 == g {print $1, $4}'; }
  while read -r pid name; do echo "left by $suite: $pid $name"; kill -TERM "$pid" 2> /dev/null || true; done < <(ours)
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -n "$(ours)" ] || return 0
    sleep 0.5
  done
  while read -r pid name; do echo "left by $suite, at KILL: $pid $name"; kill -KILL "$pid" 2> /dev/null || true; done < <(ours)
}
run() { # <suite> <folder> <command...>: Vitest's report beside its log.
  local suite=$1 dir=$2 code net= one; shift 2
  local -; set -f
  for one in $NET_SUITES; do [[ $suite == $one ]] && net=$NET; done
  (cd "$dir" && timeout 2400 nice -n "$NICE" setsid --wait bash -c "$LEAD" "$OUT/$suite.group" $net "$@" --reporter=default --reporter=json --outputFile.json="$OUT/$suite.json") > "$OUT/$suite.log" 2>&1
  code=$?; echo "$code" > "$OUT/$suite.exit"; end_suite "$suite"; echo "$suite exit $code"
}

# Every workspace with tests but those run on their own below, by its own test script (CI: vp run --parallel ... test).
mapfile -t workspaces < <(node -e '
  const fs = require("node:fs"), path = require("node:path");
  const lines = fs.readFileSync("pnpm-workspace.yaml", "utf8").split("\n");
  const globs = [];
  for (const line of lines.slice(lines.indexOf("packages:") + 1)) {
    const glob = /^  - (.+)$/.exec(line)?.[1];
    if (glob === undefined) break;
    globs.push(glob);
  }
  const dirs = globs.flatMap((g) => g.endsWith("/*") ? fs.readdirSync(g.slice(0, -2)).map((d) => path.join(g.slice(0, -2), d)) : [g]);
  for (const dir of dirs.sort()) {
    const file = path.join(dir, "package.json");
    if (!fs.existsSync(file)) continue;
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (pkg.scripts?.test && !["t3", "@t3tools/web", "@t3tools/monorepo"].includes(pkg.name)) console.log(dir);
  }')
[ ${#workspaces[@]} -gt 20 ] || { echo "only ${#workspaces[@]} workspaces with tests listed" >&2; exit 1; }
export -f run end_suite; export OUT NICE NET NET_SUITES TMPDIR LEAD
# What is to run, before anything does: fork/ultra/gate.sh wants `complete` to list the same suites, so a suite that died before
# writing its exit (a shard killed, say) fails the gate instead of going unlisted. Whole or not at all: a write that fails
# partway stops here, and only a list written to the end is put in place. (Not inside an `if`: there `set -e` is off.)
(
  set -e
  echo ready
  for dir in "${workspaces[@]}"; do echo "pkg-$(echo "$dir" | tr / -)"; done
  echo web; seq -f 'server%g' 1 "$SHARDS"; echo types; echo fork; echo verdict
) > "$OUT/expected.new"
wrote=$?
[ "$wrote" = 0 ] && mv "$OUT/expected.new" "$OUT/expected" || { echo "couldn't write $OUT/expected" >&2; exit 1; }
# The web's browser tests first, alone, as before: beside the workspaces' tests one timed out (VoiceSettingsPanel's benchmark
# tier, 23 s against a 15 s limit, where alone it takes 4), and beside the server's shards it took 11.5 s (4 Dec). And on a
# quiet machine: no other runner's job and a low load, waited for (20 minutes at most, said in quiet.log), never retried.
# Four test files at a time, as upstream's CI runs them (its Test Web shards, on 4-vCPU runners): Vitest's default for 32
# threads made a click take 4 s, and a confirm that disarms after 3 s failed 3 of 17 gates (5-6 Dec).
bash fork/ultra/quiet.sh 1200 | tee "$OUT/quiet.log"
# run's --reporter flags replace the config's list, so the web stall reporter is named again here; upstream's own tree
# (fork/sync-ultra.sh --baseline) has none.
stall=; [ -f apps/web/test/stalledTestReporter.ts ] && stall=--reporter=./test/stalledTestReporter.ts
run web apps/web pnpm run --silent test --maxWorkers="$WEB_WORKERS" $stall
# Then the workspaces' tests and the server's shards side by side: one after the other they took 7.5 minutes on Ultra's 32
# threads, the server's 4 shards 6 of them, while most of the machine sat idle (gate of 88f7494d4b, 3 Dec).
printf '%s\n' "${workspaces[@]}" | xargs -P 4 -I{} bash -c 'run "pkg-$(echo {} | tr / -)" {} pnpm run --silent test' | sort &
for n in $(seq 1 "$SHARDS"); do run "server$n" apps/server pnpm exec vp test run --shard="$n/$SHARDS" & done
wait

(timeout 2400 nice -n "$NICE" setsid --wait bash -c "$LEAD" "$OUT/types.group" pnpm exec vp run -r --concurrency-limit 4 typecheck) > "$OUT/types.log" 2>&1
echo $? > "$OUT/types.exit"; end_suite types; echo "types exit $(cat "$OUT/types.exit")"

mapfile -t files < <(find fork -name '*.test.ts' -not -path '*/node_modules/*' | sort)
(timeout 900 nice -n "$NICE" setsid --wait bash -c "$LEAD" "$OUT/fork.group" node --test "${files[@]}") > "$OUT/fork.log" 2>&1
echo $? > "$OUT/fork.exit"; end_suite fork; echo "fork exit $(cat "$OUT/fork.exit") (${#files[@]} files)"

bash fork/ultra/left.sh || echo "what was left running couldn't be listed"
node fork/ultra/failures.mjs "$OUT" > "$OUT/failures.txt"; echo "$(wc -l < "$OUT/failures.txt") failing tests listed in failures.txt"
node fork/ultra/verdict.mjs "$OUT" fork/ultra/known-failing.txt; echo $? > "$OUT/verdict.exit"
if [ "${2:-}" = --release ]; then (cd "$OUT" && ls ./*.exit | sed 's#^\./##; s#\.exit$##' > complete); fi
failed=$(grep -Lx 0 "$OUT"/*.exit | xargs -r -n1 basename -s .exit | tr '\n' ' ')
[ -z "$failed" ] && echo "all passed" || echo "suites that failed: $failed"
# Upstream's own failures on this machine (fork/ultra/known-failing.txt) don't stop a release; anything else does.
[ "$(cat "$OUT/verdict.exit")" = 0 ] || { echo "a test failed that upstream's own commit passes here: $OUT/verdict.txt"; cat "$OUT/verdict.txt" 2> /dev/null || true; exit 1; }
