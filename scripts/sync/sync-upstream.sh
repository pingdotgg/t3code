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
         path on top of the stack. When main's scripts/rebrand differs from the
         stack's, the assembly uses main's codemod (rebuilding the codemod
         commit) and the folded stack must pass the gate with its own rules.
         Prints the commit and the push command.
  sync   (default) gate, then rebuild the stack on the upstream ref, check
         domains, regenerate the lockfile and i18n catalogs, run checks, write
         a report, and only then create the branch sync/upstream-<date>.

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
  SYNC_HEAVY_LOCK    lock file serialising the codemod, install, i18n and checks
                     (default /tmp/l3-heavy.lock), taken with flock or lockf. With
                     neither tool the script fails unless this is set to "none".
EOF
}

CODEMOD_SUBJECT="chore(sync): apply the L3 rebrand codemod"
DOMAINS='t3\.codes|t3coderelay|t3tools\.com|t3\.sh|t3\.gg|pinglabs|clerk|posthog|phc_|axiom\.co|u\.expo\.dev|registry\.npmjs\.org/t3|pingdotgg'
DERIVED_EXCLUDES=(
  ':(top,exclude)pnpm-lock.yaml'
  ':(top,exclude,glob)apps/web/src/i18n/translations/*.json'
  ':(top,exclude,glob)apps/mobile/src/i18n/translations/*.json'
  ':(top,exclude,glob)apps/desktop/src/i18n/translations/*.json'
)
REBRAND_FILES="l3-codemod.ts rules.json allowlist.txt"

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

# Serialise heavy steps with other processes on this machine: flock (Linux), lockf (macOS).
# Fail closed: running unlocked needs an explicit SYNC_HEAVY_LOCK=none.
heavy_lock=${SYNC_HEAVY_LOCK:-/tmp/l3-heavy.lock}
if [[ "$heavy_lock" != none ]] && ! command -v flock >/dev/null 2>&1 && [[ ! -x /usr/bin/lockf ]]; then
  echo "sync-upstream: neither flock nor /usr/bin/lockf is available to lock heavy steps." >&2
  echo "  Install flock, or set SYNC_HEAVY_LOCK=none to run them unlocked." >&2
  exit 1
fi
heavy() {
  if [[ "$heavy_lock" == none ]]; then
    "$@"
  elif command -v flock >/dev/null 2>&1; then
    flock "$heavy_lock" "$@"
  else
    /usr/bin/lockf -k "$heavy_lock" "$@"
  fi
}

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

# load_stack <stack sha>: the codemod commit is the first commit after the stack base; the rest
# is the patch stack. Sets codemod_commit and stack_commits.
codemod_commit=""
stack_commits=""
load_stack() {
  local tip=$1 first_parent
  first_parent=$(git rev-list --reverse --first-parent "$stack_base..$tip")
  codemod_commit=${first_parent%%$'\n'*}
  if [[ -z "$codemod_commit" ]] ||
    [[ "$(git log -1 --format=%s "$codemod_commit")" != "$CODEMOD_SUBJECT"* ]]; then
    echo "sync-upstream: the first commit of $tip after $stack_base is not a codemod commit" >&2
    echo "  expected a subject starting \"$CODEMOD_SUBJECT\"" >&2
    exit 1
  fi
  if [[ -n "$(git rev-list --merges "$codemod_commit..$tip")" ]]; then
    echo "sync-upstream: $tip has merge commits after the codemod commit; keep the stack linear." >&2
    exit 1
  fi
  stack_commits=$(git rev-list --reverse "$codemod_commit..$tip")
}
load_stack "$stack_sha"

work=$(mktemp -d "${TMPDIR:-/tmp}/l3-sync.XXXXXX")
# Worktrees are registered before they are created; cleanup touches only these. The script
# creates its branch as its last step, so cleanup never deletes a branch.
worktrees=""
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  local path
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    git -C "$repo" worktree remove --force "$path" >/dev/null 2>&1 || rm -rf "$path"
  done <<<"$worktrees"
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
# Hooks are off: a failing post-checkout hook would otherwise leave a half-made worktree behind.
new_path=""
new_worktree() {
  local name=$1 commit=$2
  shift 2
  new_path="$(dirname "$repo")/$(basename "$repo").sync-$$-$name"
  if [[ -e "$new_path" ]]; then
    echo "sync-upstream: $new_path already exists" >&2
    exit 1
  fi
  worktrees="$worktrees$new_path"$'\n'
  git -c core.hooksPath=/dev/null worktree add --quiet "$@" "$new_path" "$commit"
}

# load_codemod <ref>: copies that ref's scripts/rebrand files into $work/rebrand for run_codemod.
codemod_source=""
load_codemod() {
  local file
  codemod_source=$1
  rm -rf "$work/rebrand"
  mkdir -p "$work/rebrand"
  for file in $REBRAND_FILES; do
    if ! git show "$codemod_source:scripts/rebrand/$file" >"$work/rebrand/$file" 2>/dev/null; then
      echo "sync-upstream: $codemod_source has no scripts/rebrand/$file; pass --codemod-from <ref>" >&2
      exit 1
    fi
  done
  # allowlist.txt lines as grep patterns, filtered as parseAllowlist in l3-codemod.ts does.
  sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$work/rebrand/allowlist.txt" |
    { grep -v -e '^$' -e '^#' || [[ $? -eq 1 ]]; } >"$work/allow-patterns.txt"
}
load_codemod "${codemod_from:-$stack_ref}"

run_codemod() {
  local tree=$1 upstream_short=$2
  if [[ -e "$tree/scripts/rebrand" ]]; then
    echo "sync-upstream: $tree already has scripts/rebrand; refusing to overwrite it" >&2
    exit 1
  fi
  mkdir -p "$tree/scripts/rebrand"
  cp "$work/rebrand/"* "$tree/scripts/rebrand/"
  echo "Running the codemod on upstream $upstream_short..."
  if ! (cd "$tree" && heavy node scripts/rebrand/l3-codemod.ts --allow-domains 2>"$work/codemod.log"); then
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
# deleted_by <commit> <path>: succeeds when <commit> itself deletes exactly <path>, renames off.
deleted_by() {
  local commit=$1 path=$2 deleted
  while IFS= read -r -d '' deleted; do
    [[ "$deleted" == "$path" ]] && return 0
  done < <(git diff-tree -r -z --no-renames --diff-filter=D --name-only "$commit^" "$commit")
  return 1
}

# pick_stack <tree> <allow UD>: cherry-pick the stack. Sets pick_status 2 on a conflict it may not resolve.
# Results go through globals, never the return code, so errexit stays on inside.
# UD is resolved only when the stack commit deleted that exact path: an upstream rename A->B
# plus a stack deletion of A also shows as UD on B, and must stop for a human.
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
      if [[ "$code" == UD && "$allow_ud" == 1 ]] && deleted_by "$commit" "$path"; then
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

# gate-exclude.txt comes from the main ref: one pathspec per line; whole lines starting with # are comments.
excludes=("${DERIVED_EXCLUDES[@]}")
while IFS= read -r line; do
  line=$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  [[ -z "$line" || "$line" == "#"* ]] || excludes+=(":(top,exclude)$line")
done < <(git show "$main_sha:scripts/sync/gate-exclude.txt" 2>/dev/null || true)

gate_tree=""
gate_codemod=""
gate_diff=""
gate_status=0
# run_gate [worktree name]: assemble codemod + stack on the stack base and diff it against main.
# Sets gate_status 0, 1 or 2.
run_gate() {
  new_worktree "${1:-gate}" "$stack_base" --detach
  gate_tree=$new_path
  run_codemod "$gate_tree" "$(git rev-parse --short "$stack_base")"
  gate_codemod=$(git -C "$gate_tree" rev-parse HEAD)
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
  rules_changed=0
  for file in $REBRAND_FILES; do
    if [[ "$(git rev-parse --verify --quiet "$main_sha:scripts/rebrand/$file")" != \
      "$(git rev-parse --verify --quiet "$stack_sha:scripts/rebrand/$file")" ]]; then
      rules_changed=1
    fi
  done
  if [[ $rules_changed -eq 1 ]]; then
    # Rebuild the codemod commit with main's rules; folding their old output as hand edits would hide the change.
    echo "Main's scripts/rebrand differs from $stack_ref: assembling with main's codemod."
    load_codemod "$main_sha"
  fi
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
  if [[ "$(git rev-parse "$gate_codemod^{tree}")" == "$(git rev-parse "$codemod_commit^{tree}")" ]]; then
    parent=$stack_sha
    push="git push origin <sha>:refs/heads/$branch"
  else
    # The fresh codemod output differs from the committed one: the fold sits on the rebuilt stack.
    parent=$(git -C "$gate_tree" rev-parse HEAD)
    push="git push origin <sha>:refs/heads/$branch --force-with-lease=$branch:$stack_sha"
    echo "Note: the codemod output changed since $stack_ref was built, so the codemod commit was rebuilt."
  fi
  folded=$(git commit-tree "$folded_tree" -p "$parent" -m "chore(sync): fold $main_short into the stack")
  echo "Fold commit: $folded"
  if [[ $rules_changed -eq 1 || "$parent" != "$stack_sha" ||
    "$assembled_tree" != "$(git rev-parse "$stack_sha^{tree}")" ]]; then
    echo "Verifying that the folded stack reproduces $main_ref with its own committed codemod..."
    load_stack "$folded"
    load_codemod "$folded"
    run_gate verify
    if [[ $gate_status -ne 0 ]]; then
      echo "sync-upstream: the folded stack $folded does not pass the gate; not pushing it." >&2
      exit "$gate_status"
    fi
  fi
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
i18n_conflicts=""
check_logs=""
leftover=""

render_report() {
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
    if [[ -n "$i18n_conflicts" ]]; then
      echo
      echo "## i18n conflicts (main's translation kept; upstream also changed it)"
      echo
      echo '```'
      printf '%s\n' "$i18n_conflicts"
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
  }
}

# Errexit is off in callers' || context, so every step is checked: a short write (disk full) fails.
write_report() {
  local content tmp="$report.tmp.$$"
  content=$(render_report) || return 1
  mkdir -p "$(dirname "$report")" || return 1
  if ! printf '%s\n' "$content" >"$tmp" || ! mv -f "$tmp" "$report"; then
    rm -f "$tmp"
    return 1
  fi
  echo "Report: $report"
}

finish() {
  write_report || echo "sync-upstream: could not write the report $report" >&2
  exit "$1"
}

# check_domains <commit> <stage>: no T3 domain may remain in that committed tree outside allowlist.txt.
# Exits on a hit or a grep error.
check_domains() {
  local sha=$1 stage=$2 raw status=0
  raw=$(git grep -nIE "$DOMAINS" "$sha" -- . ':!.repos' ':!pnpm-lock.yaml' ':!third-party-licenses') || status=$?
  if [[ $status -gt 1 ]]; then
    domain_check="fail (git grep error)"
    echo "sync-upstream: git grep failed with status $status" >&2
    finish 1
  fi
  domain_hits=""
  if [[ $status -eq 0 ]]; then
    # Allowlist patterns are anchored on "path:line:", so drop git grep's "<sha>:" prefix.
    domain_hits=$(printf '%s\n' "$raw" | sed "s/^$sha://" | grep -vEf "$work/allow-patterns.txt") || status=$?
    if [[ $status -gt 1 ]]; then
      domain_check="fail (allowlist pattern error)"
      echo "sync-upstream: grep failed with status $status on scripts/rebrand/allowlist.txt" >&2
      finish 1
    fi
  fi
  if [[ -n "$domain_hits" ]]; then
    domain_check="fail ($stage)"
    echo "sync-upstream: T3 domains remain $stage:" >&2
    printf '%s\n' "$domain_hits" >&2
    finish 1
  fi
  domain_check=pass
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

new_worktree sync "$upstream_sha" --detach
tree=$new_path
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

check_domains "$stack_tip" "after the stack"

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
if ! (cd "$tree" && heavy node scripts/sync/i18n-derive.ts --base "$new_codemod_commit" \
  --previous "$codemod_commit" --overlay "$main_sha" --conflicts "$work/i18n-conflicts.txt"); then
  derive="fail (i18n)"
  finish 1
fi
wgit "$tree" add -- pnpm-lock.yaml apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations
if ! wgit "$tree" diff --cached --quiet; then
  wgit "$tree" commit --quiet --no-verify -m "chore(sync): regenerate the lockfile and i18n catalogs"
fi
derive=pass
# The checks below run code that could commit; everything after this adopts exactly this commit.
candidate=$(git -C "$tree" rev-parse HEAD)
i18n_conflicts=$(cat "$work/i18n-conflicts.txt")
leftover=$(wgit "$tree" status --porcelain --untracked-files=no)
check_domains "$candidate" "after the lockfile and i18n commit"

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
adopt=$(git commit-tree "$candidate^{tree}" -p "$main_sha" -p "$candidate" \
  -m "chore(sync): adopt upstream $upstream_short")
if ! write_report; then
  echo "sync-upstream: could not write the report $report; not creating $sync_branch" >&2
  exit 1
fi
# Fails rather than moves the branch if it appeared meanwhile.
if ! git branch "$sync_branch" "$adopt"; then
  echo "sync-upstream: could not create $sync_branch at $adopt" >&2
  exit 1
fi
echo "Branch $sync_branch is at $adopt."
exit 0
