#!/usr/bin/env bash
set -euo pipefail

base="$(git rev-parse --verify --end-of-options "$1^{commit}")"
upstream="$(git rev-parse --verify --end-of-options "$2^{commit}")"
head="${3:-$upstream}"
head="$(git rev-parse --verify --end-of-options "$head^{commit}")"
branch="${4:-halo/upstream-sync/$upstream/$base}"
scripts="$(cd "$(dirname "$0")" && pwd)"
body="${RUNNER_TEMP:?}/halo-upstream-pr.md"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if [[ $# == 2 ]] && git merge-base --is-ancestor "$upstream" "$base"; then
  echo "Halo already includes $upstream."
  echo 'outcome=synced' >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ $# == 4 ]] && git merge-base --is-ancestor "$base" "$head"; then
  echo 'outcome=current-pr' >> "$GITHUB_OUTPUT"
  exit 0
fi

# Catalogs merge by key and Halo-owned docs keep Halo's side of each conflicting hunk.
# Anything else that conflicts still needs a person.
resolution_kind() {
  if [[ "$1" =~ ^apps/[a-z-]+/src/i18n/translations/[A-Za-z-]+\.json$ ]]; then
    echo catalog
    return
  fi
  case "$1" in
    README.md | AGENTS.md | apps/mobile/README.md | .agents/skills/test-t3-mobile/*) echo doc ;;
  esac
}

# A conflict other than plain content on this path, such as a rename or delete, needs a person.
only_content_conflicts() {
  printf '%s\n' "$2" | awk -v path="$1" '
    /^CONFLICT \((content|add\/add)\): Merge conflict in / { next }
    /^CONFLICT/ { for (i = 1; i <= NF; i++) { t = $i; sub(/[.,]$/, "", t); if (t == path) bad = 1 } }
    END { exit bad }'
}

blob_file() {
  if git cat-file -e "$1:$2" 2>/dev/null; then
    git cat-file blob "$1:$2" > "$3"
  elif [[ "$4" == optional ]]; then
    : > "$3"
  else
    return 1
  fi
}

resolve_path() {
  local ours="$1" theirs="$2" ancestor="$3" path="$4" kind a o t out status
  kind="$(resolution_kind "$path")"
  [[ -n "$kind" && -n "$ancestor" ]] || return 1
  a="$work/ancestor" o="$work/ours" t="$work/theirs" out="$work/resolved"
  blob_file "$ours" "$path" "$o" required || return 1
  blob_file "$theirs" "$path" "$t" required || return 1
  blob_file "$ancestor" "$path" "$a" optional
  if [[ "$kind" == catalog ]]; then
    git cat-file -e "$ancestor:$path" 2>/dev/null || a=-
    node "$scripts/halo-upstream-merge-catalog.mjs" "$a" "$o" "$t" > "$out" 2> /dev/null || return 1
  else
    status=0
    git merge-file -p --ours "$o" "$a" "$t" > "$out" || status=$?
    (( status < 128 )) || return 1
  fi
  git hash-object -w "$out"
}

# Sets merged_tree, or unresolved to the paths that still need a person.
merge_resolved() {
  local ours="$1" theirs="$2" result status=0 tree paths messages ancestor index path blob mode
  merged_tree="" unresolved="" resolved=""
  result="$(git merge-tree --write-tree --name-only --messages "$ours" "$theirs")" || status=$?
  if (( status == 0 )); then
    merged_tree="${result%%$'\n'*}"
    return 0
  fi
  if (( status != 1 )); then
    printf '%s\n' "$result" | sed 's/^/  /' >&2
    exit "$status"
  fi
  tree="${result%%$'\n'*}"
  paths="$(printf '%s\n' "$result" | sed -n '2,/^$/p' | sed '/^$/d')"
  messages="$(printf '%s\n' "$result" | sed '1,/^$/d')"
  ancestor="$(git merge-base --all "$ours" "$theirs")"
  [[ "$ancestor" != *$'\n'* ]] || ancestor=""
  index="$work/index"
  rm -f "$index"
  GIT_INDEX_FILE="$index" git read-tree "$tree"
  while IFS= read -r path; do
    if [[ "$path" != \"* ]] && only_content_conflicts "$path" "$messages" &&
      blob="$(resolve_path "$ours" "$theirs" "$ancestor" "$path")"; then
      mode="$(git ls-tree "$ours" -- "$path" | cut -d' ' -f1)"
      GIT_INDEX_FILE="$index" git update-index --cacheinfo "${mode:-100644},$blob,$path"
      resolved+="$path"$'\n'
    else
      unresolved+="$path"$'\n'
    fi
  done <<< "$paths"
  [[ -z "$unresolved" ]] || return 1
  merged_tree="$(GIT_INDEX_FILE="$index" git write-tree)"
}

conflict() {
  echo "The upstream merge needs review. No sync branch was created."
  printf '%s' "$unresolved" | sed 's/^/  /'
  echo 'outcome=conflict' >> "$GITHUB_OUTPUT"
  [[ -z "${blocking:-}" ]] || printf 'blocking=%s\n' "$blocking" >> "$GITHUB_OUTPUT"
  exit 0
}

target="$head"
partial=""
if merge_resolved "$base" "$head"; then
  tree="$merged_tree"
elif [[ $# == 2 ]]; then
  # Land the newest upstream commit that still merges cleanly, so one conflict holds back
  # only the commits after it, and name the commit that blocks the rest.
  commits=($(git rev-list --first-parent --reverse "$(git merge-base "$base" "$upstream")..$upstream"))
  low=-1 high=$((${#commits[@]} - 1)) tree="" good_resolved=""
  while (( high - low > 1 )); do
    middle=$(((low + high) / 2))
    if merge_resolved "$base" "${commits[middle]}"; then
      low=$middle tree="$merged_tree" good_resolved="$resolved"
    else
      high=$middle
    fi
  done
  blocking="${commits[high]}"
  merge_resolved "$base" "$blocking" || true
  echo "Upstream ${blocking:0:12} is the first commit that needs review."
  (( low >= 0 )) || conflict
  blocked_paths="$unresolved"
  resolved="$good_resolved"
  target="${commits[low]}"
  partial="$((low + 1)) of ${#commits[@]}"
  branch="halo/upstream-sync/$target/$base"
else
  conflict
fi

# New upstream workflows stay inactive next to the others Halo inherited.
relocated=""
added="$(git diff --no-renames --name-only --diff-filter=A "$base" "$tree" -- .github/workflows)"
if [[ -n "$added" ]]; then
  index="$work/index"
  rm -f "$index"
  GIT_INDEX_FILE="$index" git read-tree "$tree"
  while IFS= read -r path; do
    name="${path#.github/workflows/}"
    [[ "$name" != */* ]] || continue
    ! git cat-file -e "$tree:.github/upstream-workflows/$name" 2>/dev/null || continue
    read -r mode _ blob _ <<< "$(git ls-tree "$tree" -- "$path")"
    GIT_INDEX_FILE="$index" git update-index --force-remove "$path"
    GIT_INDEX_FILE="$index" git update-index --add --cacheinfo "$mode,$blob,.github/upstream-workflows/$name"
    relocated+="$path"$'\n'
  done <<< "$added"
  tree="$(GIT_INDEX_FILE="$index" git write-tree)"
fi

protected="$(git diff --name-only "$base" "$tree" -- \
  .github/workflows .github/actions scripts/halo-upstream-sync.sh scripts/halo-upstream-recovery.sh \
  scripts/halo-upstream-merge-catalog.mjs apps/mobile/assets/halo)"
if [[ -n "$protected" ]]; then
  echo "Changes to Halo's automation or branding assets need review."
  printf '%s\n' "$protected" | sed 's/^/  /'
  echo 'outcome=protected-change' >> "$GITHUB_OUTPUT"
  exit 0
fi

# A rerun for the same two parents can reuse the branch after a failed PR creation.
base_date="$(git show -s --format=%ct "$base")"
head_date="$(git show -s --format=%ct "$target")"
date="$((base_date > head_date ? base_date : head_date)) +0000"
message="Merge T3 Code upstream ${target:0:12}"
if [[ $# == 4 ]]; then
  message="Update Halo upstream PR against ${base:0:12}"
fi
candidate="$(GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name='Halo Upstream Sync' -c user.email='halo-upstream-sync@users.noreply.github.com' \
    commit-tree "$tree" -p "$base" -p "$target" -m "$message")"

{
  printf 'Merge T3 Code upstream %s into Halo at %s.\n' "$target" "$base"
  if [[ -n "$partial" ]]; then
    printf '\nThis lands %s upstream commits since the last sync. Upstream main is at %s;\n' "$partial" "$upstream"
    printf 'commit %s is the first that needs review, in:\n\n' "$blocking"
    printf '%s' "$blocked_paths" | sed 's/^/- `/; s/$/`/'
  fi
  if [[ -n "$resolved" ]]; then
    printf '\nResolved automatically (catalogs merged by key, Halo docs keep Halo'"'"'s side):\n\n'
    printf '%s' "$resolved" | sed 's/^/- `/; s/$/`/'
  fi
  if [[ -n "$relocated" ]]; then
    printf '\nNew upstream workflows moved to `.github/upstream-workflows`:\n\n'
    printf '%s' "$relocated" | sed 's/^/- `/; s/$/`/'
  fi
} > "$body"

{
  echo 'outcome=ready'
  printf 'base=%s\nupstream=%s\ncandidate=%s\n' "$base" "$target" "$candidate"
  printf 'branch=%s\n' "$branch"
  [[ -z "$partial" ]] || printf 'blocking=%s\n' "$blocking"
} >> "$GITHUB_OUTPUT"
