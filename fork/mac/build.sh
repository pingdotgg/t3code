#!/usr/bin/env bash
# Builds the Mac app (arm64, unsigned) on a GitHub-hosted Mac, for the release (.github/workflows/release-mac.yml): in a tree
# that is no git checkout (the icons and the packaging scripts' words are rewritten in it, fork/icons.mjs and
# fork/reword.mjs), with no update feed, and zips it whole for the release runner to sign (fork/mac/release.sh). The
# dependencies and the toolchain run here, on a machine that holds nothing to take.
# usage: fork/mac/build.sh <version> <out>
set -euo pipefail
VERSION=${1:?version} OUT=${2:?out}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "not a version: $VERSION" >&2; exit 1; }
cd "$(dirname "$0")/../.."
[ ! -e .git ] || { echo "not in a git checkout: its files are rewritten" >&2; exit 1; }
# No update feed: upstream's packaging takes GITHUB_REPOSITORY as where updates come from.
unset GITHUB_REPOSITORY INVAPP_DESKTOP_UPDATE_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY
export CI=1 DO_NOT_TRACK=1 VP_REMOTE_CACHE=off CSC_IDENTITY_AUTO_DISCOVERY=false COPYFILE_DISABLE=1
# The Desk's server says which build it is in Your machines (apps/server/src/fork/buildStamp.ts): the commit the release job checked out.
export INVAPP_BUILD_KIND=desk INVAPP_BUILD_COMMIT=${GITHUB_SHA:-}
vp install --filter 't3...' --filter '@t3tools/web...' --filter '@t3tools/desktop...' --filter '@t3tools/monorepo' --filter '@t3tools/scripts'
node fork/icons.mjs
# Run unbundled, so reworded here: the packaging and the server cache it prepares, which runs the built server.
node fork/reword.mjs scripts/build-desktop-artifact.ts scripts/prepare-server-compile-cache.cjs
node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --build-version "$VERSION"
node fork/check-dist.mjs apps/server/dist apps/desktop/dist-electron
APP=$(find release -maxdepth 3 -name '*.app' -type d -prune)
[ "$(printf '%s\n' "$APP" | grep -c .)" = 1 ] || { echo "not one app in release/: $APP" >&2; exit 1; }
mkdir -p "$OUT"
# ditto keeps the frameworks' links and modes, which the artifact's own zip doesn't.
ditto -c -k --keepParent "$APP" "$OUT/app.zip"
echo "built, unsigned: $OUT/app.zip ($(du -h "$OUT/app.zip" | cut -f1))"
