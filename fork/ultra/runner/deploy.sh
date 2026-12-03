#!/usr/bin/env bash
# invz-deploy <zone> <commit>: puts a commit of amiriteorg/invincible's main that passed its whole gate on this machine into a
# zone, for the CI runner's deploy job (.github/workflows/ultra.yml; `sudo -n`, the runner's one command, /etc/sudoers.d/invci).
# Root's own copy in /usr/local/sbin, of fork/ultra/runner/deploy.sh as setup.sh installed it. Nothing of the commit runs as
# root, and of the runner's files root reads none: the gate's record is read as the runner's user, by root's copy of gate.sh.
#   1. the commit is on main (main's history from GitHub, its commits alone), and isn't older than the zone's live one: a
#      re-run of an older run never moves a zone back (fork/release-ultra.sh, by hand, can); all under the zone's release
#      lock, which release.sh takes too;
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
  # Without the zone's lock (fd 9): it's root's, and nothing another user runs holds it.
  (cd / && runuser -u "$user" -- env -i HOME="/home/$user" USER="$user" LOGNAME="$user" SHELL=/bin/bash LANG=C.UTF-8 PATH=/usr/bin:/bin "$@" 9>&-)
}

# One release into a zone at a time: this lock is release.sh's too (passed on as fd 9), so a release by hand waits for it,
# and what's live can't change between the check below and the release.
exec 9> "/run/invz-$ZONE.lock"
flock 9
CURRENT=$(readlink "/opt/invz-$ZONE/current" 2> /dev/null || true) LIVE=
if [ -n "$CURRENT" ]; then
  LIVE=$(printf '%s\n' "$CURRENT" | sed -n 's#^releases/\([0-9a-f]\{40\}\)$#\1#p')
  [ -n "$LIVE" ] || { echo "$ZONE's current release isn't one this can read ($CURRENT): a person looks first" >&2; exit 1; }
fi
# Live only if its server started after current last moved, runs and answers: a release cut short after current moved (the
# release before still running) is put in place again. When unsure, it is: that restarts the same release.
# In microseconds: release.sh restarts the server within a second of moving current.
started=$(date -d "$(systemctl show -p ExecMainStartTimestamp --value --timestamp=us+utc "invz-$ZONE.service")" +%s.%6N 2> /dev/null || echo 0)
moved=$(stat -c %.6Y "/opt/invz-$ZONE/current" 2> /dev/null || echo 0)
if [ "$LIVE" = "$SHA" ] && awk -v a="$started" -v b="$moved" 'BEGIN { exit !(a > b) }' &&
  systemctl is-active --quiet "invz-$ZONE.service" &&
  curl -fs -m 5 -o /dev/null "http://127.0.0.1:$PORT/.well-known/t3/environment"; then
  echo "$SHORT is live in $ZONE already, and answers"
  exit 0
fi
[ "$LIVE" != "$SHA" ] || LIVE=
code=0
as invrelease bash -c 'set -e; t=$(mktemp -d); trap "rm -rf \"$t\"" EXIT
  git clone -q --bare --filter=tree:0 --single-branch --branch main --no-tags "$1" "$t"
  GIT_NO_LAZY_FETCH=1 git -C "$t" merge-base --is-ancestor "$2" main || exit 2
  [ -n "$3" ] || exit 0
  # 0: older than what is live; 1: not; anything else (the live commit isn'"'"'t on main): a person decides.
  older=0; GIT_NO_LAZY_FETCH=1 git -C "$t" merge-base --is-ancestor "$2" "$3" 2> /dev/null || older=$?
  case $older in 0) exit 3 ;; 1) exit 0 ;; *) exit 4 ;; esac' \
  _ "$REPO" "$SHA" "$LIVE" || code=$?
case $code in
  0) echo "$SHORT is on main, after what's live in $ZONE (${LIVE:0:12})" ;;
  2) echo "no release of $SHA: it isn't on main" >&2; exit 1 ;;
  3) echo "no release of $SHA: it is older than what's live in $ZONE (${LIVE:0:12})" >&2; exit 1 ;;
  4) echo "no release of $SHA: what's live in $ZONE (${LIVE:0:12}) isn't on main, so a person decides" >&2; exit 1 ;;
  *) echo "no release of $SHA: main couldn't be read" >&2; exit 1 ;;
esac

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
# The unit below loads the zone's loopback rule through the guard: a zone set up before either has neither, and its server
# wouldn't start. Refused before the unit is written.
[ -x /usr/local/sbin/invz-nft-load ] && [ -f "$ZONE_ETC/loopback.nft" ] ||
  { echo "no release into zone $ZONE: it was set up before its loopback rule; run fork/ultra/setup.sh for it first" >&2; exit 1; }
sed -e "s#@ZONE@#$INVAPP_ZONE#g" -e "s#@PORT@#$INVAPP_PORT#g" "$LIB/invz.service" > "/etc/systemd/system/.$ZONE_UNIT.new"
mv "/etc/systemd/system/.$ZONE_UNIT.new" "/etc/systemd/system/$ZONE_UNIT"
cat "$LIB/zone.sh" "$LIB/release.sh" | bash -s -- "$NAME" "$SHA"
