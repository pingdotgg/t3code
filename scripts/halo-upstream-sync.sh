#!/usr/bin/env bash
set -euo pipefail

base="$(git rev-parse --verify --end-of-options "$1^{commit}")"
upstream="$(git rev-parse --verify --end-of-options "$2^{commit}")"

if git merge-base --is-ancestor "$upstream" "$base"; then
  echo "Halo already includes $upstream."
  exit 0
fi

if ! result="$(git merge-tree --write-tree --name-only --messages "$base" "$upstream")"; then
  echo "The upstream merge needs review. No sync branch was created."
  printf '%s\n' "$result" | sed 's/^/  /'
  exit 1
fi
tree="${result%%$'\n'*}"

protected="$(git diff --name-only "$base" "$tree" -- \
  .github/workflows .github/actions scripts/halo-upstream-sync.sh)"
if [[ -n "$protected" ]]; then
  echo "Changes to Halo's automation need review."
  printf '%s\n' "$protected" | sed 's/^/  /'
  exit 1
fi

# A rerun for the same two parents can reuse the branch after a failed PR creation.
base_date="$(git show -s --format=%ct "$base")"
upstream_date="$(git show -s --format=%ct "$upstream")"
date="$((base_date > upstream_date ? base_date : upstream_date)) +0000"
candidate="$(GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name='Halo Upstream Sync' -c user.email='halo-upstream-sync@users.noreply.github.com' \
    commit-tree "$tree" -p "$base" -p "$upstream" -m "Merge T3 Code upstream ${upstream:0:12}")"

{
  printf 'base=%s\nupstream=%s\ncandidate=%s\n' "$base" "$upstream" "$candidate"
  printf 'branch=halo/upstream-sync/%s/%s\n' "$upstream" "$base"
} >> "$GITHUB_OUTPUT"
