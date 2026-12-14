# Installs, updates and inspects the on-device runtime's tools. Runs inside its Ubuntu as
# proot's fake root, one step per run: bash -s -- <step>. Every step skips what is in place.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH="$HOME/.local/bin:$PATH"
NODE_CHANNEL=https://nodejs.org/dist/latest-v24.x
CLAUDE_LIST=${CLAUDE_LIST:-/etc/apt/sources.list.d/claude-code.list}
CLAUDE_MANAGED=${CLAUDE_MANAGED:-/etc/claude-code}
# The fork whose releases carry a Linux arm64 server (FORK.md).
RELEASE_REPO=tebiggs/t3code
T3_LINK="$HOME/.local/bin/t3"
T3_VERSIONS="$HOME/.t3/runtime/versions"
T3_PREVIOUS="$HOME/.t3/runtime/phone-previous"
T3_PENDING="$HOME/.t3/runtime/phone-pending"

# Phones drop connections while they switch networks.
curl() {
  command curl --retry 3 --retry-connrefused "$@"
}

apt_install() {
  apt-get install -y --no-install-recommends "$@"
}

# The base image has no CA certificates, so this uses the archive's plain-http mirrors; apt
# checks the signed indexes either way. libatomic1: the arm64 t3 binary links it.
step_packages() {
  apt-get update
  apt_install ca-certificates curl git libatomic1 openssh-client procps ripgrep
}

# Ubuntu's nodejs is older than the server supports, and its npm pulls in hundreds of packages.
step_node() {
  case "$(uname -m)" in
    aarch64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) echo "Node.js has no Linux build for $(uname -m)." >&2; exit 1 ;;
  esac
  sums=$(curl -fsSL "$NODE_CHANNEL/SHASUMS256.txt")
  file=$(printf '%s\n' "$sums" | grep -o "node-v[0-9.]*-linux-$arch\.tar\.gz" | head -n 1 || true)
  [ -n "$file" ] || { echo "$NODE_CHANNEL lists no linux-$arch tarball." >&2; exit 1; }
  version=${file#node-}
  version=${version%-linux-*}
  if [ "$(/opt/node/bin/node --version 2>/dev/null)" = "$version" ]; then
    echo "Node.js $version is already installed."
    return
  fi
  work=$(mktemp -d)
  curl -fsSL -o "$work/$file" "$NODE_CHANNEL/$file"
  (cd "$work" && printf '%s\n' "$sums" | grep "  $file\$" | sha256sum -c -)
  rm -rf /opt/node.new
  mkdir -p /opt/node.new
  tar -xzf "$work/$file" -C /opt/node.new --strip-components=1 --no-same-owner
  rm -rf "$work" /opt/node
  mv /opt/node.new /opt/node
  for tool in /opt/node/bin/*; do
    ln -sf "$tool" /usr/local/bin/
  done
}

# Anthropic's apt repository for the channel Claude Code's settings pick. The app checks the
# signing key's fingerprint and writes it first. One copy of the binary, updated only through apt.
step_claude_code() {
  [ -s /etc/apt/keyrings/claude-code.asc ] || { echo "Claude Code's signing key is missing." >&2; exit 1; }
  write_claude_list
  update_claude_repo
  apt_install claude-code
}

# Moving to stable keeps a newer build until stable passes it.
step_upgrade_claude_code() {
  write_claude_list
  update_claude_repo
  apt-get install -y --only-upgrade claude-code
}

write_claude_list() {
  channel=$(claude_channel)
  echo "deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/$channel $channel main" > "$CLAUDE_LIST"
  echo "Claude Code channel: $channel"
}

# autoUpdatesChannel, latest by default as in Claude Code. Later files win, as in the server's
# ClaudeMaintenance.readUpdateChannel.
claude_channel() {
  channel=latest
  for file in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" "$CLAUDE_MANAGED/managed-settings.json" \
    "$CLAUDE_MANAGED"/managed-settings.d/*.json; do
    [ -f "$file" ] || continue
    value=$(sed -n 's/.*"autoUpdatesChannel"[[:space:]]*:[[:space:]]*"\(latest\|stable\)".*/\1/p' "$file" | tail -n 1)
    if [ -n "$value" ]; then channel=$value; fi
  done
  echo "$channel"
}

update_claude_repo() {
  apt-get update -o Dir::Etc::SourceList="$CLAUDE_LIST" -o Dir::Etc::SourceParts=- -o APT::Get::List-Cleanup=0
}

step_codex() {
  npm install --prefix /usr/local --global --no-audit --no-fund @openai/codex@latest
  codex --version
}

step_muse() {
  curl -fsSL https://dev.meta.ai/install.sh | MUSE_LOGIN=0 bash
  MUSE_NO_AUTO_UPDATE=1 muse --version
}

# Older installers made a symlink. New ones write an exact two-line shell launcher.
current_version() {
  local target version
  [ -f "$T3_LINK" ] || return 1
  target=$(readlink -f "$T3_LINK") || return 1
  # proot can expose the two-line launcher as a symlink to its hard-link backing file.
  if [[ "$target" != "$T3_VERSIONS"/*/t3 ]]; then
    [ "$(wc -c < "$T3_LINK")" -le 4096 ] || return 1
    target=$(sed -n "2s/^exec '\\([^']*\\)' .*$/\\1/p" "$T3_LINK")
    [ "$(cat "$T3_LINK")" = "$(printf '#!/bin/sh\nexec \x27%s\x27 "$@"\n' "$target")" ] || return 1
  fi
  version=${target#"$T3_VERSIONS/"}
  version=${version%/t3}
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] &&
    [ "$target" = "$T3_VERSIONS/$version/t3" ] && [ -f "$target" ] && echo "$version"
}

select_version() {
  # The installer only replaces a symlink that points directly at a version.
  if [ -L "$T3_LINK" ] && current_version >/dev/null && [[ "$(readlink -f "$T3_LINK")" != "$T3_VERSIONS"/*/t3 ]]; then
    local copy
    copy=$(mktemp "${T3_LINK}.XXXXXX")
    cp -L "$T3_LINK" "$copy"
    chmod 755 "$copy"
    mv -f "$copy" "$T3_LINK"
  fi
  T3CODE_VERSION="$1" T3CODE_RELEASE_BASE_URL="https://github.com/$RELEASE_REPO/releases/download" \
    sh "${T3_INSTALLER:-/usr/local/share/t3/install.sh}"
  [ "$(current_version)" = "$1" ] || { echo "Unexpected T3 Code launcher." >&2; exit 1; }
}

# Only a confirmed start may retire an older runtime. An interrupted update can leave the
# previous server running even though the launcher already points to a newer version.
step_confirm() {
  local version previous dir
  version=$(current_version) || return 1
  [ "$version" = "${1:-}" ] && [ "$(cat "$T3_PENDING" 2>/dev/null)" = "$version" ] || return 0
  rm -f "$T3_PENDING"
  previous=$(previous_version) || return 0
  [ "$previous" != "$version" ] || return 0
  for dir in "$T3_VERSIONS"/*; do
    [[ "${dir##*/}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || continue
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/.install-complete" ] || continue
    [ "$(cat "$dir/.install-complete")" = "${dir##*/}" ] || continue
    [ "$dir" = "$T3_VERSIONS/$version" ] || [ "$dir" = "$T3_VERSIONS/$previous" ] || rm -rf "$dir"
  done
}

# The server's own runtime cleanup also keeps builds referenced by a recorded launcher.
keep_previous() {
  local launchers="$HOME/.t3/runtime/launchers"
  ln -sfnT "$T3_VERSIONS/$1/t3" "$T3_PREVIOUS"
  grep -qxF "$T3_PREVIOUS" "$launchers" || echo "$T3_PREVIOUS" >> "$launchers"
}

previous_version() {
  local target version
  target=$(readlink "$T3_PREVIOUS") || return 1
  version=${target#"$T3_VERSIONS/"}
  version=${version%/t3}
  [ "$target" = "$T3_VERSIONS/$version/t3" ] || return 1
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] &&
    [ ! -L "$T3_VERSIONS/$version" ] && [ -x "$T3_VERSIONS/$version/t3" ] &&
    [ "$(cat "$T3_VERSIONS/$version/.install-complete" 2>/dev/null)" = "$version" ] && echo "$version"
}

step_restore() {
  local version current db
  version=$(previous_version)
  current=$(current_version)
  db="$HOME/.t3/userdata/statev2.sqlite"
  [ -f "$db" ] || { echo "Cannot verify the phone database." >&2; exit 1; }
  "$T3_VERSIONS/$version/t3" __service-preflight --database-path "$db" --launcher-protocol 4 |
    node -e 'let result;
      try { result = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch {}
      if (result?.status !== "ready" || result.launcherProtocol !== 4 || result.version !== process.argv[1]) {
        console.error(result?.reason || "Cannot verify database compatibility.");
        process.exit(1);
      }' "$version"
  select_version "$version"
  keep_previous "$current"
  rm -f "$T3_PENDING"
}

step_storage() {
  local directory=${T3_DOWNLOADS:-/sdcard/Download}
  # Android's shared storage can reject test -w while ordinary writes succeed.
  probe=$(mktemp "$directory/.t3-check-XXXXXXXX") || { echo "Could not create a file in Downloads." >&2; exit 1; }
  trap 'rm -f -- "$probe"' EXIT
  printf 't3' > "$probe" || { echo "Could not write the test file." >&2; exit 1; }
  [ "$(cat "$probe")" = t3 ] || { echo "Could not read back the test file." >&2; exit 1; }
  rm -- "$probe" || { echo "Could not delete the test file." >&2; exit 1; }
  trap - EXIT
}

# The newest release of this fork with a server for this CPU, through the official installer.
# Keep the fallback until a replacement has answered on the phone.
step_t3() {
  case "$(uname -m)" in
    aarch64) arch=arm64 ;;
    *) arch=x64 ;;
  esac
  if ! releases=$(curl -fsSL "https://api.github.com/repos/$RELEASE_REPO/releases?per_page=100&page=1"); then
    echo "Couldn't check $RELEASE_REPO for releases. Check the connection and try again." >&2
    exit 1
  fi
  previous=$(current_version || true)
  # Match cliReleaseChannelOf in packages/shared. Fresh phones follow the fork nightly.
  version=$(node -e '
    const releases = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const channel = (v) => /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(v)?.[1] ?? "stable";
    const track = process.argv[2] ? channel(process.argv[2]) : "nightly";
    for (const release of releases) {
      const v = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
      if (release.draft || !v || channel(v) !== track) continue;
      if (release.assets.some(asset => asset.name === "t3-" + v + "-linux-" + process.argv[1] + ".tar.gz")) {
        console.log(v);
        break;
      }
    }' "$arch" "$previous" <<< "$releases")
  [ -n "$version" ] || { echo "No $RELEASE_REPO release has a Linux $arch server on this channel." >&2; exit 1; }
  if [ "$previous" = "$version" ]; then
    echo "T3 Code $version is already installed."
    return
  fi
  select_version "$version"
  if [ -n "$previous" ]; then
    # A second update after a failed restart must still offer the last working version.
    if [ "$(cat "$T3_PENDING" 2>/dev/null || true)" != "$previous" ] || ! previous_version >/dev/null; then
      keep_previous "$previous"
    fi
    echo "$version" > "$T3_PENDING"
  fi
}

# apt's indexes take about 150 MB, and every install or upgrade fetches them first.
step_cleanup() {
  apt-get clean
  rm -rf /var/lib/apt/lists/*
}

# key=value lines for the app.
step_status() {
  node=$(node --version 2>/dev/null || true)
  echo "node_version=${node#v}"
  echo "claude_version=$(timeout 15 claude --version 2>/dev/null | head -n 1 | cut -d ' ' -f 1 || true)"
  auth=$(timeout 15 claude auth status --json 2>/dev/null || true)
  case "$auth" in
    *'"loggedIn": true'* | *'"loggedIn":true'*) echo "claude_signed_in=true" ;;
    *'"loggedIn": false'* | *'"loggedIn":false'*) echo "claude_signed_in=false" ;;
    *) echo "claude_signed_in=unknown" ;;
  esac
  echo "claude_plan=$(printf '%s\n' "$auth" | sed -n 's/.*"subscriptionType": *"\([^"]*\)".*/\1/p' | head -n 1)"
  if command -v codex >/dev/null; then echo "codex_installed=true"; fi
  if command -v muse >/dev/null; then
    echo "muse_version=$(MUSE_NO_AUTO_UPDATE=1 timeout 15 muse --version 2>/dev/null | head -n 1 || true)"
    # Muse has no auth status command. Report only whether it has a saved Meta login.
    if [ -s "$HOME/.config/muse/auth.json" ] && node -e '
      const login = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).providers?.meta;
      process.exit(login?.mechanism === "oauth" && login.access_token ? 0 : 1);
    ' "$HOME/.config/muse/auth.json" 2>/dev/null; then
      echo "muse_saved_login=true"
    fi
  fi
  step_server_version
}

step_server_version() {
  echo "t3_version=$(current_version || true)"
  echo "previous_version=$(previous_version || true)"
}

case "${1:-}" in
  packages) step_packages ;;
  node) step_node ;;
  claude-code) step_claude_code ;;
  upgrade-claude-code) step_upgrade_claude_code ;;
  codex) step_codex ;;
  muse) step_muse ;;
  t3) step_t3 ;;
  confirm) step_confirm "${2:-}" ;;
  restore) step_restore ;;
  storage) step_storage ;;
  cleanup) step_cleanup ;;
  status) step_status ;;
  server-version) step_server_version ;;
  *) echo "Unknown step: ${1:-}" >&2; exit 2 ;;
esac
