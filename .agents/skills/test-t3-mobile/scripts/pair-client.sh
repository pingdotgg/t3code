#!/usr/bin/env bash

set -euo pipefail

usage() {
  echo "Usage: $0 <server-port> <base-dir> <mobile-origin> <agent-device-command> <target-args...>" >&2
  echo "       $0 <server-port> <base-dir> <mobile-origin> --simulator <udid>" >&2
  exit 2
}

[[ $# -ge 5 ]] || usage

server_port="$1"
base_dir="$2"
mobile_origin="$3"
launcher="$4"
shift 4
if [[ "$launcher" == --simulator ]]; then
  [[ $# == 1 && "$1" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]] || usage
fi

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if ! pairing_output="$({
  T3CODE_PORT="$server_port" node apps/server/src/bin.ts auth pairing create \
    --base-dir "$base_dir" \
    --base-url "$mobile_origin" \
    --ttl 15m \
    --label "agent-mobile"
} 2>&1)"; then
  echo "Could not mint a mobile pairing credential." >&2
  exit 1
fi

pairing_url="$(printf '%s\n' "$pairing_output" | sed -n 's/^Pair URL: //p' | tail -n 1)"
if [[ -z "$pairing_url" ]]; then
  echo "Could not parse the mobile pairing URL." >&2
  exit 1
fi

deep_link="$(PAIRING_URL="$pairing_url" node - <<'NODE'
const query = new URLSearchParams({
  pairingUrl: process.env.PAIRING_URL,
  autoConnect: "1",
});
process.stdout.write(`halo-dev://connections/new?${query}`);
NODE
)"

if [[ "$launcher" == --simulator ]]; then
  if ! xcrun simctl openurl "$1" "$deep_link" >/dev/null 2>&1; then
    echo "Could not open Halo Dev's pairing route on the selected iOS simulator." >&2
    exit 1
  fi
else
  if ! "$launcher" open com.columbuslabs.halo.dev "$deep_link" "$@" >/dev/null 2>&1; then
    echo "AgentDevice could not open Halo Dev's pairing route on the selected target." >&2
    exit 1
  fi
fi

echo "Opened the existing Add Environment route with a fresh pairing credential."
