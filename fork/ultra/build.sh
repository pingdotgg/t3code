#!/usr/bin/env bash
# build.sh <checkout> [--install]: install; draw the icons (fork/icons.mjs, into this copy only); build the server with its
# web client and the desktop app's bundle; then look for a T3 host, id or name left in them (fork/check-dist.mjs). Run as
# invbuild, as invrelease for a release (fork/sync-ultra.sh does), or as invci, Ultra's CI runner, for a gate. --install
# stops after the install.
set -euo pipefail
case "$(id -un)" in invbuild|invrelease|invci) ;; *) echo "as invbuild, invrelease or invci, not $(id -un)" >&2; exit 1;; esac
# INVAPP_NODE=/opt/invincible-app/node-v<version>: built with a Node in place beside the one the server runs.
case "${INVAPP_NODE:-}" in "" | /opt/invincible-app/node-v[0-9]*) ;; *) echo "INVAPP_NODE is a Node beside the one in use: /opt/invincible-app/node-v<version>" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in *[!a-z0-9./-]* | *..*) echo "bad INVAPP_NODE" >&2; exit 1;; esac
# No update feed: upstream's web build takes GITHUB_REPOSITORY, which every Actions job sets, as where updates come from.
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
export PATH="$HOME/.local/bin:${INVAPP_NODE:-/opt/invincible-app/node}/bin:/usr/local/bin:/usr/bin:/bin" CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off
cd "$1"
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
node fork/check-dist.mjs apps/server/dist apps/desktop/dist-electron
