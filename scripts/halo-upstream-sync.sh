#!/usr/bin/env bash
set -euo pipefail

base="$(git rev-parse --verify --end-of-options "$1^{commit}")"
upstream="$(git rev-parse --verify --end-of-options "$2^{commit}")"
head="${3:-$upstream}"
head="$(git rev-parse --verify --end-of-options "$head^{commit}")"
branch="${4:-halo/upstream-sync/$upstream/$base}"

if [[ $# == 2 ]] && git merge-base --is-ancestor "$upstream" "$base"; then
  echo "Halo already includes $upstream."
  echo 'outcome=synced' >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ $# == 4 ]] && git merge-base --is-ancestor "$base" "$head"; then
  echo 'outcome=current-pr' >> "$GITHUB_OUTPUT"
  exit 0
fi

if result="$(git merge-tree --write-tree --name-only --messages "$base" "$head")"; then
  tree="${result%%$'\n'*}"
else
  result_code=$?
  printf '%s\n' "$result" | sed 's/^/  /'
  if [[ "$result_code" != 1 ]]; then
    exit "$result_code"
  fi
  echo "The upstream merge needs review. No sync branch was created."
  echo 'outcome=conflict' >> "$GITHUB_OUTPUT"
  exit 0
fi

protected="$(git diff --name-only "$base" "$tree" -- \
  .github/workflows .github/actions scripts/halo-upstream-sync.sh scripts/halo-upstream-recovery.sh \
  apps/mobile/assets/halo)"
if [[ -n "$protected" ]]; then
  echo "Changes to Halo's automation or branding assets need review."
  printf '%s\n' "$protected" | sed 's/^/  /'
  echo 'outcome=protected-change' >> "$GITHUB_OUTPUT"
  exit 0
fi

# A rerun for the same two parents can reuse the branch after a failed PR creation.
base_date="$(git show -s --format=%ct "$base")"
head_date="$(git show -s --format=%ct "$head")"
date="$((base_date > head_date ? base_date : head_date)) +0000"
message="Merge T3 Code upstream ${upstream:0:12}"
if [[ $# == 4 ]]; then
  message="Update Halo upstream PR against ${base:0:12}"
fi
candidate="$(GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name='Halo Upstream Sync' -c user.email='halo-upstream-sync@users.noreply.github.com' \
    commit-tree "$tree" -p "$base" -p "$head" -m "$message")"

{
  echo 'outcome=ready'
  printf 'base=%s\nupstream=%s\ncandidate=%s\n' "$base" "$upstream" "$candidate"
  printf 'branch=%s\n' "$branch"
} >> "$GITHUB_OUTPUT"
