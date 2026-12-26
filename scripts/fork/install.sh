#!/bin/sh
# Bootstrap from an existing Linux build. The AppImage route needs no Node installation.
set -eu
umask 077

usage() {
  echo 'Usage: scripts/fork/install.sh [--with-service] <path-to-AppImage | --headless>'
  echo 'Creates a new ~/.t3-fork. The optional systemd user unit starts only on request.'
}

fail() {
  echo "t3-fork: $1" >&2
  exit 1
}

service=false
if [ "${1:-}" = --with-service ]; then
  service=true
  shift
fi
case "${1:-}" in -h|--help) usage; exit 0 ;; esac
if [ "$#" -ne 1 ]; then usage >&2; exit 1; fi
case "${HOME:-}" in /*) ;; *) fail 'HOME must be absolute.' ;; esac

src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
dest="$HOME/.t3-fork"
unit=t3code-fork.service
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
if [ -e "$dest" ] || [ -L "$dest" ]; then fail "$dest already exists. See the fork guide to update it."; fi
if [ "$service" = true ]; then
  case "$units" in /*) ;; *) fail 'XDG_CONFIG_HOME must be absolute.' ;; esac
  if [ -e "$units/$unit" ] || [ -L "$units/$unit" ] || [ -e "$units/$unit.d" ]; then
    fail "Inspect the existing $unit or its overrides before installing."
  fi
fi

if [ "$1" = --headless ]; then
  server=$(CDPATH= cd -- "$src/../../apps/server" && pwd -P)/dist
  [ -f "$server/bin.mjs" ] && [ -f "$server/client/index.html" ] ||
    fail 'Build the CLI and web assets first with vp run --filter t3 build.'
  node=$(node -p 'process.execPath')
else
  [ -f "$1" ] && [ -r "$1" ] || fail 'Pass a readable AppImage.'
fi

mkdir "$dest"
mkdir "$dest/userdata"
echo '{"localEnvironmentEnabled":false}' > "$dest/userdata/desktop-settings.json"
install -m 700 "$src/t3-fork" "$dest/t3-fork"
if [ "$1" = --headless ]; then
  ln -sT "$node" "$dest/node"
  ln -sT "$server" "$dest/server"
else
  install -m 700 -- "$1" "$dest/Fork.AppImage"
  echo 'Open ~/.t3-fork/t3-fork desktop once to initialize its CLI.'
fi
echo 'Check the fork with ~/.t3-fork/t3-fork --version. The original t3 stays on PATH.'
if [ "$service" = true ]; then
  mkdir -p "$units"
  (set -C; cat "$src/$unit" > "$units/$unit")
  echo 'To start the fork server, run systemctl --user daemon-reload && systemctl --user start t3code-fork.service'
fi
