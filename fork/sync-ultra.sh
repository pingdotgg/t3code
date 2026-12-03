#!/usr/bin/env bash
# Copies this checkout's tracked and new files to a build folder on Ultra and builds there (fork/ultra/build.sh), all of it as
# `invbuild` (a release: as `invrelease`, by fork/release-ultra.sh). Root opens nothing in a folder that user owns (it could be
# a link to anywhere): the build's own user writes its log and reads it back. Nothing is published.
#
# usage: INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh <build-name> [--install | --tests]
#        INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh --gate
#   --install  install only (what a run of upstream's tests on its own tree needs)
#   --tests    build, then run fork/ultra/tests.sh: every suite and the typecheck, nothing recorded for a release
#   --gate     a clean tree only, into a folder of its own that is new (inv2-<sha12>): build, then
#              fork/ultra/tests.sh --release, which records gate-out/<sha>/ there; fork/release-ultra.sh wants that record.
#        INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh --baseline
#              upstream's own commit (the merge base with upstream/main) and nothing of the fork's but fork/, into
#              inv2-base-<sha12>: install, then the same tests (fork/ultra/tests.sh). What fails there is upstream's own on
#              that machine, and fork/ultra/known-failing.txt may list it; nothing else may be listed.
# The folder gets .fork-tree: the commit it holds where the tree was clean and the folder new, "changed" otherwise. A folder
# synced before can hold files the tree has since dropped (a test among them), so only a new one stands for a commit.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${INVAPP_BUILD_HOST:?user@host of the build machine}" BUILDER="${INVAPP_BUILD_USER:-invbuild}"
MODE=
if [ "${1:-}" = --baseline ]; then
  UPSTREAM=$(git merge-base HEAD upstream/main)
  NAME="inv2-base-${UPSTREAM:0:12}" MODE=--baseline
elif [ "${1:-}" = --gate ]; then
  [ -z "$(git status --porcelain)" ] || { echo "a gate is of a commit: the tree isn't clean" >&2; exit 1; }
  NAME="inv2-$(git rev-parse --short=12 HEAD)" MODE=--gate
else
  NAME="${1:?build name}" MODE="${2:-}"
fi
case "$NAME" in "" | *[!a-z0-9-]*) echo "bad name" >&2; exit 1;; esac
case "$MODE" in "" | --install | --tests | --gate | --baseline) ;; *) echo "bad option: $MODE" >&2; exit 1;; esac
case "$BUILDER" in invbuild|invrelease) ;; *) echo "bad user" >&2; exit 1;; esac
[ "$BUILDER" = invbuild ] || [ -z "$MODE" ] || { echo "$BUILDER builds, and runs nothing else" >&2; exit 1; }
case "${INVAPP_NODE:-}" in "" | /opt/invincible-app/node-v[0-9]*) ;; *) echo "INVAPP_NODE is a Node beside the one in use: /opt/invincible-app/node-v<version>" >&2; exit 1;; esac
case "${INVAPP_NODE:-}" in *[!a-z0-9./-]* | *..*) echo "bad INVAPP_NODE" >&2; exit 1;; esac
DEST="/home/$BUILDER/src/$NAME"
AS="cd / && runuser -u $BUILDER -- env -i HOME=/home/$BUILDER USER=$BUILDER LOGNAME=$BUILDER SHELL=/bin/bash LANG=C.UTF-8 PATH=/usr/bin:/bin${INVAPP_NODE:+ INVAPP_NODE=$INVAPP_NODE}"
ssh() { command ssh -o BatchMode=yes -o ServerAliveInterval=30 "$@"; }

TREE=changed
[ -n "$(git status --porcelain)" ] || TREE=$(git rev-parse HEAD)
if ssh "$HOST" "$AS test -e $DEST"; then
  [ "$MODE" != --gate ] || { echo "$DEST is there already: a gate is run in a new folder" >&2; exit 1; }
  TREE=changed
fi
ssh "$HOST" "$AS mkdir -p $DEST"
if [ "$MODE" = --baseline ]; then
  TREE=changed
  git archive --format=tar "$UPSTREAM" -- . ':!.repos' | ssh "$HOST" "$AS tar -xf - -C $DEST --warning=no-unknown-keyword"
  git ls-files -z --cached --others --exclude-standard -- fork | COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -cf - |
    ssh "$HOST" "$AS tar -xf - -C $DEST --warning=no-unknown-keyword"
else
  git ls-files -z --cached --others --exclude-standard -- . ':!.repos' | perl -0ne 'chomp; print "$_\0" if -e $_ || -l $_' |
    COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -cf - |
    ssh "$HOST" "$AS tar -xf - -C $DEST --warning=no-unknown-keyword"
fi
ssh "$HOST" "$AS bash -c 'printf \"%s\\n\" $TREE > $DEST/.fork-tree'"

LOG="$DEST/.fork-build.log"
build() { ssh "$HOST" "$AS bash -c 'bash $DEST/fork/ultra/build.sh $DEST $1 < /dev/null > $LOG 2>&1; code=\$?; tail -${TAIL:-25} $LOG; exit \$code'"; }
tests() { ssh "$HOST" "$AS bash -c 'bash $DEST/fork/ultra/tests.sh $DEST $1 < /dev/null > $DEST/.fork-tests.log 2>&1; code=\$?; tail -40 $DEST/.fork-tests.log; exit \$code'"; }
# The tests run on the tree as it is committed: the build rewrites the icons and the web's public files in its copy after.
case "$MODE" in
  "") build "" ;;
  --install) build --install ;;
  --baseline) build --install && tests "" ;;
  --tests) build --install; code=0; tests "" || code=$?; build ""; exit $code ;;
  --gate) build --install && tests --release && build "" ;;
esac
