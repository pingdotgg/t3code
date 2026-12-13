#!/usr/bin/env bash
# Runs on the Mac mini, in ~/work/invapp-desk.noindex: builds the macOS arm64 app from a copy of a commit (not a git
# checkout: the icons and the packaging script's words are rewritten in it, fork/icons.mjs and fork/reword.mjs), unsigned
# (fork/mac/sign.sh signs it on the MacBook), at low priority and only in the gaps between CI's iPhone jobs. No update feed
# is configured (no INVAPP_DESKTOP_UPDATE_REPOSITORY or GITHUB_REPOSITORY), so the app never updates itself.
# usage: mini-build.sh <copy> [zip|dir]
set -euo pipefail
W=$HOME/work/invapp-desk.noindex
export PATH=$W/tools/node/bin:$W/tools/cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin RUSTUP_HOME=$W/tools/rustup CARGO_HOME=$W/tools/cargo
export CARGO_BUILD_JOBS=4 CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off TMPDIR=$W/tmp ELECTRON_CACHE=$W/cache/electron ELECTRON_BUILDER_CACHE=$W/cache/electron-builder npm_config_store_dir=$W/cache/pnpm CSC_IDENTITY_AUTO_DISCOVERY=false COPYFILE_DISABLE=1
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
mkdir -p "$TMPDIR" "$W/cache"
# The Desk's server says which build it is in Your machines: the commit, where git archive made the copy (apps/server/src/fork/buildStamp.ts).
export INVAPP_BUILD_KIND=desk
gate() { # waits for a gap: no xcodebuild and a load under 60
  for _ in $(seq 1 720); do
    n=$(ps -axo comm | grep -cE 'xcodebuild$' || true); l=$(sysctl -n vm.loadavg | awk '{print int($2)}')
    [ "$n" = 0 ] && [ "$l" -lt 60 ] && { echo "$(date -u +%T) gap: load $l, $1"; return 0; }
    sleep 10
  done
  echo "no gap for: $1" >&2; return 1
}
cd "$W/$1"
[ ! -e .git ] || { echo "a copy, not a git checkout: its files are rewritten" >&2; exit 1; }
VERSION=$(node -p 'require("./apps/desktop/package.json").version')
gate install; nice -n 10 pnpm install --frozen-lockfile --network-concurrency 8 --filter 't3...' --filter '@t3tools/web...' --filter '@t3tools/desktop...' --filter '@t3tools/monorepo' --filter '@t3tools/scripts' 2>&1 | tail -4
export PATH=$W/$1/node_modules/.bin:$PATH
node fork/icons.mjs
node fork/reword.mjs scripts/build-desktop-artifact.ts scripts/prepare-server-compile-cache.cjs
gate rust; nice -n 10 cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml 2>&1 | tail -2
gate build; nice -n 10 node scripts/build-desktop-artifact.ts --platform mac --target "${2:-zip}" --arch arm64 --build-version "$VERSION" --verbose 2>&1 | tail -60
node fork/check-dist.mjs apps/server/dist apps/desktop/dist-electron
ls -la release
