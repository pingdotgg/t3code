#!/usr/bin/env bash
set -euo pipefail

REPO_NAME="akcode"
REPO_URL="https://github.com/akshaynexus/akcode/releases/download/pacman-repo"
PACMAN_CONF="/etc/pacman.conf"

MODE="auto"
NOCONFIRM=""

usage() {
  cat <<'EOF'
AK Code Arch Linux Installer

Usage:
  curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash
  curl -fsSL https://akshaynexus.github.io/akcode/install-arch.sh | bash -s -- [options]

Options:
  --auto        Install CLI plus Desktop on graphical systems [default]
  --desktop     Install AK Code Desktop (akcode-bin)
  --cli         Install headless akcode CLI + systemd user service (akcode-cli-bin)
  --all         Install both akcode-bin and akcode-cli-bin
  --repo-only   Only register the [akcode] repo in /etc/pacman.conf and sync DB
  --yes, -y     Pass --noconfirm to pacman
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --auto) MODE="auto" ;;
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

has_desktop() {
  [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}${XDG_CURRENT_DESKTOP:-}" ||
     "${XDG_SESSION_TYPE:-}" == wayland || "${XDG_SESSION_TYPE:-}" == x11 ||
     -e /opt/akcode/AK-Code.AppImage ]] ||
    compgen -G '/usr/share/wayland-sessions/*' >/dev/null ||
    compgen -G '/usr/share/xsessions/*' >/dev/null ||
    pacman -Q akcode-bin &>/dev/null ||
    pacman -Q t3code-bin &>/dev/null
}

if [[ "$MODE" == auto ]]; then
  if has_desktop; then MODE=all; else MODE=cli; fi
fi

# Lock /etc/pacman.conf so concurrent runs never duplicate the [akcode] block.
${SUDO} /usr/bin/sh -ec '
  conf="$1"
  name="$2"
  url="$3"
  exec 9>>"$conf"
  flock 9
  repos=$(pacman-conf -c "$conf" --repo-list)
  if printf "%s\n" "$repos" | grep -Fxq "$name"; then
    if [ "$(pacman-conf -c "$conf" --repo "$name" Server)" != "$url" ]; then
      echo "Error: [$name] already uses a different server. Check $conf." >&2
      exit 1
    fi
  else
    echo "[akcode] Adding [$name] to $conf..."
    printf "\n[%s]\nSigLevel = Optional TrustAll\nServer = %s\n" "$name" "$url" >&9
  fi
' _ "$PACMAN_CONF" "$REPO_NAME" "$REPO_URL"

case "$MODE" in
  repo-only)
    ${SUDO} pacman -Sy ${NOCONFIRM}
    exit 0
    ;;
  desktop) packages=(akcode-bin) ;;
  cli) packages=(akcode-cli-bin) ;;
  all) packages=(akcode-cli-bin akcode-bin) ;;
esac

# akcode-bin replaces t3code-bin in this transaction. A failed sync leaves the old app installed.
if pacman -Q t3code-bin &>/dev/null; then
  if [[ "$MODE" == cli ]]; then
    # A system upgrade also processes replacements outside the explicit target list.
    packages=(--ignore akcode-bin "${packages[@]}")
  else
    echo "[akcode] Pacman will replace t3code-bin with akcode-bin."
  fi
fi
echo "[akcode] Running a full system upgrade and installing ${packages[*]}..."
if [[ -z "$NOCONFIRM" && ! -t 0 && -t 2 ]]; then
  ${SUDO} pacman -Syu --needed "${packages[@]}" </dev/tty
else
  ${SUDO} pacman -Syu --needed ${NOCONFIRM} "${packages[@]}"
fi
if [[ "$MODE" != cli ]]; then
  echo "[akcode] Launch AK Code from your app menu or run akcode-desktop."
fi
if [[ "$MODE" != desktop ]]; then
  echo "[akcode] Run akcode --help or enable the background service with"
  echo "  systemctl --user enable --now akcode"
fi
