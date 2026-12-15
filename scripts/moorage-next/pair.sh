#!/usr/bin/env bash
# Prints a one-time link that signs a new browser in to the installed Moorage Next over the
# tailnet (MOORAGE.md, Signing in from a browser).
set -euo pipefail

root="${MOORAGE_NEXT_ROOT:-$HOME/.local/share/moorage-next}"
serve_port="${MOORAGE_NEXT_TAILNET_PORT:-9450}"
home="$root/home"
# Updates change the version, so ask the service launcher which one runs.
version="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["activeVersion"])' \
  "$home/runtime/service-state.json")"

T3CODE_HOME="$home" DO_NOT_TRACK=1 exec "$home/runtime/versions/$version/t3" pair --tailscale \
  --tailscale-serve-port "$serve_port" "$@"
