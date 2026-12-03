#!/usr/bin/env bash
# nft-load.sh [--validate] <file>: loads a zone's or a runner's nft rules (as root: setup.sh, their units) only once every
# user and cgroup its rules match by is one a rule may hold: a user that is no system account (uid 1000 and up, so never
# root, and never empty, unknown or negated), a cgroup path of at least two levels, as many as the rule's level says, never
# negated, and a ct mark compared whole, positive and not 0. A file that includes another is refused: the rules checked are
# the rules loaded. It reads the file as nft does: comments end at a line's end, not in quotes; ";" ends a rule. A rule that
# matches root walls root: on 3 Dec a test read a unit's uid before systemd had dropped it to the unit's own, got 0, and for
# seconds refused root's new loopback connections. --validate checks and loads nothing. Installed as /usr/local/sbin/invz-nft-load.
set -euo pipefail
validate=
if [ "${1:-}" = --validate ]; then validate=1; shift; fi
file=${1:?nft file}
refuse() { echo "nft-load: refused $file: $*" >&2; exit 1; }
[ -f "$file" ] || refuse "no such file"
# The file as nft reads it: comments cut only outside quotes, and a statement ending at ";" or a line's end, so two rules
# on one line are two (braces stay as words: a set's "{" is seen). Then, per statement: "include", "<skuid|skgid> <op> <value>", "cgroup <op> <level> <path>",
# "ctmark <op> <value>" (a match, not "ct mark set"), "ctmark complex" for a masked one.
matches=$(awk '
function isop(x) { return x == "==" || x == "!=" || x == "<" || x == ">" || x == "<=" || x == ">=" }
function isbin(x) { return x == "&" || x == "|" || x == "^" || x == "<<" || x == ">>" || x == "and" || x == "or" || x == "xor" || x == "lshift" || x == "rshift" }
function emit() { if (stmt ~ /[^ \t]/) analyze(stmt); stmt = "" }
# <kind> <op> <value>: the operator ("==" if none), the value, and "complex" when a binary operator follows the value (a
# masked or shifted comparison can fold to 0).
function match_at(kind, j, n, t,   op) {
  op = "=="; if (isop(t[j])) { op = t[j]; j++ }
  if (isbin(t[j]) || (j + 1 <= n && isbin(t[j + 1]))) op = "complex"
  return kind " " op " " (j <= n ? t[j] : "")
}
function analyze(s,   raw, t, m, n, i) {
  m = split(s, raw, /[ \t]+/); n = 0
  for (i = 1; i <= m; i++) if (raw[i] != "") t[++n] = raw[i]
  for (i = 1; i <= n; i++) {
    if (t[i] == "include") print "include"
    if (t[i] == "skuid" || t[i] == "skgid") print match_at(t[i], i + 1, n, t)
    if (t[i] == "cgroupv2") print "cgroup " (t[i + 1] == "level" ? t[i + 2] : "-") " " match_at("x", i + 3, n, t)
    if (t[i] == "ct" && t[i + 1] == "mark" && t[i + 2] != "set") print match_at("ctmark", i + 2, n, t)
  }
}
{ text = text $0 "\n" }
END {
  # Comments end at the end of a line, never inside quotes; a backslash at the end of a line continues it; operators, braces
  # and quoted strings are words of their own however they are spaced (skuid==0, skuid{0}, skuid"root"); a statement ends
  # at ";" or the end of a line.
  stmt = ""; inq = 0; incomment = 0
  for (k = 1; k <= length(text); k++) {
    ch = substr(text, k, 1); nx = substr(text, k + 1, 1)
    if (incomment) { if (ch == "\n") { incomment = 0; emit() } continue }
    if (ch == "\"") { if (!inq) stmt = stmt " "; stmt = stmt ch; inq = !inq; if (!inq) stmt = stmt " "; continue }
    if (inq) { stmt = stmt ch; continue }
    if (ch == "#") { incomment = 1; continue }
    if (ch == "\\" && nx == "\n") { stmt = stmt " "; k++; continue }
    if (ch == ";" || ch == "\n") { emit(); continue }
    if (index("=!<>&|^{}", ch)) {
      if ((ch == "=" || ch == "!" || ch == "<" || ch == ">") && nx == "=") { stmt = stmt " " ch "= "; k++; continue }
      if ((ch == "<" || ch == ">") && nx == ch) { stmt = stmt " " ch ch " "; k++; continue }
      stmt = stmt " " ch " "; continue
    }
    stmt = stmt ch
  }
  emit()
}' "$file")
n=0
while read -r kind op a b c; do
  # A cgroup line is "cgroup <level> x <op> <path>": put it as the others are, "cgroup <op> <level> <path>".
  if [ "$kind" = cgroup ]; then level=$op; op=$b; b=$c; a=$level; fi
  [ -n "$kind" ] || continue
  n=$((n + 1))
  case $kind in
    include) refuse "it includes a file: every rule must be in the file checked" ;;
    skuid | skgid)
      # A negated, ranged or masked user holds others than the one named, root among them.
      [ "$op" != complex ] || refuse "$kind ${a:-} with an operator after it: compare the user alone"
      [ "$op" = "==" ] || refuse "$kind $op ${a:-}: a negated user or group match holds everyone else, root among them"
      # A uid, or a name in quotes: a bare word there is nft's next keyword, the user left out.
      case ${a:-} in "{"* | "@"*) refuse "$kind $a: name each user in a rule of its own" ;; esac
      [[ ${a:-} =~ ^[0-9]+$ || ${a:-} =~ ^\"[a-zA-Z0-9_.-]+\"$ ]] || refuse "$kind '${a:-}': give the user as a uid or a quoted name"
      [[ ! ${a:-} =~ ^0[0-9] ]] || refuse "$kind $a: a uid with a leading 0 is octal to nft"
      value=${a//\"/}
      if [[ $value =~ ^[0-9]+$ ]]; then id=$value
      elif [ "$kind" = skuid ]; then id=$(id -u -- "$value" 2> /dev/null) || refuse "skuid $value: no such user"
      else id=$(getent group "$value" | cut -d: -f3) && [ -n "$id" ] || refuse "skgid $value: no such group"; fi
      [ "$id" -ge 1000 ] || refuse "$kind $value is id $id: root or a system account"
      ;;
    cgroup)
      # A negated cgroup match holds every socket with no cgroup at its level (init.scope, the root) and root's own: match
      # the cgroup and accept, then reject the rest.
      [ "$op" = "==" ] || refuse "cgroupv2 $op ${b:-}: a negated cgroup match lets through every socket with no cgroup at its level"
      path=${b//\"/}
      [[ $a =~ ^[0-9]+$ ]] || refuse "cgroupv2 with no level"
      [ "$a" -ge 2 ] || refuse "cgroupv2 level $a: a whole slice or the root"
      case $path in "" | /* | */ | *//* | *..*) refuse "cgroupv2 path '$path'" ;; esac
      [ "$(awk -F/ '{print NF}' <<< "$path")" = "$a" ] || refuse "cgroupv2 path '$path' isn't $a levels deep"
      ;;
    ctmark)
      # A mark match selects the traffic a confined user's egress rule marked: positive, and never 0, which unmarked traffic,
      # root's among it, carries.
      [ "$op" != complex ] || refuse "a masked ct mark match: compare the whole mark"
      [ "$op" = "==" ] || refuse "ct mark $op ${a:-}: it holds every other connection, root's among them"
      [[ ${a:-} =~ ^(0x[0-9a-fA-F]+|0|[1-9][0-9]*)$ ]] || refuse "ct mark '${a:-}': a hexadecimal or decimal number (a leading 0 is octal to nft)"
      [ "$((a))" -ne 0 ] || refuse "ct mark 0: every unmarked connection carries it, root's among them"
      ;;
  esac
done <<< "$matches"
if [ -n "$validate" ]; then echo "nft-load: $file: $n user and cgroup matches, each one a rule may hold"; exit 0; fi
exec /usr/sbin/nft -f "$file"
