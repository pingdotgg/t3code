#!/usr/bin/env bash
# Post-install script for a T3OS VM/machine: sets up CabriCode alongside t3,
# points it at your self-hosted CabriCode Cloud, and initializes native harness sync.
set -euo pipefail

: "${T3CODE_RELAY_URL:?Set T3CODE_RELAY_URL=https://cloud.example.com before running.}"

CABRICODE_REPO="${CABRICODE_REPO:-https://github.com/ElCabrii/CabriCode.git}"
CABRICODE_DIR="${CABRICODE_DIR:-${HOME}/CabriCode}"

mkdir -p "${HOME}/.cabricode"
SERVICE_ENV="${HOME}/.cabricode/service.env"
touch "${SERVICE_ENV}"
chmod 600 "${SERVICE_ENV}"

upsert_env() {
  local key="$1"
  local val="$2"
  if grep -q "^${key}=" "${SERVICE_ENV}"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "${SERVICE_ENV}"
  else
    printf '%s=%s\n' "${key}" "${val}" >>"${SERVICE_ENV}"
  fi
}

upsert_env "T3CODE_RELAY_URL" "${T3CODE_RELAY_URL}"
if [[ "${CABRICODE_ACCEPT_ISSUE_DISPATCH:-false}" == "true" ]]; then
  upsert_env "CABRICODE_ACCEPT_ISSUE_DISPATCH" "true"
fi

if ! command -v cabricode >/dev/null 2>&1; then
  if [[ ! -d "${CABRICODE_DIR}/.git" ]]; then
    git clone --depth 1 "${CABRICODE_REPO}" "${CABRICODE_DIR}"
  fi
  if ! command -v vp >/dev/null 2>&1; then
    curl -fsSL https://vite.plus | bash
    export PATH="${HOME}/.vite-plus/bin:${PATH}"
  fi
  (cd "${CABRICODE_DIR}" && vp i)
  mkdir -p "${HOME}/.local/bin"
  cat >"${HOME}/.local/bin/cabricode" <<EOF
#!/usr/bin/env bash
exec node "${CABRICODE_DIR}/apps/server/src/bin.ts" "\$@"
EOF
  chmod +x "${HOME}/.local/bin/cabricode"
  export PATH="${HOME}/.local/bin:${PATH}"
fi

export T3CODE_RELAY_URL
cabricode harness init
cabricode harness sync

echo ""
echo "CabriCode is ready on this T3OS node."
echo "Link it to your cloud (prints a device code to approve from your phone/laptop):"
echo "  T3CODE_RELAY_URL=${T3CODE_RELAY_URL} cabricode connect"
