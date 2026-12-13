#!/usr/bin/env zsh
# Builds a signed TestFlight .ipa for the fork iPhone app locally on a Mac with full Xcode
# (`eas build --local`, using zero EAS cloud build credits). Expects EXPO_TOKEN in the environment.
set -euo pipefail

out_ipa="${1:?usage: mobile-build-local.sh <output-ipa-path>}"
repo_root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cache="$HOME/Library/Caches/t3code-fork-mobile-build"
mkdir -p "$cache"

# Serialize local builds so concurrent runs never share eas-work.
if [[ -z "${FORK_MOBILE_BUILD_LOCKED:-}" ]]; then
  export FORK_MOBILE_BUILD_LOCKED=1
  exec lockf -k "$cache/build.lock" "$0" "$out_ipa"
fi

shim_dir=$(mktemp -d)
eas_work="$cache/eas-work"
rm -rf "$eas_work" "$out_ipa"
mkdir -p "$eas_work" "$(dirname "$out_ipa")"
trap 'rm -rf "$shim_dir" "$eas_work"' EXIT

# Apple's /usr/bin/rsync -E spawns `rsync --server` from PATH; Homebrew GNU rsync rejects --extended-attributes.
ln -sf /usr/bin/rsync "$shim_dir/rsync"

cd "$repo_root"
vp install
cd "$repo_root/apps/mobile"

# Canonical path outside /var avoids macOS /var -> /private/var Metro resolution mismatches in expo-widgets.
APP_VARIANT=fork \
  PATH="$shim_dir:$PATH" \
  EAS_LOCAL_BUILD_WORKINGDIR="$eas_work" \
  npx --yes eas-cli@28.2.0 build --local --platform ios --profile fork --non-interactive --output "$out_ipa"
