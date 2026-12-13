#!/bin/bash
# Makes this Mac a runner for the "Release slop3 (fast)" workflow.
# Usage: scripts/release-local/setup-runner.sh <registration token>
# The token comes from a repo admin: Settings -> Actions -> Runners -> New self-hosted runner
# (the value after --token; it expires after an hour). Run this from your normal terminal, so
# the runner records a PATH that finds every tool below. No signing keys are needed here:
# the workflow brings them from the repo's Actions secrets on each run.
set -euo pipefail

TOKEN="${1:?usage: $0 <registration token>}"
REPO_URL=https://github.com/colechristini/t3code
RUNNER_DIR="$HOME/actions-runner-slop3"

missing=()
need() { command -v "$1" >/dev/null 2>&1 || missing+=("$1 ($2)"); }
[ "$(uname -sm)" = "Darwin arm64" ] || { echo "needs an Apple silicon Mac" >&2; exit 1; }
need xcodebuild "install Xcode 27 from the App Store, open it once"
need pod "brew install cocoapods"
need docker "install Docker Desktop or OrbStack"
need vp "curl -fsSL https://vite.plus | bash"
need rustup "brew install rustup && rustup-init"
need aws "brew install awscli"
need jq "brew install jq"
need opencode "curl -fsSL https://opencode.ai/install | bash"
need git "xcode-select --install"
if [ ${#missing[@]} -gt 0 ]; then
  printf 'Install first:\n'; printf '  - %s\n' "${missing[@]}"; exit 1
fi
xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1 \
  || { echo "Xcode has no iOS SDK: run 'xcodebuild -runFirstLaunch' and 'xcodebuild -downloadPlatform iOS'" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is installed but not running; start it" >&2; exit 1; }
rustup target add aarch64-apple-darwin >/dev/null

mkdir -p "$RUNNER_DIR"
cd "$RUNNER_DIR"
if [ ! -x ./config.sh ]; then
  version="$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | jq -r .tag_name)"
  curl -fsSL "https://github.com/actions/runner/releases/download/$version/actions-runner-osx-arm64-${version#v}.tar.gz" | tar -xz
fi
./config.sh --unattended --replace --url "$REPO_URL" --token "$TOKEN" \
  --name "$(hostname -s)-slop3-release" --labels slop3-release --no-default-labels --work _work
echo "LANG=en_US.UTF-8" > .env
./svc.sh install
./svc.sh start
echo "Runner installed in $RUNNER_DIR and started; it runs while you are logged in."
echo "The first release on this Mac is a cold build (about 15 minutes); later ones take about 6."
