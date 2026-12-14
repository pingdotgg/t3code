#!/usr/bin/env bash
# Keeps a dev version of Moorage Next running, beside the installed one and apart from its data.
#   dev.sh [branch or commit]   puts this checkout's branch (default: what it has now) on it
#   dev.sh examples             throws the example projects, threads and artifacts away and makes them again
#   dev.sh pair                 prints a sign-in link for a new browser
#   dev.sh stop                 stops it and takes it out of the start of the computer
# See MOORAGE.md.
set -euo pipefail

repo="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
root="${MOORAGE_NEXT_DEV_ROOT:-$HOME/.local/share/moorage-next-dev}"
toolchain="${MOORAGE_NEXT_TOOLCHAIN:-$HOME/.local/share/moorage-next/toolchain}"
# T3 Code's dev ports are 5733 (web) and 13773 (server); this moves both.
web_port="${MOORAGE_NEXT_DEV_PORT:-9452}"
offset="$((web_port - 5733))"
unit="moorage-next-dev.service"
unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
code="$root/code"
data="$root/data"
log="$root/dev.log"

export VP_HOME="${VP_HOME:-$toolchain/vite-plus}"
export VP_SELF_SETUP_NO_MODIFY_PATH=1 VP_NO_UPDATE_CHECK=1
export PATH="$toolchain/bin:$VP_HOME/bin:$HOME/.cargo/bin:$PATH"
umask 077

in_code() { (cd "$code" && "$@"); }
address() { grep -oE 'https://[^/ ]+' "$log" | grep -E ":$web_port\$" | tail -1; }
wait_until_up() {
  for _ in $(seq 1 150); do
    # The build writes index.html last, and the server answers only once it can be signed in to.
    if [[ -f "$data/userdata/server-runtime.json" && -f "$code/apps/web/dist/index.html" ]] &&
      grep -q pairingUrl "$log" &&
      curl --silent --fail --output /dev/null --max-time 5 "$(address)/"; then
      return
    fi
    sleep 2
  done
  echo "dev.sh: it did not start; see $log" >&2
  exit 1
}
pair() { in_code env T3CODE_HOME="$data" node apps/server/src/bin.ts pair --ttl 2h | grep -oE 'token=[A-Za-z0-9_-]+' | head -1; }

case "${1:-}" in
  examples)
    in_code node scripts/moorage-next/example-data.ts "$data"
    exit
    ;;
  pair)
    echo "$(address)/pair#$(pair)"
    exit
    ;;
  stop)
    systemctl --user disable --now "$unit"
    exit
    ;;
esac

mkdir -p "$root" "$data" "$(dirname "$unit_path")"
# A clone of its own, so moving or removing the checkout it came from never breaks it.
[[ -d "$code/.git" ]] || git clone --quiet --no-checkout "$repo" "$code"
git -C "$code" fetch --quiet "$repo" "${1:-HEAD}"
git -C "$code" checkout --quiet --detach FETCH_HEAD
systemctl --user stop "$unit" 2>/dev/null || true
in_code vp i --frozen-lockfile
rm -rf "$code/apps/web/dist" "$data/userdata/server-runtime.json"

cat >"$unit_path" <<EOF
[Unit]
Description=Moorage Next dev version
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=$code
Environment=PATH=$PATH
Environment=VP_HOME=$VP_HOME
Environment=VP_SELF_SETUP_NO_MODIFY_PATH=1
Environment=VP_NO_UPDATE_CHECK=1
Environment=T3CODE_PORT_OFFSET=$offset
Environment=NODE_OPTIONS=--max-old-space-size=8000
Environment=DO_NOT_TRACK=1
ExecStart=$toolchain/bin/vp run dev --share --built --no-seed --home-dir $data
Restart=always
RestartSec=10
CPUWeight=50
IOWeight=50
MemoryMax=14G
OOMScoreAdjust=500
StandardOutput=truncate:$log
StandardError=append:$log

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --quiet "$unit"
systemctl --user restart "$unit"
wait_until_up
[[ -d "$data/examples" ]] || in_code node scripts/moorage-next/example-data.ts "$data"
echo "$(git -C "$code" log -1 --format='%h %s')"
echo "$(address)"
