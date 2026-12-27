#!/usr/bin/env bash
set -euo pipefail

REPO_NAME="akcode"
REPO_URL="https://github.com/akshaynexus/akcode/releases/download/pacman-repo"
PACMAN_CONF="/etc/pacman.conf"

MODE="desktop"
NOCONFIRM=""

usage() {
  cat <<'EOF'
AK Code Arch Linux Installer

Usage:
  curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash
  curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash -s -- [options]

Options:
  --desktop     Install AK Code Desktop (akcode-bin) [default]
  --cli         Install headless akcode CLI + systemd user service (akcode-cli-bin)
  --all         Install both akcode-bin and akcode-cli-bin
  --repo-only   Only register the [akcode] repo in /etc/pacman.conf and sync DB
  --yes, -y     Pass --noconfirm to pacman
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --desktop) MODE="desktop" ;;
    --cli) MODE="cli" ;;
    --all) MODE="all" ;;
    --repo-only) MODE="repo-only" ;;
    --yes|-y) NOCONFIRM="--noconfirm" ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if ! command -v pacman >/dev/null 2>&1; then
  echo "Error: pacman not found. This installer is for Arch Linux and Arch-based distros." >&2
  exit 1
fi

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    echo "Error: root privileges or sudo required to update ${PACMAN_CONF} and run pacman." >&2
    exit 1
  fi
fi

if grep -qE "^\[${REPO_NAME}\][[:space:]]*$" "${PACMAN_CONF}"; then
  echo "[akcode] Repository [${REPO_NAME}] already configured in ${PACMAN_CONF}."
else
  echo "[akcode] Adding [${REPO_NAME}] repository to ${PACMAN_CONF}..."
  printf '\n[%s]\nSigLevel = Optional TrustAll\nServer = %s\n' "${REPO_NAME}" "${REPO_URL}" \
    | ${SUDO} tee -a "${PACMAN_CONF}" >/dev/null
fi

case "${MODE}" in
  repo-only)
    echo "[akcode] Syncing pacman package databases..."
    ${SUDO} pacman -Sy ${NOCONFIRM}
    echo "[akcode] Ready! Install anytime with: sudo pacman -S akcode-bin akcode-cli-bin"
    ;;
  desktop)
    echo "[akcode] Installing akcode-bin (Desktop AppImage + GNOME/Hyprland launcher)..."
    ${SUDO} pacman -Syu --needed ${NOCONFIRM} akcode-bin
    echo "[akcode] Installed! Launch AK Code from your app menu or run: akcode-desktop"
    ;;
  cli)
    echo "[akcode] Installing akcode-cli-bin (headless akcode CLI + systemd user service)..."
    ${SUDO} pacman -Syu --needed ${NOCONFIRM} akcode-cli-bin
    echo "[akcode] Installed! Run 'akcode --help' or enable the background service:"
    echo "  systemctl --user enable --now akcode"
    ;;
  all)
    echo "[akcode] Installing akcode-bin and akcode-cli-bin..."
    ${SUDO} pacman -Syu --needed ${NOCONFIRM} akcode-bin akcode-cli-bin
    echo "[akcode] Installed both Desktop (akcode-desktop) and CLI (akcode)!"
    echo "  Optional background service: systemctl --user enable --now akcode"
    ;;
esac
