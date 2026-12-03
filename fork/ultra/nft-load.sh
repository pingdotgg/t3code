#!/usr/bin/env bash
# nft-load.sh [--validate] <file>: loads a zone's or a runner's nft rules (as root: setup.sh, their units) only once every
# user and cgroup its rules match by is one a rule may hold: a user that is no system account (uid 1000 and up, so never
# root, and never empty, unknown or negated), and a cgroup path of at least two levels, as many as the rule's level says,
# negated only in a rule a ct mark bounds. A file that includes another is refused: the rules checked are the rules loaded. A rule that
# matches root walls root: on 3 Dec a test read a unit's uid before systemd had dropped it to the unit's own, got 0, and for
# seconds refused root's new loopback connections. --validate checks and loads nothing. Installed as /usr/local/sbin/invz-nft-load.
set -euo pipefail
validate=
if [ "${1:-}" = --validate ]; then validate=1; shift; fi
file=${1:?nft file}
refuse() { echo "nft-load: refused $file: $*" >&2; exit 1; }
[ -f "$file" ] || refuse "no such file"
# Every include, and every skuid, skgid and cgroupv2 match with its operator, comments left out:
#   "include <file>", "<skuid|skgid> <==|!=> <value>", "cgroup <==|!=> <level> <path> <1 if the rule also matches a ct mark>".
matches=$(awk '{
  sub(/#.*/, "")
  if ($1 == "include") print "include " $2
  marked = 0
  for (i = 1; i < NF; i++) if ($i == "ct" && $(i + 1) == "mark" && $(i + 2) != "set") marked = 1
  for (i = 1; i <= NF; i++) {
    if ($i == "skuid" || $i == "skgid") {
      j = i + 1; op = "=="; if ($j == "!=" || $j == "==") { op = $j; j++ }
      print $i " " op " " (j <= NF ? $j : "")
    }
    if ($i == "cgroupv2") {
      j = i + 3; op = "=="; if ($j == "!=" || $j == "==") { op = $j; j++ }
      print "cgroup " op " " ($(i + 1) == "level" ? $(i + 2) : "-") " " (j <= NF ? $j : "") " " marked
    }
  }
}' "$file")
n=0
while read -r kind op a b c; do
  [ -n "$kind" ] || continue
  n=$((n + 1))
  case $kind in
    include) refuse "it includes $op: every rule must be in the file checked" ;;
    skuid | skgid)
      # A negated user holds everyone else, root among them.
      [ "$op" = "==" ] || refuse "$kind != ${a:-}: a negated user or group match holds everyone else, root among them"
      # A uid, or a name in quotes: a bare word there is nft's next keyword, the user left out.
      case ${a:-} in "{"* | "@"*) refuse "$kind $a: name each user in a rule of its own" ;; esac
      [[ ${a:-} =~ ^[0-9]+$ || ${a:-} =~ ^\"[a-zA-Z0-9_.-]+\"$ ]] || refuse "$kind '${a:-}': give the user as a uid or a quoted name"
      value=${a//\"/}
      if [[ $value =~ ^[0-9]+$ ]]; then id=$value
      elif [ "$kind" = skuid ]; then id=$(id -u -- "$value" 2> /dev/null) || refuse "skuid $value: no such user"
      else id=$(getent group "$value" | cut -d: -f3) && [ -n "$id" ] || refuse "skgid $value: no such group"; fi
      [ "$id" -ge 1000 ] || refuse "$kind $value is id $id: root or a system account"
      ;;
    cgroup)
      path=${b//\"/}
      [[ $a =~ ^[0-9]+$ ]] || refuse "cgroupv2 with no level"
      [ "$a" -ge 2 ] || refuse "cgroupv2 level $a: a whole slice or the root"
      case $path in "" | /* | */ | *//* | *..*) refuse "cgroupv2 path '$path'" ;; esac
      [ "$(awk -F/ '{print NF}' <<< "$path")" = "$a" ] || refuse "cgroupv2 path '$path' isn't $a levels deep"
      # Everything outside a cgroup is root's too: such a rule must be bounded by a ct mark its own user's traffic set.
      [ "$op" = "==" ] || [ "$c" = 1 ] || refuse "cgroupv2 != $path in a rule with no ct mark match: it holds every other process, root's among them"
      ;;
  esac
done <<< "$matches"
if [ -n "$validate" ]; then echo "nft-load: $file: $n user and cgroup matches, each one a rule may hold"; exit 0; fi
exec /usr/sbin/nft -f "$file"
