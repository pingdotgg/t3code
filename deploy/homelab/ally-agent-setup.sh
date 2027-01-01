#!/usr/bin/env bash
# Idempotent setup for a dedicated Linux agent worker (e.g., ROG Ally Z1 Extreme):
# - Disables sleep / lid-close suspend (T3OS-style 24/7 operation)
# - Raises inotify watcher limits for dev servers & parallel agents
# - Configures zram swap to prevent OOM kills under heavy builds on 16 GB hosts
# - Writes ~/.cabricode/service.env pointing at your self-hosted CabriCode Cloud
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo T3CODE_RELAY_URL=https://cloud.example.com bash $0" >&2
  exit 1
fi

TARGET_USER="${SUDO_USER:-$(logname 2>/dev/null || echo "")}"
if [[ -z "${TARGET_USER}" || "${TARGET_USER}" == "root" ]]; then
  echo "Could not determine non-root target user. Run via sudo from your normal user." >&2
  exit 1
fi
TARGET_HOME="$(getent passwd "${TARGET_USER}" | cut -d: -f6)"

echo "[1/4] Raising inotify & file-descriptor limits..."
cat >/etc/sysctl.d/99-cabricode-agent.conf <<'EOF'
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 1024
fs.inotify.max_queued_events = 65536
EOF
sysctl --system >/dev/null

echo "[2/4] Disabling suspend, hibernate, and lid-close sleep..."
mkdir -p /etc/systemd/logind.conf.d
cat >/etc/systemd/logind.conf.d/99-cabricode-no-sleep.conf <<'EOF'
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 || true

echo "[3/4] Ensuring zram swap is enabled (helps 16 GB machines survive parallel checks)..."
if command -v apt-get >/dev/null 2>&1 && ! swapon --show=NAME | grep -q zram; then
  if dpkg -s systemd-zram-generator >/dev/null 2>&1 || apt-get install -y systemd-zram-generator >/dev/null 2>&1; then
    cat >/etc/systemd/zram-generator.conf <<'EOF'
[zram0]
zram-size = min(ram, 16384)
compression-algorithm = zstd
EOF
    systemctl daemon-reload
    systemctl start /dev/zram0 >/dev/null 2>&1 || true
  fi
fi

echo "[4/4] Writing ${TARGET_HOME}/.cabricode/service.env..."
mkdir -p "${TARGET_HOME}/.cabricode"
SERVICE_ENV="${TARGET_HOME}/.cabricode/service.env"
touch "${SERVICE_ENV}"

set_kv() {
  local key="$1"
  local value="$2"
  if grep -q "^${key}=" "${SERVICE_ENV}"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "${SERVICE_ENV}"
  else
    printf '%s=%s\n' "${key}" "${value}" >>"${SERVICE_ENV}"
  fi
}

if [[ -n "${T3CODE_RELAY_URL:-}" ]]; then
  set_kv "T3CODE_RELAY_URL" "${T3CODE_RELAY_URL}"
fi
if [[ -n "${CABRICODE_ACCEPT_ISSUE_DISPATCH:-}" ]]; then
  set_kv "CABRICODE_ACCEPT_ISSUE_DISPATCH" "${CABRICODE_ACCEPT_ISSUE_DISPATCH}"
fi

chown -R "${TARGET_USER}:${TARGET_USER}" "${TARGET_HOME}/.cabricode"
chmod 600 "${SERVICE_ENV}"

echo "Done! Next steps as ${TARGET_USER}:"
echo "  1. Run: cabricode connect"
echo "  2. Run: cabricode harness init && cabricode harness sync"
echo "  3. Restart systemd-logind (or reboot once) for lid-switch changes to take effect."
