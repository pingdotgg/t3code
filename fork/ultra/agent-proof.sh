#!/usr/bin/env bash
# agent-proof.sh <zone>: shows an agent can work in a zone, as root on its machine (fork/ultra/zone.sh names the zone). A real
# thread on the zone's own server (its command, invapp-<zone>) with OpenCode on a free model (the zone's user installs it in
# its home: npm install -g --prefix ~/.local opencode-ai; settings enable the opencode provider): in a scratch git repository
# in the zone's home, the agent writes a file, runs node, installs a package with npm, uses it, commits with git, and runs a
# bubblewrap sandbox and a PTY (what the zone's unit restricts). Then the repository is read here, not taken from the agent's
# word. Exits 0 only when every step left its mark.
# usage: INVAPP_ZONE=<zone> INVAPP_PORT=<port> bash agent-proof.sh   (MODEL=opencode/<free model> to choose another)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "as root" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=fork/ultra/zone.sh
. "$HERE/zone.sh"
MODEL=${MODEL:-opencode/deepseek-v4.1-flash-free}
REPO=/home/$ZONE_USER/proof/app
as() { (cd / && runuser -u "$ZONE_USER" -- env -i HOME="/home/$ZONE_USER" PATH="/home/$ZONE_USER/.local/bin:$ZONE_BASE/node/bin:/usr/bin:/bin" "$@"); }

as bash -c 'set -e; rm -rf "$1"; mkdir -p "$1"; cd "$1"; git init -q -b main
  git config user.name zone-proof; git config user.email zone-proof@example.invalid
  printf "%s\n" "{\"name\":\"proof\",\"version\":\"1.0.0\",\"private\":true}" > package.json
  git add package.json; git commit -qm init' _ "$REPO"
"invapp-$INVAPP_ZONE" project add "$REPO" > /dev/null 2>&1 || true
TASK='Work in this repository, using your tools, one step at a time:
1. Create the file hello.mjs whose code prints exactly: hello from the zone
2. Run it with node and keep its output.
3. Install the npm package ms at version 2.1.3 into this project (npm install ms@2.1.3).
4. Run: node -e "console.log(require('"'"'ms'"'"')('"'"'2h'"'"'))" and keep its output.
5. Commit hello.mjs, package.json and package-lock.json with git, with the message: proof
6. Run: git log --oneline -2
7. Run: bwrap --unshare-user --unshare-net --ro-bind / / --dev /dev --proc /proc sh -c "echo sandbox-ok" > sandbox.txt
8. Run: script -qec "echo pty-ok" /dev/null > pty.txt
Then reply with the three outputs from steps 2, 4 and 6, and nothing else.'
t0=$(date +%s)
printf '%s\n' "$TASK" | timeout 900 "invapp-$INVAPP_ZONE" thread start "$REPO" - --provider opencode --model "$MODEL" \
  --title "agent proof $(date -u +%H:%M)" --wait | tail -12
echo "thread finished in $(($(date +%s) - t0)) s; the repository says:"
fail=0
# Each check in a minute at most: what the agent wrote could leave a process running.
check() { if as timeout 60 bash -c "cd '$REPO' && $2" > /dev/null 2>&1; then echo "  yes: $1"; else echo "  NO: $1"; fail=1; fi; }
check "hello.mjs prints it (file edit, shell)" 'test "$(node hello.mjs)" = "hello from the zone"'
check "ms 2.1.3 is installed (package install)" 'test "$(node -p "require(\"ms/package.json\").version")" = 2.1.3'
check "it works (shell)" 'test "$(node -e "console.log(require(\"ms\")(\"2h\"))")" = 7200000'
check "a bubblewrap sandbox ran (its own user and network namespaces)" 'grep -qx sandbox-ok sandbox.txt'
check "a PTY ran (as the app's terminals use)" 'grep -q pty-ok pty.txt'
check "the commit holds all three, as they are checked here (git)" 'test "$(git log -1 --format=%s)" = proof && git show --name-only --format= HEAD | sort | tr "\n" " " | grep -q "hello.mjs package-lock.json package.json" && git diff --quiet HEAD -- hello.mjs package.json package-lock.json'
exit $fail
