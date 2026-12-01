#!/bin/sh
set -eu

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\r\n'
}

AUTH_MODE="$(json_escape "${RIPARIAN_AUTH_MODE:-clerk}")"
AUTH_BASE_URL="$(json_escape "${RIPARIAN_AUTH_BASE_URL:-}")"
RELAY_URL="$(json_escape "${RIPARIAN_RELAY_URL:-}")"

cat > /srv/www/config.js <<EOF
window.__RIPARIAN_CONFIG__ = {
  "authMode": "${AUTH_MODE}",
  "authBaseUrl": "${AUTH_BASE_URL}",
  "relayUrl": "${RELAY_URL}"
};
EOF

exec "$@"
