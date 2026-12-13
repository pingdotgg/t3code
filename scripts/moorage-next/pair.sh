#!/usr/bin/env bash
# Prints a one-time link that signs a new browser in to the installed Moorage Next over the
# tailnet (MOORAGE.md, Signing in from a browser).
set -euo pipefail

root="${MOORAGE_NEXT_ROOT:-$HOME/.local/share/moorage-next}"
serve_port="${MOORAGE_NEXT_TAILNET_PORT:-9450}"

T3CODE_HOME="$root/home" exec "$root/current/t3" pair --tailscale \
  --tailscale-serve-port "$serve_port" "$@"
