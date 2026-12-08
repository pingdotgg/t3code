#!/bin/sh
set -eu

# Seed image-bundled themes into this sandbox's upstream environment themes directory before t3 starts.
themes_dir="${T3CODE_HOME:-$HOME/.t3}/userdata/themes"
mkdir -p "$themes_dir"
for theme in /usr/local/share/t3/themes/*.json; do
  [ -f "$theme" ] || continue
  cp -f "$theme" "$themes_dir/$(basename "$theme")"
done

# Daytona does not restart a CMD that exits, so a crashed `t3` comes back here; a stop still
# reaches `t3` and ends the loop.
pid=""
trap 'if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; exit 0' TERM INT
set +e
while :; do
  t3 "$@" &
  pid=$!
  wait "$pid"
  code=$?
  echo "t3 exited with code $code; restarting" >&2
  sleep 2
done
