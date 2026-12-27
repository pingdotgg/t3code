#!/bin/bash
# Keeps this fork's build-folder custom frontend in step with the installed T3 Code app.
#
# install.sh copies this file outside the repo and runs it from launchd whenever the app's
# Info.plist changes, at login and every 10 minutes. It is cheap when nothing changed.
# Only an installed version change or --force starts a build. A dirty checkout defers it.
# Preflight merges without touching the checkout. Preserve custom history and the last build.
# With CONFLICT_PUSH set, --publish has GitHub publish each new Nightly, and starts a chat for one that
# GitHub can't merge into the public release.
# On any failure the previous build stays in place and a notification says what to do.
#
#   update.sh           update if needed
#   update.sh --force   rebuild even if nothing changed, and retry after a failure
set -uo pipefail

STATE="$HOME/Library/Application Support/T3 Code Custom Frontend"
LOG="$HOME/Library/Logs/t3code-custom-frontend.log"
exec >>"$LOG" 2>&1
# Holding a modifier at launch can strand the applet on its startup dialog before Bash runs.
if [ "${1:-}" = --watchdog ]; then
  for task in update prepare publish; do
    job="gui/$(id -u)/local.t3code.custom-frontend.$task"
    pid=$(launchctl print "$job" 2>/dev/null | awk '$1=="pid" && $2=="=" {print $3; exit}')
    marker="$STATE/$task.starting"
    if [ -z "$pid" ] || [ "$(cat "$STATE/$task.started" 2>/dev/null)" = "$pid" ]; then
      rm -f "$marker"
    elif [ "$(cat "$marker" 2>/dev/null)" = "$pid" ]; then
      echo "Restarting stalled $task launcher"
      launchctl kickstart -k "$job"
      rm -f "$marker"
    else
      echo "$pid" >"$marker"
    fi
  done
  exit 0
fi
case "${BETTER_T3_TASK:-}" in
  update|prepare|publish)
    echo "$PPID" >"$STATE/$BETTER_T3_TASK.started"
    set -- "--$BETTER_T3_TASK"
    ;;
esac
FORCE=$([ "${1:-}" = "--force" ] && echo 1 || echo 0)
staging=
lock=
trap 'rc=$?; [ -z "${staging:-}" ] || rm -rf "$staging"; [ -z "${lock:-}" ] || [ "$(cat "$lock/pid" 2>/dev/null)" != "$$" ] || rm -rf "$lock"; [ "$FORCE" = 0 ] && exit 0; exit "$rc"' EXIT

CONFLICT_PUSH=
RELEASE_REMOTE=
# shellcheck source=/dev/null
. "$STATE/config" || exit 1 # REPO, APP, BRANCH, NODE_VERSION, SERVICE_LABEL, CONFLICT_PUSH, RELEASE_REMOTE

log() { echo "[$(date '+%F %T')] $*"; }
notify() {
  osascript - "$1" "$2" >/dev/null 2>&1 <<'EOF' || true
on run argv
  display notification (item 2 of argv) with title "T3 Code custom frontend" subtitle (item 1 of argv)
end run
EOF
}

case "${1:-}" in
  --publish) lock="$STATE/publish.lock" ;;
  --prepare) lock="$STATE/prepare.lock" ;;
  *) lock="$STATE/update.lock" ;;
esac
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

# Only the remote main tip and the installed upstream tag can enter a public build.
publish_release() (
  set -e
  set +u
  cd "$REPO"
  remote=$RELEASE_REMOTE
  url=$(git remote get-url "$remote")
  slug=$(sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##' <<<"$url")
  [[ "$slug" =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ ]] || exit 1
  git fetch --no-tags "$remote" "+refs/heads/main:refs/better-t3/public"
  base=$(git rev-parse refs/better-t3/public)
  git fetch --no-tags upstream "+refs/tags/$tag:refs/better-t3/installed"
  target=$(git rev-parse 'refs/better-t3/installed^{commit}')
  candidate=$base
  if ! git merge-base --is-ancestor "$target" "$base"; then
    git -c merge.ours.driver=true merge-tree --write-tree "$base" "$target" >"$STATE/release-merge.log"
    candidate=$(git commit-tree "$(head -1 "$STATE/release-merge.log")" -p "$base" -p "$target" -m "Merge installed T3 Code $tag into release")
  fi
  export NVM_DIR="$HOME/.nvm"
  . "$NVM_DIR/nvm.sh"
  nvm use "$NODE_VERSION"
  . "$HOME/.config/vite-plus/env"
  work=$(mktemp -d "$REPO-release-build.XXXXXX")
  trap 'cd "$REPO"; git worktree remove "$work/source"; rm -rf "${work:?}/dist" "$work/pack"; rmdir "$work"' EXIT
  git worktree add --detach "$work/source" "$candidate"
  cd "$work/source"
  vp i --frozen-lockfile
  # Catalog drift and unused exports predate the release branch. Still report both.
  report="$STATE/release-check.log"
  if ! vp run check:changed "$base" --concurrency 1 --compact >"$report" 2>&1; then
    cat "$report"
    awk '
      /^check:changed summary/ { summary=1; next }
      summary && /^  FAIL  (knip|i18n)  / { known=1; next }
      summary && /^  (FAIL|TIMEOUT)  / { failed=1 }
      summary && /^  pass  check  / { checked=1 }
      END { exit !(known && checked && !failed) }
    ' "$report"
  fi
  node_modules/.bin/effect-tsgo tsrs -p apps/web/tsconfig.json --noEmit
  node --test apps/web/scripts/custom-frontend/frontendDownload.test.ts
  (cd apps/web && vp build --outDir "$work/dist")
  test -s "$work/dist/index.html"
  test -z "$(git status --porcelain)"
  test "$(git rev-parse HEAD)" = "$candidate"
  publisher=apps/web/scripts/custom-frontend/frontendPublish.ts
  node "$publisher" pack "$work/dist" "$work/pack" "$version" "$candidate"
  test "$(defaults read "$APP/Contents/Info" CFBundleShortVersionString)" = "$version"
  git push "$remote" "$candidate:refs/heads/main"
  node "$publisher" upload "$work/pack" "$slug"
  echo "$tag" >>"$STATE/release-published"
  rm -f "$STATE/release-failed"
  log "Published $candidate for $tag"
)

# Stage a pending Nightly from a detached checkout. Only reuse the exact merged tree.
prepare_pending() (
  set -e
  set +u
  pending="$HOME/Library/Caches/t3code-updater/pending"
  archive=$(plutil -extract fileName raw -o - "$pending/update-info.json" 2>/dev/null) || exit 0
  [[ "$archive" =~ ^T3-Code-([0-9.]+-nightly\.[0-9]+\.[0-9]+)-(arm64|x64)\.zip$ ]] || exit 0
  next="v${BASH_REMATCH[1]}"
  [ "$next" != "$tag" ] && [ -s "$pending/$archive" ] || exit 0
  cd "$REPO"
  [ "$(git symbolic-ref --short HEAD)" = "$BRANCH" ] || exit 0
  [ -z "$(git status --porcelain)" ] || exit 0
  base=$(git rev-parse HEAD)
  if [ -s "$STATE/prepared/index.html" ] && [ "$(cat "$STATE/prepared-for")" = "$next $base" ]; then exit 0; fi
  git fetch --no-tags upstream "refs/tags/$next:refs/tags/$next"
  candidate=$base
  if ! git merge-base --is-ancestor "$next" "$base"; then
    source=$next
    if fetch_release; then source=$(tag=$next merge_source "$base"); fi
    tree=$(git -c merge.ours.driver=true merge-tree --write-tree "$base" "$source")
    candidate=$(git commit-tree "$tree" -p "$base" -p "$source" -m "Merge installed T3 Code $next")
  fi
  export NVM_DIR="$HOME/.nvm"
  . "$NVM_DIR/nvm.sh"
  nvm use "$NODE_VERSION"
  . "$HOME/.config/vite-plus/env"
  work=$(mktemp -d "$REPO-prepare.XXXXXX")
  trap 'cd "$REPO"; git worktree remove "$work/source"; rm -rf "${work:?}/dist"; rmdir "$work"' EXIT
  git worktree add --detach "$work/source" "$candidate"
  cd "$work/source"
  vp i --frozen-lockfile
  node_modules/.bin/effect-tsgo tsrs -p apps/web/tsconfig.json --noEmit
  (cd apps/web && vp build --outDir "$work/dist")
  test -s "$work/dist/index.html"
  test -z "$(git status --porcelain)"
  [ "$(defaults read "$APP/Contents/Info" CFBundleShortVersionString)" = "$version" ] || exit 0
  git update-ref refs/better-t3/prepared "$candidate"
  rm -f "$STATE/prepared-for"
  rm -rf "${STATE:?}/prepared"
  mv "$work/dist" "$STATE/prepared"
  echo "$next $base" >"$STATE/prepared-for"
  log "Prepared $next"
)

# The public release as it is on GitHub. Fails where the remote has none.
fetch_release() {
  [ -n "$CONFLICT_PUSH" ] &&
    git fetch --quiet --no-tags "$CONFLICT_PUSH" "+refs/heads/main:refs/better-t3/public" "+refs/heads/main:refs/remotes/$CONFLICT_PUSH/main"
}

conflicts() { # base, upstream commit
  git merge-base --is-ancestor "$2" "$1" && return 1
  git -c merge.ours.driver=true merge-tree --write-tree "$1" "$2" >/dev/null
  [ "$?" = 1 ]
}

# "tag release-commit" of the last chat that was asked to fix the public release. While it is recent,
# nothing starts a second one for the same commit.
release_chat_active() { # release commit
  [ "$(cut -d' ' -f2 "$STATE/release-thread" 2>/dev/null)" = "$1" ] &&
    [ -n "$(find "$STATE/release-thread" -mmin -360)" ]
}

# GitHub publishes Nightlies that merge cleanly. This starts it, because GitHub's own schedule runs
# hours late. A chat here fixes `main` for the others, and GitHub then publishes that. People run the newest Nightly, so this doesn't wait for the installed app.
review_release() {
  local newest public slug latest failures reason changes
  cd "$REPO" && fetch_release || return 0
  public=$(git rev-parse refs/better-t3/public)
  if [ "${SOURCE:-}" = download ] && [ "$(git symbolic-ref --short -q HEAD)" = main ] &&
    [ "$(git rev-parse HEAD)" != "$public" ] && git merge-base --is-ancestor HEAD "$public" &&
    changes=$(git status --porcelain) && [ -z "$changes" ] && [ ! -e "$(git rev-parse --git-path MERGE_HEAD)" ]; then
    git merge --ff-only "$public" || log "Left the local checkout unchanged"
  fi
  newest=$(gh api 'repos/pingdotgg/t3code/releases?per_page=50' --jq '[.[] | select(.draft == false and (.tag_name | test("^v[0-9.]+-nightly[.][0-9]+[.][0-9]+$")) and any(.assets[]; .name | startswith("T3-Code-") and endswith("-arm64.zip")))][0].tag_name')
  [[ "$newest" =~ ^v[0-9.]+-nightly\.[0-9]+\.[0-9]+$ ]] || return 0
  [ "$(cat "$STATE/release-thread" 2>/dev/null)" != "$newest $public" ] || return 0
  release_chat_active "$public" && return 0
  git rev-parse -q --verify "refs/tags/$newest^{commit}" >/dev/null ||
    git fetch --quiet --no-tags upstream "refs/tags/$newest:refs/tags/$newest" || return 0
  if conflicts "$public" "$newest"; then
    reason="It conflicts with the public release"
  else
    slug=$(git remote get-url "$CONFLICT_PUSH" | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')
    failures=$(gh api "repos/$slug/commits/$public/statuses?per_page=100" --jq "[.[] | select(.context == \"better-t3/${newest#v}\")] | length")
    [[ "$failures" =~ ^[0-9]+$ ]] || return 0
    if [ "$failures" -lt 3 ]; then
      latest=$(gh api "repos/$slug/releases/latest" --jq .tag_name) || return 0
      [ "$latest" != "better-t3-${newest#v}" ] || return 0
      # A run takes about 5 minutes. Without a result by then, start another.
      if [ "$(cat "$STATE/release-started" 2>/dev/null)" != "$newest $public $failures" ] ||
        [ -z "$(find "$STATE/release-started" -mmin -30)" ]; then
        gh workflow run better-t3.yml -R "$slug" --ref main -f publish=true || return 0
        echo "$newest $public $failures" >"$STATE/release-started"
        log "Asked GitHub to publish $newest"
      fi
      return 0
    fi
    reason="It merges cleanly, but GitHub failed to build or publish it three times (see the runs of better-t3.yml)"
  fi
  if t3 thread start --title "Better T3 update ${newest#v}" "$HOME/.t3/scratch" \
    "T3 Code $newest is out. $reason (branch main on the remote $CONFLICT_PUSH of $REPO, at $public). Fix the public release and push it to main on $CONFLICT_PUSH; you have my go-ahead for that, and GitHub then publishes it. Follow the section 'Fix the public release' in $REPO/docs/custom-frontend/updating.md step by step, and $REPO/docs/custom-frontend/design.md for how everything should look. Do not merge feature branches. Check the remote again before building to avoid duplicate work. Ask me only if something would be lost. This chat is my record of the update, so end it with the report that guide describes."; then
    echo "$newest $public" >"$STATE/release-thread"
    log "Started a chat to fix the public release for $newest"
    notify "T3 Code ${newest#v} needs a fix" "A chat in T3 Code is updating Better T3."
  else
    log "Couldn't start a chat for $newest. Will retry"
  fi
}

# The public release as it was right after it took in $tag, with that merge's fixes, or $tag itself.
# Later Nightlies in it would not match the installed app.
merge_source() {
  local target source commit parent
  target=$(git rev-parse "$tag^{commit}")
  source=$(git rev-parse -q --verify refs/better-t3/public) || { echo "$tag"; return; }
  for commit in $(git rev-list --first-parent "$1..$source"); do
    parent=$(git rev-parse -q --verify "$commit^2") || continue
    if [ "$parent" = "$target" ]; then echo "$source"; return; fi
    # Only upstream's own commits lack this fork's docs.
    git cat-file -e "$parent:docs/custom-frontend/updating.md" 2>/dev/null || source=$(git rev-parse "$commit^1")
  done
  echo "$tag"
}

# The signed-build service handles downloads and prefetching independently of the checkout.
if [ "${SOURCE:-}" = download ] && [ "${1:-}" != --publish ]; then
  if [ "$FORCE" = 1 ]; then
    echo "Use t3-frontend update for signed builds." >&2
    exit 1
  fi
  exit 0
fi
if [ "${1:-}" = --prepare ]; then
  prepare_pending
  exit $?
fi
if [ "${1:-}" = --publish ]; then
  if [ -z "${RELEASE_REMOTE:-}" ]; then
    review_release
    exit 0
  fi
  grep -Fqx "$tag" "$STATE/release-published" 2>/dev/null && exit 0
  # Give the personal build priority, including when both jobs wake on the same rename.
  for ((attempt=0; attempt<60; attempt++)); do
    [ "$(cut -d' ' -f1 "$STATE/built" 2>/dev/null)" = "$tag" ] && break
    sleep 2
  done
  [ "$(cat "$STATE/standard-version" 2>/dev/null)" = "$version" ] || exit 0
  # A conditional call would disable errexit throughout the publisher.
  publish_release
  if [ "$?" != 0 ]; then
    log "Release failed for $tag"
    [ "$(cat "$STATE/release-failed" 2>/dev/null)" = "$tag" ] || notify "Better T3 release paused" "See $LOG"
    echo "$tag" >"$STATE/release-failed"
  fi
  exit 0
fi

if [ "$FORCE" = 0 ] && [ "$(cut -d' ' -f1 "$STATE/built" 2>/dev/null)" = "$tag" ] &&
  [ -f "$installed/index.html" ]; then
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
  if [ -n "$CONFLICT_PUSH" ] && [ "$BRANCH" != main ]; then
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
prepared=$(git rev-parse --verify refs/better-t3/prepared 2>/dev/null || true)
if [ "$FORCE" = 0 ] && [ -n "$prepared" ] && [ -s "$STATE/prepared/index.html" ] &&
  [ "$(cat "$STATE/prepared-for" 2>/dev/null)" = "$tag $head" ] &&
  git merge-base --is-ancestor "$tag" "$prepared" && git merge-base --is-ancestor "$head" "$prepared"; then
  clean && git merge --ff-only "$prepared" || fail "Checkout changed" "Will retry automatically"
  head=$prepared
  want="$tag $head"
  staging=$(mktemp -d "$STATE/dist-next.XXXXXX") || fail "Staging failed" "See $LOG"
  rmdir "$staging" && mv "$STATE/prepared" "$staging" || fail "Staging failed" "See $LOG"
  rm -f "$STATE/prepared-for"
else
if ! git merge-base --is-ancestor "$tag" HEAD; then
  if [ "$FORCE" = 0 ] && [ "$(cat "$STATE/conflict-thread" 2>/dev/null)" = "$conflict_key" ]; then exit 0; fi
  git update-ref "refs/heads/recovery/$tag-$head" "$head" || fail "Backup failed" "See $LOG"
  source=$tag
  if fetch_release; then source=$(merge_source "$head"); fi
  # Driver for .gitattributes: the fork's README wins over upstream's edits to its own.
  if ! git -c merge.ours.driver=true merge-tree --write-tree --name-only "$head" "$source" >"$STATE/merge-report"; then
    # Fixed once, in public: this build then takes the fix from there.
    public=$(git rev-parse -q --verify refs/better-t3/public)
    if [ -n "$CONFLICT_PUSH" ] && [ -z "$RELEASE_REMOTE" ] && [ -n "$public" ] && conflicts "$public" "$tag" &&
      { release_chat_active "$public" || [ "$(cut -d' ' -f2 "$STATE/release-thread" 2>/dev/null)" != "$public" ]; }; then
      fail "Waiting for the fix for $tag" "A chat in T3 Code is updating Better T3. Your previous build is still installed."
    fi
    start_conflict_thread "$STATE/merge-report" \
      "My custom T3 frontend in $REPO at $head conflicts with installed $tag (previous base $base; merging $source). Inspect $STATE/merge-report and compare both revisions."
    fail "Frontend conflict with $tag" "Review the new thread in T3 Code. Your previous build is still installed."
  fi
  tree=$(head -1 "$STATE/merge-report")
  merged=$(git commit-tree "$tree" -p "$head" -p "$source" -m "Merge installed T3 Code $tag") ||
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

fi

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

# The build moves straight into place: no copy stays in the repo, and none touches ~/Documents.
"$NODE_BIN" "$SWITCH" install-custom "$staging" --move || fail "Couldn't install the build" "See $LOG"

echo "$tag" >"$STATE/base-tag"
echo "$want" >"$STATE/built"
rm -f "$STATE/failed" "$STATE/conflict-thread"
log "Built $tag"
[ "$base" != "$tag" ] && notify "Updated to $version" "Your custom frontend now matches the app"
exit 0
