#!/bin/bash
# Keeps this fork's build-folder custom frontend in step with the installed T3 Code app.
#
# install.sh copies this file outside the repo and runs it from launchd whenever the app's
# Info.plist changes, at login and every 10 minutes. It is cheap when nothing changed.
# Only an installed version change or --force starts a build. A dirty checkout defers it.
# Preflight merges without touching the checkout. Preserve custom history and the last build.
# On any failure the previous build stays in place and a notification says what to do.
#
#   update.sh           update if needed
#   update.sh --force   rebuild even if nothing changed, and retry after a failure
set -uo pipefail

STATE="$HOME/Library/Application Support/T3 Code Custom Frontend"
LOG="$HOME/Library/Logs/t3code-custom-frontend.log"
exec >>"$LOG" 2>&1
FORCE=$([ "${1:-}" = "--force" ] && echo 1 || echo 0)
staging=
lock=
trap 'rc=$?; [ -z "${staging:-}" ] || rm -rf "$staging"; [ -z "${lock:-}" ] || [ "$(cat "$lock/pid" 2>/dev/null)" != "$$" ] || rm -rf "$lock"; [ "$FORCE" = 0 ] && exit 0; exit "$rc"' EXIT

CONFLICT_PUSH=
PUBLISH=
# shellcheck source=/dev/null
. "$STATE/config" || exit 1 # REPO, APP, BRANCH, NODE_VERSION, SERVICE_LABEL, CONFLICT_PUSH, PUBLISH

log() { echo "[$(date '+%F %T')] $*"; }
notify() {
  osascript - "$1" "$2" >/dev/null 2>&1 <<'EOF' || true
on run argv
  display notification (item 2 of argv) with title "T3 Code custom frontend" subtitle (item 1 of argv)
end run
EOF
}

lock="$STATE/update.lock"
if ! mkdir "$lock" 2>/dev/null; then
  if kill -0 "$(cat "$lock/pid" 2>/dev/null)" 2>/dev/null; then exit 0; fi
  # A second process may still be writing its PID.
  [ -s "$lock/pid" ] || exit 0
  rm -rf "$lock"
  mkdir "$lock" || exit 0
fi
echo $$ >"$lock/pid"

version=$(defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null) || {
  log "No app at $APP"
  exit 0
}
tag="v$version"
installed="$STATE/frontend"
case "$(cat "$STATE/mode" 2>/dev/null)" in
  standard) installed="$STATE/builds/custom" ;;
esac
NODE_BIN="$HOME/.nvm/versions/node/v$NODE_VERSION/bin/node"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Uploads the packed build for everyone who installed with get.sh. A failed upload keeps the pack,
# and the next run tries again. The commit is pushed first, so its source is public too.
publish_packed() {
  [ -n "$PUBLISH" ] && [ -f "$STATE/publish/latest.json" ] || return 0
  local url slug commit
  url=$(git -C "$REPO" config --get "remote.$PUBLISH.url") || {
    log "Couldn't publish: $REPO has no remote named $PUBLISH"
    return 1
  }
  slug=$(sed -E 's#^(https://github\.com/|git@github\.com:)##; s#\.git$##' <<<"$url")
  commit=$(cut -d' ' -f2 "$STATE/built")
  if git -C "$REPO" push "$PUBLISH" "$commit:refs/heads/$BRANCH" &&
    "$NODE_BIN" "$REPO/apps/web/scripts/custom-frontend/frontendPublish.ts" upload "$STATE/publish" "$slug"; then
    rm -rf "${STATE:?}/publish" "${STATE:?}/publish-failed"
    log "Published $(cat "$STATE/built") to $slug"
  else
    log "Couldn't publish to $slug. Will retry."
    [ -e "$STATE/publish-failed" ] || notify "Couldn't publish the build" "See $LOG. Will retry."
    touch "$STATE/publish-failed"
    return 1
  fi
}

if [ "$FORCE" = 0 ] && [ "$(cut -d' ' -f1 "$STATE/built" 2>/dev/null)" = "$tag" ] &&
  [ -f "$installed/index.html" ]; then
  publish_packed
  exit 0
fi
head=$(git -C "$REPO" rev-parse HEAD 2>/dev/null) || {
  log "Can't read $REPO (allow T3 Code Frontend Updater in System Settings → Privacy & Security → Files & Folders)"
  exit "$FORCE"
}
want="$tag $head"

# The standard copy follows the app even when the fork can't, so ⇧⌘F always reaches a
# frontend that matches the installed version.
SWITCH="$STATE/service/apps/web/scripts/custom-frontend/frontendSwitch.ts"
"$NODE_BIN" "$SWITCH" refresh-standard | grep -q Refreshed && log "Refreshed the standard frontend to $version"

fail() {
  log "FAILED: $1. $2"
  if [ "$FORCE" = 0 ] && [ "$(cat "$STATE/failed" 2>/dev/null)" = "$want $1" ]; then exit 0; fi
  echo "$want $1" >"$STATE/failed"
  notify "$1" "$2"
  # The launchd AppleScript displays an extra error dialog for nonzero exits.
  [ "$FORCE" = 0 ] && exit 0
  exit 1
}

export NVM_DIR="$HOME/.nvm"
# shellcheck source=/dev/null
. "$NVM_DIR/nvm.sh" && nvm use "$NODE_VERSION" >/dev/null || fail "Node $NODE_VERSION missing" "Run: nvm install $NODE_VERSION"
# shellcheck source=/dev/null
. "$HOME/.config/vite-plus/env" || fail "Vite+ missing" "See docs/operations/00_development.md"

cd "$REPO" || fail "Cannot open fork" "Check $REPO"
log "Updating to $tag (HEAD $head)"

[ "$(git symbolic-ref --short HEAD 2>/dev/null)" = "$BRANCH" ] ||
  fail "Fork isn't on $BRANCH" "Check out $BRANCH in $REPO, then run update.sh --force"
clean() {
  [ "$(git symbolic-ref --short HEAD)" = "$BRANCH" ] &&
    [ "$(git rev-parse HEAD)" = "$head" ] &&
    changes=$(git status --porcelain) && [ -z "$changes" ] &&
    [ ! -e "$(git rev-parse --git-path MERGE_HEAD)" ]
}
clean || fail "Update deferred until the fork is clean" "Your edits are safe. The next check retries automatically."

base=$(cat "$STATE/base-tag" 2>/dev/null)
orig_head=$head
conflict_key="$tag $orig_head"
just_merged=0

# With CONFLICT_PUSH set to a remote, the agent resolves the conflict and pushes there. Without it,
# the agent only explains the conflict and asks.
start_conflict_thread() {
  local detail_path=$1
  local prompt=$2
  if [ -n "$CONFLICT_PUSH" ]; then
    prompt="$prompt Resolve it, build it, install it and push $BRANCH to the remote $CONFLICT_PUSH; you have my go-ahead for all of that. Follow $REPO/docs/custom-frontend/updating.md step by step, and $REPO/docs/custom-frontend/design.md for how everything should look: keep my customizations, integrate well with what upstream changed, and make its new features fit my design system. Ask me only if something would be lost."
  else
    prompt="Read-only review. $prompt Explain what changed, recommend how to preserve my customizations and the new features, and ask me before making changes. Do not edit, build or install anything yet."
  fi
  if [ "$(cat "$STATE/conflict-thread" 2>/dev/null)" != "$conflict_key" ]; then
    if t3 thread start --title "Review T3 frontend conflicts for $version" "$HOME/.t3/scratch" "$prompt"; then
      echo "$conflict_key" >"$STATE/conflict-thread"
    else
      fail "Couldn't start conflict review" "See $detail_path. Will retry."
    fi
  fi
}

handle_post_merge_failure() {
  local stage_name=$1
  local detail_path=$2
  local fallback_msg=$3
  if [ "$just_merged" = 1 ]; then
    git update-ref "refs/heads/recovery/failed-merge-$tag-$orig_head" "$head" 2>/dev/null || true
    if clean; then
      git reset --hard "$orig_head" >/dev/null 2>&1 || true
    fi
    head=$orig_head
    want=$conflict_key
    start_conflict_thread "$detail_path" \
      "Merging installed $tag into my custom T3 frontend in $REPO at $orig_head (previous base $base) had no git conflicts, but $stage_name failed. Inspect $detail_path and the saved merge commit at refs/heads/recovery/failed-merge-$tag-$orig_head."
    fail "Frontend conflict with $tag ($stage_name)" "Review the new thread in T3 Code. Your previous build is still installed."
  fi
  fail "$stage_name failed" "$fallback_msg"
}

if ! git rev-parse -q --verify "refs/tags/$tag^{commit}" >/dev/null; then
  git fetch upstream tag "$tag" || fail "Couldn't fetch $tag" "Will retry automatically"
fi
if ! git merge-base --is-ancestor "$tag" HEAD; then
  if [ "$FORCE" = 0 ] && [ "$(cat "$STATE/conflict-thread" 2>/dev/null)" = "$conflict_key" ]; then exit 0; fi
  git update-ref "refs/heads/recovery/$tag-$head" "$head" || fail "Backup failed" "See $LOG"
  # Driver for .gitattributes: the fork's README wins over upstream's edits to its own.
  if ! git -c merge.ours.driver=true merge-tree --write-tree --name-only "$head" "$tag" >"$STATE/merge-report"; then
    start_conflict_thread "$STATE/merge-report" \
      "My custom T3 frontend in $REPO at $head conflicts with installed $tag (previous base $base). Inspect $STATE/merge-report and compare both revisions."
    fail "Frontend conflict with $tag" "Review the new thread in T3 Code. Your previous build is still installed."
  fi
  tree=$(head -1 "$STATE/merge-report")
  merged=$(git commit-tree "$tree" -p "$head" -p "$tag" -m "Merge installed T3 Code $tag") ||
    fail "Merge failed" "See $LOG"
  clean && git merge --ff-only "$merged" || fail "Checkout changed" "Will retry automatically"
  head=$merged
  want="$tag $head"
  just_merged=1
fi

vp i --frozen-lockfile || handle_post_merge_failure "Install" "$LOG" "See $LOG"
node_modules/.bin/effect-tsgo tsrs -p apps/web/tsconfig.json --noEmit >"$STATE/typecheck.log" 2>&1 ||
  handle_post_merge_failure "Frontend typecheck" "$STATE/typecheck.log" "See $STATE/typecheck.log"

staging=$(mktemp -d "$STATE/dist-next.XXXXXX") || fail "Staging failed" "See $LOG"
(cd apps/web && vp build --outDir "$staging" --emptyOutDir) && [ -f "$staging/index.html" ] ||
  handle_post_merge_failure "Build" "$LOG" "Run vp build in $REPO/apps/web to see why"


clean && [ "$(defaults read "$APP/Contents/Info" CFBundleShortVersionString)" = "$version" ] ||
  fail "Source or app changed during build" "Will retry automatically"

# The service runs from a copy outside ~/Documents, so launchd needs no folder access.
mkdir -p "$STATE/service/apps/web/scripts/custom-frontend" "$STATE/service/apps/web/vite"
cp apps/web/scripts/custom-frontend/service.ts apps/web/scripts/custom-frontend/frontendSwitch.ts \
  "$STATE/service/apps/web/scripts/custom-frontend/"
# A new file, then a rename: Bash is still reading the old one.
cp scripts/custom-frontend/update.sh "$STATE/update.sh.next" && chmod 755 "$STATE/update.sh.next" &&
  mv "$STATE/update.sh.next" "$STATE/update.sh"
cp apps/web/vite/githubContributionsData.ts "$STATE/service/apps/web/vite/"
launchctl kickstart -k "gui/$(id -u)/$SERVICE_LABEL" 2>/dev/null

if [ -n "$PUBLISH" ]; then
  # pack writes latest.json last, so a pack that failed is never uploaded.
  "$NODE_BIN" apps/web/scripts/custom-frontend/frontendPublish.ts pack "$staging" "$STATE/publish" "$version" "$head" || {
    log "Couldn't pack the build, so it stays unpublished"
    notify "Couldn't pack the build" "It works here but isn't published. See $LOG"
  }
fi

# The build moves straight into place: no copy stays in the repo, and none touches ~/Documents.
"$NODE_BIN" "$SWITCH" install-custom "$staging" --move || fail "Couldn't install the build" "See $LOG"

echo "$tag" >"$STATE/base-tag"
echo "$want" >"$STATE/built"
rm -f "$STATE/failed" "$STATE/conflict-thread"
log "Built $tag"
publish_packed
[ "$base" != "$tag" ] && notify "Updated to $version" "Your custom frontend now matches the app"
exit 0
