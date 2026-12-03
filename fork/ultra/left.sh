#!/usr/bin/env bash
# left.sh [hours] [user]: what that user (invbuild) has left running for longer than that (6), and where, which says whose it is.
# As that user or root; nothing is ended. What it was started with isn't said: it may name a key.
set -euo pipefail
hours=${1:-6} user=${2:-invbuild}
ps -u "$user" -o pid=,etimes=,comm= | while read -r pid age name; do
  [ "$age" -gt $((hours * 3600)) ] || continue
  # A process may end while it is looked at.
  at=$(readlink "/proc/$pid/cwd" 2>/dev/null) || continue
  printf 'left running by %s: %s %s, %d h, in %s\n' "$user" "$pid" "$name" $((age / 3600)) "$at"
done
