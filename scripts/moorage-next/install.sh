#!/usr/bin/env bash
# Sets up the Moorage Next server on this Linux machine from its newest release, as a background
# service that then updates itself (MOORAGE.md, Releases). Run it again to repair the setup. A setup
# made by the earlier install.sh, which built from source, is moved over: its data and settings stay,
# a backup is made first, and the old setup comes back if the new one does not start.
set -euo pipefail

repository="herki18/moorage-next"
root="${MOORAGE_NEXT_ROOT:-$HOME/.local/share/moorage-next}"
port="${MOORAGE_NEXT_PORT:-3790}"
home="$root/home"
unit="moorage-next.service"
unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
backup="$root/backup-$(date +%Y%m%d-%H%M%S)"

fail() {
  echo "install.sh: $1" >&2
  exit 1
}
for tool in curl python3 tar sha256sum systemctl; do
  command -v "$tool" >/dev/null || fail "$tool is missing."
done
[[ "$(uname -sm)" == "Linux x86_64" ]] || fail "releases are only built for Linux x64."
answers() {
  curl --silent --fail --output /dev/null --retry 45 --retry-delay 2 --retry-connrefused \
    --max-time 5 "http://127.0.0.1:$port/"
}

version="$(curl -fsSL --retry 3 "https://api.github.com/repos/$repository/releases?per_page=100" | python3 -c '
import json, re, sys
# GitHub does not list releases in version order (.9 above .24), so compare the numbers.
versions = []
for release in json.load(sys.stdin):
    match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)", release["tag_name"])
    if match and not release["draft"]:
        versions.append((tuple(map(int, match.groups())), release["tag_name"][1:]))
if versions:
    print(max(versions)[1])
')"
[[ -n "$version" ]] || fail "found no release of $repository."

# The layout the service launcher and its updates use: <home>/runtime/versions/<version>/t3.
versions="$home/runtime/versions"
runtime="$versions/$version"
if [[ "$(cat "$runtime/.install-complete" 2>/dev/null)" != "$version" ]]; then
  echo "Downloading Moorage Next $version..."
  mkdir -p "$versions"
  staging="$(mktemp -d "$versions/.staging-XXXXXX")"
  trap 'rm -rf "$staging"' EXIT
  archive="t3-$version-linux-x64.tar.gz"
  release="https://github.com/$repository/releases/download/v$version"
  curl -fsSL --retry 3 -o "$staging/SHA256SUMS" "$release/SHA256SUMS"
  curl -fL --retry 3 --progress-bar -o "$staging/$archive" "$release/$archive"
  (cd "$staging" && grep " $archive\$" SHA256SUMS | sha256sum --check --quiet -)
  mkdir "$staging/t3"
  tar -xzf "$staging/$archive" -C "$staging/t3" --strip-components=1
  "$staging/t3/t3" --version >/dev/null
  printf '%s' "$version" >"$staging/t3/.install-complete"
  rm -rf "$runtime"
  mv "$staging/t3" "$runtime"
fi

# The launcher reads these on every start, also after an update.
if [[ ! -e "$home/service.env" ]]; then
  (
    umask 077
    printf 'T3CODE_HOST=127.0.0.1\nT3CODE_PORT=%s\nDO_NOT_TRACK=1\n' "$port" >"$home/service.env"
  )
fi

moving=""
if [[ -e "$unit_path" ]] && ! grep -q __service-launcher "$unit_path"; then
  moving=1
  echo "Moving the existing setup; its backup is $backup."
  systemctl --user stop "$unit"
  mkdir -m 700 "$backup"
  cp -a "$home/userdata" "$unit_path" "$backup/"
fi
restore() {
  [[ -n "$moving" ]] || fail "$1"
  echo "install.sh: $1 Putting the old setup back." >&2
  systemctl --user stop "$unit" || true
  mv "$home/userdata" "$backup/userdata-failed"
  cp -a "$backup/userdata" "$home/userdata"
  cp -a "$backup/$unit" "$unit_path"
  systemctl --user daemon-reload
  systemctl --user restart "$unit"
  answers || fail "the old setup does not answer either; see $backup."
  exit 1
}

# Only this server's own variables: a T3CODE_* or service variable from the shell would end up in it.
env -i HOME="$HOME" USER="${USER:-}" PATH="$PATH" LANG="${LANG:-C.UTF-8}" \
  XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
  ${DBUS_SESSION_BUS_ADDRESS:+DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"} \
  ${XDG_CONFIG_HOME:+XDG_CONFIG_HOME="$XDG_CONFIG_HOME"} \
  DO_NOT_TRACK=1 "$runtime/t3" service install --base-dir "$home" ||
  restore "the service could not be set up."
answers || restore "the server did not answer on port $port."

echo "Moorage Next $version is running on http://127.0.0.1:$port ($unit) and updates itself."
