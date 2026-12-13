#!/usr/bin/env bash
# Builds a commit of Moorage Next (default HEAD) the way T3 Code builds its CLI archive, installs
# it as a new release folder and restarts only moorage-next.service on it. See MOORAGE.md.
set -euo pipefail

commit="${1:-HEAD}"
repo="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
root="${MOORAGE_NEXT_ROOT:-$HOME/.local/share/moorage-next}"
port="${MOORAGE_NEXT_PORT:-3790}"
unit="moorage-next.service"
unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"

sha="$(git -C "$repo" rev-parse --verify "$commit^{commit}")"
short="${sha:0:12}"
release="$root/releases/$short"
build="$root/build/$short"

# The toolchain folder holds vp (which brings the pinned Node and pnpm) and patchelf.
export VP_HOME="${VP_HOME:-$root/toolchain/vite-plus}"
export VP_SELF_SETUP_NO_MODIFY_PATH=1
export VP_NO_UPDATE_CHECK=1
export PATH="$root/toolchain/bin:$VP_HOME/bin:$HOME/.cargo/bin:$PATH"
umask 022
for tool in vp node cargo patchelf; do
  command -v "$tool" >/dev/null || {
    echo "install.sh: $tool is missing; MOORAGE.md (Toolchain) says how to set it up." >&2
    exit 1
  }
done

if [[ -d "$release" ]]; then
  echo "Release $short is already built; switching the service to it."
else
  rm -rf "$build"
  git -C "$repo" worktree add --detach "$build" "$sha"
  trap 'git -C "$repo" worktree remove --force "$build"' EXIT
  cd "$build"
  # Packages without their own engines.node would otherwise run vp's newest Node, which build-exe refuses.
  VP_NODE_VERSION="$(node -p 'require("./package.json").engines.node')"
  export VP_NODE_VERSION
  vp i --frozen-lockfile
  vp run --filter t3 build
  node scripts/apply-web-brand-assets.ts production apps/server/dist/client
  # An explicit target folder: a CARGO_TARGET_DIR from the environment would put the build elsewhere.
  cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml \
    --target-dir "$build/.moorage-next/cargo-target"
  mkdir -p "$build/.moorage-next/resource-monitor/linux-x64"
  cp "$build/.moorage-next/cargo-target/release/t3-resource-monitor" \
    "$build/.moorage-next/resource-monitor/linux-x64/"
  node apps/server/scripts/cli.ts build-exe
  version="$(node -p 'require("./apps/server/package.json").version')"
  node scripts/build-cli-archive.ts --platform linux --arch "$(node -p 'process.arch')" \
    --version "$version" --resource-monitor-dir "$build/.moorage-next/resource-monitor" \
    --output-dir "$build/.moorage-next/archive"

  mkdir -p "$root/releases"
  rm -rf "$release.partial"
  mkdir "$release.partial"
  tar -xzf "$build"/.moorage-next/archive/*.tar.gz -C "$release.partial" --strip-components=1
  echo "$sha" >"$release.partial/MOORAGE_NEXT_COMMIT"
  mv "$release.partial" "$release"
fi

# Follows T3 Code's renderBootServiceUnit, but runs `t3 serve` without T3's service launcher: the
# launcher updates itself from T3 Code's official releases, which would replace this fork.
mkdir -p "$(dirname "$unit_path")" "$root/home" "$root/logs"
# Without the launcher, `t3 serve` prints a five-minute pairing link on every start, so only this
# user may read the log.
touch "$root/logs/service.log"
chmod 700 "$root/logs"
chmod 600 "$root/logs/service.log"
cat >"$unit_path" <<EOF
[Unit]
Description=Moorage Next server
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory=%h
Environment=T3CODE_HOME=$root/home
Environment=T3CODE_HOST=127.0.0.1
Environment=T3CODE_PORT=$port
Environment=DO_NOT_TRACK=1
ExecStart=$release/t3 serve
KillMode=mixed
OOMPolicy=continue
Restart=always
RestartSec=5
CPUWeight=1000
IOWeight=1000
MemoryLow=1536M
OOMScoreAdjust=100
StandardOutput=append:$root/logs/service.log
StandardError=append:$root/logs/service.log

[Install]
WantedBy=default.target
EOF
ln -sfn "$release" "$root/current"

systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
curl --silent --show-error --fail --output /dev/null --retry 60 --retry-delay 2 \
  --retry-connrefused --max-time 5 "http://127.0.0.1:$port/" || {
  echo "install.sh: $unit did not answer on port $port; see $root/logs/service.log" >&2
  exit 1
}

# Keep the three newest releases, so a bad build can be rolled back by installing an older commit.
find "$root/releases" -mindepth 1 -maxdepth 1 -type d ! -name '*.partial' -printf '%T@ %p\n' |
  sort -rn | tail -n +4 | cut -d' ' -f2- | while read -r old; do
  [[ "$old" == "$release" ]] || rm -rf "$old"
done

echo "Moorage Next $short is running on http://127.0.0.1:$port ($unit)."
