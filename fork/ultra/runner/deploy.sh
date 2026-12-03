#!/usr/bin/env bash
# invz-deploy <zone> <commit>: puts a commit of amiriteorg/invincible's main that passed its whole gate on this machine into a
# zone, for the CI runner's deploy job (.github/workflows/ultra.yml; `sudo -n`, the runner's one command, /etc/sudoers.d/invci).
# Root's own copy in /usr/local/sbin, of fork/ultra/runner/deploy.sh as setup.sh installed it. Nothing of the commit runs as
# root, and of the runner's files root reads none: the gate's record is read as the runner's user, by root's copy of gate.sh.
#   1. the commit is on main (main's history from GitHub, its commits alone);
#   2. its gate passed (/home/invci/gates/inv2-<sha12>, fork/ultra/gate.sh);
#   3. the release builder builds it from the commit fetched anew (fork/ultra/build.sh, as invrelease);
#   4. root's copies of the zone's unit and release script put it in place (fork/ultra/release.sh: it goes back to the
#      release before if the new one doesn't answer).
set -euo pipefail
umask 022
[ "$(id -u)" = 0 ] || { echo "as root" >&2; exit 1; }
ZONE=${1:?zone} SHA=${2:?commit}
LIB=/usr/local/lib/invz REPO=https://github.com/amiriteorg/invincible.git
PORT=$(awk -v z="$ZONE" '$1 == z && $2 ~ /^[0-9]+$/ {print $2; exit}' /etc/invz-deploy.zones)
[ -n "$PORT" ] || { echo "$ZONE isn't a zone this machine deploys to (/etc/invz-deploy.zones)" >&2; exit 1; }
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "not a commit id: $SHA" >&2; exit 1; }
SHORT=${SHA:0:12}
GATE=/home/invci/gates/inv2-$SHORT NAME=rel-$SHORT
as() {
  local user=$1; shift
  (cd / && runuser -u "$user" -- env -i HOME="/home/$user" USER="$user" LOGNAME="$user" SHELL=/bin/bash LANG=C.UTF-8 PATH=/usr/bin:/bin "$@")
}

as invrelease bash -c 'set -e; t=$(mktemp -d); trap "rm -rf \"$t\"" EXIT
  git clone -q --bare --filter=tree:0 --single-branch --branch main --no-tags "$1" "$t"
  GIT_NO_LAZY_FETCH=1 git -C "$t" merge-base --is-ancestor "$2" main' _ "$REPO" "$SHA" ||
  { echo "no release of $SHA: it isn't on main" >&2; exit 1; }
echo "$SHORT is on main"

VERDICT=$(as invci bash "$LIB/gate.sh" "$GATE" "$SHA" || true)
printf '%s\n' "$VERDICT"
printf '%s\n' "$VERDICT" | tail -1 | grep -Eqx "gate passed: $SHA \([0-9]+ suites\)" ||
  { echo "no release of $SHA: it has no whole gate here" >&2; exit 1; }

as invrelease bash -c 'set -e; d=/home/invrelease/src/$1; rm -rf "$d"; mkdir -p "$d"; t=$(mktemp -d); trap "rm -rf \"$t\"" EXIT
  git -C "$t" init -q && git -C "$t" fetch -q --no-tags --depth 1 "$2" "$3"
  [ "$(git -C "$t" rev-parse FETCH_HEAD)" = "$3" ]
  git -C "$t" archive FETCH_HEAD -- . ":!.repos" | tar -x -C "$d"' _ "$NAME" "$REPO" "$SHA"
as invrelease bash "/home/invrelease/src/$NAME/fork/ultra/build.sh" "/home/invrelease/src/$NAME" < /dev/null 2>&1 | tail -15

export INVAPP_ZONE=$ZONE INVAPP_PORT=$PORT
# shellcheck source=fork/ultra/zone.sh
. "$LIB/zone.sh"
sed -e "s#@ZONE@#$INVAPP_ZONE#g" -e "s#@PORT@#$INVAPP_PORT#g" "$LIB/invz.service" > "/etc/systemd/system/.$ZONE_UNIT.new"
mv "/etc/systemd/system/.$ZONE_UNIT.new" "/etc/systemd/system/$ZONE_UNIT"
cat "$LIB/zone.sh" "$LIB/release.sh" | bash -s -- "$NAME" "$SHA"
