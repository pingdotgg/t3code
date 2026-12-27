#!/bin/bash
# One-command setup of Better T3, this fork's unofficial custom frontend, on a Mac that already has T3 Code.
#
#   scripts/custom-frontend/setup.sh
#
# This one builds from the checkout, for people who change the code. get.sh installs finished builds.
#
# Checks the prerequisites, links the official repo for release tags, runs install.sh, then
# builds the frontend for the installed app version and waits until it is in place. Safe to
# rerun. Prints the one step left for you: pointing the app at the build folder.
#
# Environment overrides: T3CODE_APP (default: the Nightly app), T3CODE_NODE_VERSION.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
APP=${T3CODE_APP:-"/Applications/T3 Code (Nightly).app"}
# The version the repo asks for: "engines": { "node": "…" } in package.json.
NODE_VERSION=${T3CODE_NODE_VERSION:-$(plutil -extract engines.node raw -o - "$REPO/package.json")}
NODE_VERSION=${NODE_VERSION#v}
STATE="$HOME/Library/Application Support/T3 Code Custom Frontend"
LOG="$HOME/Library/Logs/t3code-custom-frontend.log"
UPSTREAM=https://github.com/pingdotgg/t3code.git

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
die() {
  printf '  ✗ %s\n' "$1" >&2
  [ -z "${2:-}" ] || printf '    Fix: %s\n' "$2" >&2
  exit 1
}

step "Checking prerequisites"
[ "$(uname -s)" = Darwin ] || die "This setup is for macOS only."
[ -d "$APP" ] || die "No T3 Code app at $APP." \
  "Install T3 Code (Nightly), or set T3CODE_APP to the app you use."
version=$(defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null) ||
  die "Can't read the version of $APP."
ok "T3 Code $version"
xcode-select -p >/dev/null 2>&1 || die "Xcode Command Line Tools are missing." "xcode-select --install"
ok "Xcode Command Line Tools"
[ -s "$HOME/.nvm/nvm.sh" ] || die "nvm is missing (expected at ~/.nvm)." \
  "curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash"
if [ ! -x "$HOME/.nvm/versions/node/v$NODE_VERSION/bin/node" ]; then
  echo "  Installing Node $NODE_VERSION with nvm…"
  # shellcheck source=/dev/null
  (set +u && . "$HOME/.nvm/nvm.sh" && nvm install "$NODE_VERSION" >/dev/null) ||
    die "nvm couldn't install Node $NODE_VERSION." "nvm install $NODE_VERSION"
fi
ok "Node $NODE_VERSION"
[ -f "$HOME/.config/vite-plus/env" ] || die "Vite+ is missing." "curl -fsSL https://vite.plus | bash"
ok "Vite+"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  ok "GitHub CLI signed in (for the sidebar's contribution calendar)"
else
  echo "  - GitHub CLI not signed in: the sidebar calendar stays empty until you run gh auth login."
fi
case "$REPO/" in
"$HOME/Documents/"* | "$HOME/Desktop/"* | "$HOME/Downloads/"*)
  echo "  - This checkout is in a protected folder. macOS will ask once to let"
  echo "    \"T3 Code Frontend Updater\" open it: choose Allow."
  ;;
esac

if grep -qx SOURCE=download "$STATE/config" 2>/dev/null; then
  die "This Mac follows signed releases." "Use t3-frontend update, or build a feature in a separate worktree."
fi
step "Preparing the checkout"
cd "$REPO"
branch=$(git symbolic-ref --short HEAD 2>/dev/null) || die "The checkout isn't on a branch." \
  "git checkout main"
[ -z "$(git status --porcelain)" ] || die "The checkout has uncommitted changes." \
  "Commit or stash them; the updater only builds a clean checkout."
current=$(git remote get-url upstream 2>/dev/null || true)
if [ -z "$current" ]; then
  git remote add upstream "$UPSTREAM"
elif [ "${current%.git}" != "${UPSTREAM%.git}" ]; then
  die "The upstream remote points at $current." "git remote set-url upstream $UPSTREAM"
fi
git fetch --quiet upstream --tags || die "Couldn't fetch release tags from $UPSTREAM."
ok "Release tags from pingdotgg/t3code"
tag="v$version"
git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null ||
  die "There is no release tag $tag for your app (a local or preview build?)." \
    "Install the latest T3 Code (Nightly) from https://t3.codes"
base=$(git describe --tags --abbrev=0 --match 'v*')
if [ "$tag" != "$base" ] && git merge-base --is-ancestor "$tag" "$base"; then
  die "Your T3 Code ($version) is older than this frontend (${base#v})." \
    "Update T3 Code (Nightly) to its latest version, then rerun this script."
fi
ok "Branch $branch, based on $base"

step "Installing the background services"
T3CODE_APP="$APP" T3CODE_NODE_VERSION="$NODE_VERSION" bash "$REPO/scripts/custom-frontend/install.sh" 2>&1 |
  sed 's/^/  /' || die "install.sh failed (see its output above)." \
  "bash -x \"$REPO/scripts/custom-frontend/install.sh\" shows the failing line"

if grep -qx SOURCE=download "$STATE/config"; then
  "$HOME/.local/bin/t3-frontend" update
  exit 0
fi
step "Building the frontend for T3 Code $version (a few minutes the first time)"
echo "  Follow along in another terminal: tail -f \"$LOG\""
# install.sh starts the updater, which may already hold the lock. Then --force returns at
# once and this waits for that run instead.
"$STATE/update.sh" --force || true
for _ in $(seq 1 360); do
  if [ "$(cut -d' ' -f1 "$STATE/built" 2>/dev/null)" = "$tag" ] &&
    [ -f "$STATE/builds/custom/index.html" -o -f "$STATE/frontend/index.html" ]; then
    break
  fi
  if [ "$(cut -d' ' -f1 "$STATE/failed" 2>/dev/null)" = "$tag" ] && [ ! -d "$STATE/update.lock" ]; then
    tail -20 "$LOG" | sed 's/^/    /' >&2
    die "The build failed: $(cut -d' ' -f3- "$STATE/failed")." "See $LOG"
  fi
  sleep 5
done
[ "$(cut -d' ' -f1 "$STATE/built" 2>/dev/null)" = "$tag" ] ||
  die "The build didn't finish within 30 minutes." "See $LOG"
ok "Built $tag"

step "Done. One step left, in the T3 Code app:"
cat <<EOF
  1. Choose View → Use Custom Frontend…
  2. Paste this folder:
       $STATE/frontend
  3. Choose Trust and Use.

  Switch between this frontend and the standard one with ⇧⌘F (or run ~/.local/bin/t3-frontend).
  It rebuilds itself whenever T3 Code updates. Log: $LOG
EOF
