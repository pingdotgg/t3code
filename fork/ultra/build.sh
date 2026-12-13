#!/usr/bin/env bash
# build.sh <checkout> [--install]: install; draw the icons (fork/icons.mjs, into this copy only); build the server with its
# web client and the desktop app's bundle; then look for a T3 host, id or name left in them (fork/check-dist.mjs). Run as
# invbuild, as invrelease for a release (fork/sync-ultra.sh does), or as invci, Ultra's CI runner, for a gate. --install
# stops after the install.
set -euo pipefail
case "$(id -un)" in invbuild|invrelease|invci) ;; *) echo "as invbuild, invrelease or invci, not $(id -un)" >&2; exit 1;; esac
# The Node a zone's server runs (/opt/invz-<zone>/node, fork/ultra/setup.sh): INVAPP_ZONE's, or that of the first zone this
# machine deploys to (/etc/invz-deploy.zones). INVAPP_NODE=/opt/invz-<zone>/node-v<version>: a Node in place beside it.
ZONE=${INVAPP_ZONE:-$(awk 'NF && $1 !~ /^#/ {print $1; exit}' /etc/invz-deploy.zones 2> /dev/null)}
case "$ZONE" in "" | *[!a-z0-9]*) echo "no zone's Node to use: set INVAPP_ZONE, or list the zone in /etc/invz-deploy.zones" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in "" | "/opt/invz-$ZONE/node-v"[0-9]*) ;; *) echo "INVAPP_NODE is a Node beside the zone's: /opt/invz-$ZONE/node-v<version>" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in *[!a-z0-9./-]* | *..*) echo "bad INVAPP_NODE" >&2; exit 1;; esac
# Pinned once, to the folder the link names now: the zone's node switched while this builds (setup.sh) changes nothing of
# the build, nor of its record.
NODE_HOME=$(readlink -f "${INVAPP_NODE:-/opt/invz-$ZONE/node}") && [ -x "$NODE_HOME/bin/node" ] ||
  { echo "no Node at ${INVAPP_NODE:-/opt/invz-$ZONE/node}" >&2; exit 1; }
# No update feed: upstream's web build takes GITHUB_REPOSITORY, which every Actions job sets, as where updates come from.
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
# The pinned node first: one of the user's own beside pnpm (~/.local/bin) never runs the build.
export PATH="$NODE_HOME/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off
# A zone's build, of the commit git archive wrote into the tree (apps/server/src/fork/buildStamp.ts): its servers say so in Your machines.
export INVAPP_BUILD_KIND=zone
cd "$1"
# The record below is a whole build's alone: an earlier build's goes before anything is installed or built.
rm -f .fork-node-version
PNPM=$(node -p 'require("./package.json").packageManager.split("@")[1].split("+")[0]')
[ "$(pnpm --version 2>/dev/null)" = "$PNPM" ] || npm install --global --prefix "$HOME/.local" --ignore-scripts "pnpm@$PNPM"
echo "node $(node -v), pnpm $(pnpm --version)"
nice -n 10 pnpm install --frozen-lockfile
[ "${2:-}" != --install ] || exit 0
# The icons are the fork's in what is built, and upstream's files stay upstream's in the repository.
node fork/icons.mjs
# The desktop app's bundle builds the server and its web client first (t3#build). Its native helpers are the Mac build's
# (fork/mini-build.sh): CI's bundle job leaves them out too.
ELECTRON_SKIP_BINARY_DOWNLOAD=1 nice -n 10 pnpm exec vp run --filter @t3tools/desktop build:bundle
# Its start check asks the built server over loopback, whose ports the build user's egress rule refuses
# (/etc/invapp-egress.nft): --own-loopback runs it in a bwrap network of its own, as tests.sh runs the suites that need
# loopback, and fails where bwrap can't make one.
node fork/check-dist.mjs --own-loopback apps/server/dist apps/desktop/dist-electron
# The Node this was built on, the one pinned above, for deploy.sh to hold to the gate's and release.sh to the unit's;
# written last, so a build cut short has none.
"$NODE_HOME/bin/node" -v > .fork-node-version
