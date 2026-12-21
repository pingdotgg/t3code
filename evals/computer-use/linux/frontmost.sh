#!/bin/bash
# Prints the active window's app (its WM_CLASS class), then every app that becomes active.
# xprop reports some activations twice, so only a change is printed.
. "$HOME/session.env"
# Nothing closes this when the runner's ssh goes away, so stop with the session that started it.
(while kill -0 "$PPID" 2>/dev/null; do sleep 1; done; kill 0) &
last=
xprop -root -spy _NET_ACTIVE_WINDOW | while read -r line; do
  id=$(sed -nE 's/.*# (0x[0-9a-f]+).*/\1/p' <<<"$line")
  [ -z "$id" ] || [ "$id" = "0x0" ] && continue
  app=$(xprop -id "$id" WM_CLASS 2>/dev/null | sed -nE 's/.*", "(.*)"$/\1/p')
  [ -z "$app" ] || [ "$app" = "$last" ] && continue
  last=$app
  echo "$app"
done
