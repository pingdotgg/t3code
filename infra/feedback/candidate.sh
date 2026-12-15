#!/usr/bin/env bash
# Trusted bootstrap on the main workflow. Nothing in the proposed tree runs here.
set -euo pipefail
umask 077
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
input=$1
out=$2
base=$(jq -er '.base | strings | select(test("^[0-9a-f]{40}$"))' "$input")
created=$(jq -er '.created | numbers | tostring | select(test("^[0-9]{10}$"))' "$input")
test "$(git rev-parse HEAD)" = "$base"
export GIT_INDEX_FILE="$out/index"
git read-tree "$base"
jq -ej '.patch | strings' "$input" > "$out/input.patch"
test "$(wc -c < "$out/input.patch")" -le 24000
git apply --cached --whitespace=error - < "$out/input.patch"
tree=$(git write-tree)
git diff-tree -r --no-renames --no-commit-id --raw "$base" "$tree" > "$out/files"
# Only regular, tracked UI files. Quoted paths, mode changes and extra tabs are rejected.
awk -F '\t' '
  $1 !~ /^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/ || NF != 2 { exit 1 }
  $2 !~ /^apps\/(web|mobile|mobile-nitro)\/src\/(components|features|i18n\/translations)\/([A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(tsx|json|css)$/ { exit 1 }
  $2 ~ /\.(test|spec|stories)\./ { exit 1 }
  END { if (NR < 1 || NR > 8) exit 1 }
' "$out/files"
git diff --no-ext-diff --no-textconv --no-renames --numstat "$base" "$tree" |
  awk -F '\t' '$1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ { exit 1 }
               { lines += $1 + $2 } END { if (lines < 1 || lines > 100) exit 1 }'
git diff --no-ext-diff --no-textconv --no-renames --no-color --full-index "$base" "$tree" > "$out/change.patch"
test "$(wc -c < "$out/change.patch")" -le 24000
export GIT_AUTHOR_NAME='S3 Feedback' GIT_COMMITTER_NAME='S3 Feedback'
export GIT_AUTHOR_EMAIL=feedback@users.noreply.github.com GIT_COMMITTER_EMAIL=feedback@users.noreply.github.com
export GIT_AUTHOR_DATE="@$created +0000" GIT_COMMITTER_DATE="@$created +0000"
commit=$(git commit-tree "$tree" -p "$base" -m 'fix(ui): apply a reviewed feedback change')
jq -n --arg base "$base" --arg commit "$commit" --rawfile patch "$out/change.patch" \
  '{base:$base,commit:$commit,patch:$patch}' > "$out/candidate.json"
if jq -e '.action == "publish"' "$input" >/dev/null; then
  test "$(jq -er .commit "$input")" = "$commit"
  cmp -s "$out/input.patch" "$out/change.patch"
fi
