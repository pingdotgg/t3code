#!/usr/bin/env bash
# Rebuilds L3 Code on a newer upstream T3 Code commit. See scripts/sync/SYNC.md.
# Bash 3.2 compatible (macOS): no mapfile, no associative arrays.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/sync/sync-upstream.sh [gate|fold|sync] [options]

Commands:
  gate   Rebuild the stack on its own base (codemod + l3/stack) and require the
         result to match the main ref, except derived and gate-excluded paths.
  fold   Run the gate assembly, then commit main's version of every differing
         path on top of the stack. Prints the commit and the push command.
  sync   (default) gate, then rebuild the stack on the upstream ref as branch
         sync/upstream-<date>, check domains, regenerate the lockfile and i18n
         catalogs, run checks, and write a report.

Options:
  --upstream <ref>      upstream ref (default upstream/main)
  --main <ref>          L3 main ref (default origin/main)
  --stack <ref>         patch stack ref (default origin/l3/stack)
  --codemod-from <ref>  take scripts/rebrand from this ref (default: the stack ref)
  --skip-checks         sync: skip typecheck, tests and the desktop build
  --no-fetch            do not fetch origin and upstream
  --report <file>       sync: report path (default <git dir>/sync-report.md)
  --date <YYYYMMDD>     sync: branch date (default today, UTC)
  -h, --help            show this help

Environment:
  SYNC_PNPM          install command (default: vp env exec with the pinned node and pnpm,
                     then pnpm install --no-frozen-lockfile)
  SYNC_HEAVY_LOCK    lock file serialising heavy steps (default /tmp/l3-heavy.lock)
EOF
}

CODEMOD_SUBJECT="chore(sync): apply the L3 rebrand codemod"
DOMAINS='t3\.codes|t3coderelay|t3tools\.com|t3\.sh|t3\.gg|pinglabs|clerk|posthog|phc_|axiom\.co|u\.expo\.dev|registry\.npmjs\.org/t3|pingdotgg'
DERIVED_EXCLUDES=(
  ':(exclude)pnpm-lock.yaml'
  ':(exclude)apps/web/src/i18n/translations/*.json'
  ':(exclude)apps/mobile/src/i18n/translations/*.json'
  ':(exclude)apps/desktop/src/i18n/translations/*.json'
)

command_name=sync
case "${1:-}" in
  gate | fold | sync)
    command_name=$1
    shift
    ;;
esac

upstream_ref=upstream/main
main_ref=origin/main
stack_ref=origin/l3/stack
codemod_from=""
skip_checks=0
fetch=1
report=""
date_stamp=$(date -u +%Y%m%d)

need_value() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    echo "sync-upstream: $1 needs a value" >&2
    exit 64
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --upstream) need_value "$@"; upstream_ref=$2; shift 2 ;;
    --main) need_value "$@"; main_ref=$2; shift 2 ;;
    --stack) need_value "$@"; stack_ref=$2; shift 2 ;;
    --codemod-from) need_value "$@"; codemod_from=$2; shift 2 ;;
    --skip-checks) skip_checks=1; shift ;;
    --no-fetch) fetch=0; shift ;;
    --report) need_value "$@"; report=$2; shift 2 ;;
    --date) need_value "$@"; date_stamp=$2; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "sync-upstream: unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
done

if [[ ! "$date_stamp" =~ ^[0-9]{8}$ ]]; then
  echo "sync-upstream: --date must be YYYYMMDD" >&2
  exit 64
fi

repo=$(git rev-parse --show-toplevel)
cd "$repo"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "sync-upstream: the working tree has uncommitted changes; commit or set them aside first." >&2
  exit 1
fi
[[ -n "$report" ]] || report="$(git rev-parse --path-format=absolute --git-common-dir)/sync-report.md"

if [[ $fetch -eq 1 ]]; then
  git fetch --quiet origin
  git fetch --quiet upstream
fi

resolve() {
  git rev-parse --verify --quiet "$1^{commit}" || {
    echo "sync-upstream: unknown ref $1" >&2
    exit 1
  }
}
upstream_sha=$(resolve "$upstream_ref")
main_sha=$(resolve "$main_ref")
stack_sha=$(resolve "$stack_ref")
stack_base=$(git merge-base "$stack_sha" "$upstream_sha")

# The codemod commit is the first commit after the stack base; the rest is the patch stack.
first_parent=$(git rev-list --reverse --first-parent "$stack_base..$stack_sha")
codemod_commit=${first_parent%%$'\n'*}
if [[ -z "$codemod_commit" ]] ||
  [[ "$(git log -1 --format=%s "$codemod_commit")" != "$CODEMOD_SUBJECT"* ]]; then
  echo "sync-upstream: the first commit of $stack_ref after $stack_base is not a codemod commit" >&2
  echo "  expected a subject starting \"$CODEMOD_SUBJECT\"" >&2
  exit 1
fi
if [[ -n "$(git rev-list --merges "$codemod_commit..$stack_sha")" ]]; then
  echo "sync-upstream: $stack_ref has merge commits after the codemod commit; keep the stack linear." >&2
  exit 1
fi
stack_commits=$(git rev-list --reverse "$codemod_commit..$stack_sha")

work=$(mktemp -d "${TMPDIR:-/tmp}/l3-sync.XXXXXX")
worktrees=""
created_branch=""
keep_branch=""
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  local path
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    git -C "$repo" worktree remove --force "$path" >/dev/null 2>&1 || rm -rf "$path"
  done <<<"$worktrees"
  git -C "$repo" worktree prune
  if [[ -n "$created_branch" && "$keep_branch" != 1 ]]; then
    git -C "$repo" branch -D "$created_branch" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

# Run git in a temp worktree without the user's hooks or rerere, so nothing resolves or rewrites silently.
wgit() {
  local tree=$1
  shift
  git -C "$tree" -c core.hooksPath=/dev/null -c rerere.enabled=false "$@"
}

# new_worktree <name> <commit> [git worktree add options]: sets new_path. Beside the checkout, not in /tmp.
new_path=""
new_worktree() {
  local name=$1 commit=$2
  shift 2
  new_path="$(dirname "$repo")/$(basename "$repo").sync-$$-$name"
  git worktree add --quiet "$@" "$new_path" "$commit"
  worktrees="$worktrees$new_path"$'\n'
}

codemod_source=${codemod_from:-$stack_ref}
mkdir -p "$work/rebrand"
for file in l3-codemod.ts rules.json allowlist.txt; do
  if ! git show "$codemod_source:scripts/rebrand/$file" >"$work/rebrand/$file" 2>/dev/null; then
    echo "sync-upstream: $codemod_source has no scripts/rebrand/$file; pass --codemod-from <ref>" >&2
    exit 1
  fi
done

run_codemod() {
  local tree=$1 upstream_short=$2
  if [[ -e "$tree/scripts/rebrand" ]]; then
    echo "sync-upstream: $tree already has scripts/rebrand; refusing to overwrite it" >&2
    exit 1
  fi
  mkdir -p "$tree/scripts/rebrand"
  cp "$work/rebrand/"* "$tree/scripts/rebrand/"
  echo "Running the codemod on upstream $upstream_short..."
  if ! (cd "$tree" && node scripts/rebrand/l3-codemod.ts --allow-domains 2>"$work/codemod.log"); then
    cat "$work/codemod.log" >&2
    exit 1
  fi
  rm -rf "$tree/scripts/rebrand"
  wgit "$tree" add -A
  wgit "$tree" commit --quiet --no-verify -m "$CODEMOD_SUBJECT to upstream $upstream_short"
}

auto_resolved=""
dropped=""
conflict_commit=""
conflict_paths=""
pick_status=0
# pick_stack <tree> <allow UD>: cherry-pick the stack. Sets pick_status 2 on a conflict it may not resolve.
# Results go through globals, never the return code, so errexit stays on inside.
pick_stack() {
  local tree=$1 allow_ud=$2 commit entry code path unresolved
  for commit in $stack_commits; do
    if wgit "$tree" cherry-pick "$commit" >"$work/pick.log" 2>&1; then
      continue
    fi
    if ! wgit "$tree" rev-parse --quiet --verify CHERRY_PICK_HEAD >/dev/null; then
      cat "$work/pick.log" >&2
      exit 1
    fi
    unresolved=""
    while IFS= read -r -d '' entry; do
      code=${entry:0:2}
      path=${entry:3}
      case "$code" in
        DD | AU | UD | UA | DU | AA | UU) ;;
        *) continue ;;
      esac
      if [[ "$code" == UD && "$allow_ud" == 1 ]]; then
        GIT_LITERAL_PATHSPECS=1 wgit "$tree" rm --quiet -- "$path"
        auto_resolved="$auto_resolved- \`$path\`: deleted by stack commit $(git log -1 --format='%h %s' "$commit"), modified upstream; kept deleted"$'\n'
      else
        unresolved="$unresolved  $code $path"$'\n'
      fi
    done < <(wgit "$tree" status --porcelain=v1 -z --no-renames --untracked-files=no)
    if [[ -n "$unresolved" ]]; then
      wgit "$tree" cherry-pick --abort
      echo "sync-upstream: stack commit $(git log -1 --format='%h %s' "$commit") conflicts:" >&2
      printf '%s' "$unresolved" >&2
      conflict_commit=$commit
      conflict_paths=$unresolved
      pick_status=2
      return 0
    fi
    if wgit "$tree" diff --cached --quiet HEAD; then
      wgit "$tree" cherry-pick --skip
      dropped="$dropped- $(git log -1 --format='%h %s' "$commit")"$'\n'
    else
      GIT_EDITOR=true wgit "$tree" cherry-pick --continue >/dev/null
    fi
  done
  pick_status=0
}

# gate-exclude.txt comes from the main ref: one pathspec per line, # comments.
excludes=("${DERIVED_EXCLUDES[@]}")
while IFS= read -r line; do
  line=${line%%#*}
  line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [[ -n "$line" ]] && excludes+=(":(exclude)$line")
done < <(git show "$main_sha:scripts/sync/gate-exclude.txt" 2>/dev/null || true)

gate_tree=""
gate_diff=""
gate_status=0
# Assemble codemod + stack on the stack base and diff it against main. Sets gate_status 0, 1 or 2.
run_gate() {
  new_worktree gate "$stack_base" --detach
  gate_tree=$new_path
  run_codemod "$gate_tree" "$(git rev-parse --short "$stack_base")"
  echo "Picking $(printf '%s\n' "$stack_commits" | grep -c . || true) stack commits onto the stack base..."
  pick_stack "$gate_tree" 0
  if [[ $pick_status -ne 0 ]]; then
    echo "sync-upstream: the stack does not apply to its own base; fix l3/stack." >&2
    gate_status=$pick_status
    return 0
  fi
  gate_diff=$(git -C "$gate_tree" diff --name-status --no-renames HEAD "$main_sha" -- . "${excludes[@]}")
  if [[ -n "$gate_diff" ]]; then
    echo "Tree-match gate FAILED: codemod + $stack_ref differs from $main_ref in these paths:" >&2
    printf '%s\n' "$gate_diff" >&2
    echo "$(printf '%s\n' "$gate_diff" | grep -c .) paths differ (A: only on main, D: only in the stack, M: different)." >&2
    echo "Fold them into l3/stack: scripts/sync/sync-upstream.sh fold, or list intentional drops in scripts/sync/gate-exclude.txt." >&2
    gate_status=1
    return 0
  fi
  echo "Tree-match gate passed: codemod + $stack_ref reproduces $main_ref."
  gate_status=0
}

if [[ "$command_name" == gate ]]; then
  run_gate
  exit "$gate_status"
fi

if [[ "$command_name" == fold ]]; then
  run_gate
  if [[ $gate_status -eq 0 ]]; then
    echo "Nothing to fold." >&2
    exit 1
  fi
  [[ $gate_status -eq 1 ]] || exit "$gate_status"
  assembled_tree=$(git -C "$gate_tree" rev-parse 'HEAD^{tree}')
  git -C "$gate_tree" diff -z --name-status --no-renames HEAD "$main_sha" -- . "${excludes[@]}" |
    while IFS= read -r -d '' code && IFS= read -r -d '' path; do
      if [[ "$code" == D ]]; then
        GIT_LITERAL_PATHSPECS=1 wgit "$gate_tree" rm --quiet -- "$path"
      else
        GIT_LITERAL_PATHSPECS=1 wgit "$gate_tree" checkout "$main_sha" -- "$path"
      fi
    done
  folded_tree=$(wgit "$gate_tree" write-tree)
  main_short=$(git rev-parse --short "$main_sha")
  branch=${stack_ref#origin/}
  if [[ "$assembled_tree" == "$(git rev-parse "$stack_sha^{tree}")" ]]; then
    parent=$stack_sha
    push="git push origin <sha>:refs/heads/$branch"
  else
    # The fresh codemod output differs from the committed one (rules changed): the fold sits on the rebuilt stack.
    parent=$(git -C "$gate_tree" rev-parse HEAD)
    push="git push origin <sha>:refs/heads/$branch --force-with-lease=$branch:$stack_sha"
    echo "Note: the codemod output changed since $stack_ref was built, so the codemod commit was rebuilt."
  fi
  folded=$(git commit-tree "$folded_tree" -p "$parent" -m "chore(sync): fold $main_short into the stack")
  echo "Fold commit: $folded"
  echo "Push it with: ${push/<sha>/$folded}"
  exit 0
fi

# sync
upstream_short=$(git rev-parse --short "$upstream_sha")
sync_branch="sync/upstream-$date_stamp"
upstream_count=$(git rev-list --count "$stack_base..$upstream_sha")
tree_match="not run"
picks="not run"
domain_check="not run"
typecheck="not run"
tests="not run"
desktop_build="not run"
derive="not run"
stack_tip=""
domain_hits=""
check_logs=""
leftover=""

write_report() {
  local dir
  dir=$(dirname "$report")
  mkdir -p "$dir"
  {
    echo "# Upstream sync $date_stamp"
    echo
    echo "- Upstream: \`$upstream_sha\` ($upstream_count commits since the stack base \`$(git rev-parse --short "$stack_base")\`)"
    echo "- Branch: \`$sync_branch\`"
    if [[ -n "$stack_tip" ]]; then
      echo "- New stack tip: \`$stack_tip\`. After this PR merges, move l3/stack there:"
      echo
      echo "  \`\`\`sh"
      echo "  git push origin $stack_tip:refs/heads/l3/stack --force-with-lease=l3/stack:$stack_sha"
      echo "  \`\`\`"
    fi
    echo
    echo "## Gates"
    echo
    echo "| Gate | Result |"
    echo "| --- | --- |"
    echo "| Tree match (stack reproduces main) | $tree_match |"
    echo "| Stack applies to upstream | $picks |"
    echo "| Domain check | $domain_check |"
    echo "| Lockfile and i18n catalogs | $derive |"
    echo "| Typecheck | $typecheck |"
    echo "| Tests | $tests |"
    echo "| Desktop build | $desktop_build |"
    echo
    echo "## Auto-resolved conflicts"
    echo
    if [[ -n "$auto_resolved" ]]; then printf '%s' "$auto_resolved"; else echo "None."; fi
    if [[ -n "$dropped" ]]; then
      echo
      echo "## Stack commits dropped as already upstream"
      echo
      printf '%s' "$dropped"
    fi
    if [[ -n "$conflict_commit" ]]; then
      echo
      echo "## Conflict"
      echo
      echo "Stack commit \`$(git log -1 --format='%h %s' "$conflict_commit")\` does not apply:"
      echo
      echo '```'
      printf '%s' "$conflict_paths"
      echo '```'
    fi
    if [[ -n "$gate_diff" ]]; then
      echo
      echo "## Paths main has that the stack does not reproduce"
      echo
      echo '```'
      printf '%s\n' "$gate_diff"
      echo '```'
    fi
    if [[ -n "$domain_hits" ]]; then
      echo
      echo "## T3 domains left after the stack"
      echo
      echo '```'
      printf '%s\n' "$domain_hits"
      echo '```'
    fi
    if [[ -n "$leftover" ]]; then
      echo
      echo "## Uncommitted changes left after install (not in the PR)"
      echo
      echo '```'
      printf '%s\n' "$leftover"
      echo '```'
    fi
    [[ -z "$check_logs" ]] || printf '\n%s' "$check_logs"
  } >"$report"
  echo "Report: $report"
}

finish() {
  write_report
  exit "$1"
}

if git show-ref --verify --quiet "refs/heads/$sync_branch"; then
  echo "sync-upstream: branch $sync_branch already exists; delete it or pass --date" >&2
  exit 1
fi
run_gate
if [[ $gate_status -ne 0 ]]; then
  tree_match=fail
  finish "$gate_status"
fi
tree_match=pass

new_worktree sync "$upstream_sha" -b "$sync_branch"
tree=$new_path
created_branch=$sync_branch
run_codemod "$tree" "$upstream_short"
new_codemod_commit=$(git -C "$tree" rev-parse HEAD)
echo "Picking the stack onto upstream $upstream_short..."
pick_stack "$tree" 1
if [[ $pick_status -ne 0 ]]; then
  picks=fail
  finish "$pick_status"
fi
picks=pass
stack_tip=$(git -C "$tree" rev-parse HEAD)

domain_hits=$(cd "$tree" && { git grep -nIE "$DOMAINS" -- . ':!.repos' ':!pnpm-lock.yaml' ':!third-party-licenses' || true; } |
  { grep -vEf "$work/rebrand/allowlist.txt" || true; })
if [[ -n "$domain_hits" ]]; then
  domain_check=fail
  echo "sync-upstream: T3 domains remain after the stack:" >&2
  printf '%s\n' "$domain_hits" >&2
  finish 1
fi
domain_check=pass

# Serialise heavy steps with other processes on this machine: flock (Linux), lockf (macOS), else unlocked.
heavy() {
  local lock=${SYNC_HEAVY_LOCK:-/tmp/l3-heavy.lock}
  if command -v flock >/dev/null 2>&1; then
    flock "$lock" "$@"
  elif [[ -x /usr/bin/lockf ]]; then
    /usr/bin/lockf -k "$lock" "$@"
  else
    "$@"
  fi
}

if [[ -z "${SYNC_PNPM:-}" ]]; then
  node_version=$(cd "$tree" && node -p 'require("./package.json").engines.node')
  package_manager=$(cd "$tree" && node -p 'require("./package.json").packageManager')
  SYNC_PNPM="vp env exec --node $node_version --package-manager $package_manager -- pnpm install --no-frozen-lockfile"
fi
echo "Installing: $SYNC_PNPM"
if ! (cd "$tree" && heavy sh -c "$SYNC_PNPM"); then
  derive="fail (install)"
  finish 1
fi
echo "Deriving i18n catalogs..."
if ! (cd "$tree" && heavy node scripts/sync/i18n-derive.ts --base "$new_codemod_commit" --overlay "$main_sha"); then
  derive="fail (i18n)"
  finish 1
fi
wgit "$tree" add -- pnpm-lock.yaml apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations
if ! wgit "$tree" diff --cached --quiet; then
  wgit "$tree" commit --quiet --no-verify -m "chore(sync): regenerate the lockfile and i18n catalogs"
fi
derive=pass
leftover=$(wgit "$tree" status --porcelain --untracked-files=no)

check_result=""
# run_check <name> <command...>: sets check_result to pass or fail; a failure is reported, not fatal.
run_check() {
  local name=$1
  shift
  local log="$work/check-$name.log"
  echo "Running $name: $*"
  if (cd "$tree" && heavy "$@") >"$log" 2>&1; then
    check_result=pass
  else
    check_result=fail
    check_logs="$check_logs<details><summary>$name failed (last 40 lines)</summary>"$'\n\n```\n'"$(tail -n 40 "$log")"$'\n```\n\n</details>\n'
  fi
}

if [[ $skip_checks -eq 1 ]]; then
  typecheck=skipped
  tests=skipped
  desktop_build=skipped
else
  run_check typecheck vp run typecheck
  typecheck=$check_result
  run_check tests vp run test
  tests=$check_result
  run_check desktop-build vp run build:desktop
  desktop_build=$check_result
fi

# Adopt: main is the first parent, so the PR merges into main without conflicts and records upstream ancestry.
adopt=$(git commit-tree "$(git -C "$tree" rev-parse 'HEAD^{tree}')" -p "$main_sha" -p "$(git -C "$tree" rev-parse HEAD)" \
  -m "chore(sync): adopt upstream $upstream_short")
wgit "$tree" merge --quiet --ff-only "$adopt"
keep_branch=1
echo "Branch $sync_branch is at $adopt."
finish 0
