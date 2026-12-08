#!/usr/bin/env bash
# Opens the sync PR. Usage: open-sync-pr.sh <branch> <tag> <reason>, detail lines on stdin.
set -euo pipefail

branch="${1:?branch is required}"
tag="${2:?tag is required}"
reason="${3:?reason is required}"
: "${GH_TOKEN:?GH_TOKEN is required}"

details="$(cat)"
labels=(--label fork-sync)
body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

case "$reason" in
  conflict)
    heading="Conflicted files"
    note="Resolve the conflict markers in the listed files, then let the checks run."
    ;;
  checks-failed)
    heading="Failed jobs"
    note="Make the failed jobs pass."
    ;;
  main-moved)
    heading=""
    note="Nothing to resolve. Re-run the checks on the updated branch."
    ;;
  interrupted)
    heading=""
    note="Nothing to resolve. Re-run the checks on the branch."
    ;;
  manual)
    heading="Conflicts that need a human"
    note="Git couldn't mark these (a binary file, or a file one side deleted or renamed), or they are under .github/ or scripts/fork/, which the resolver may not edit. Resolve them by hand, then merge. This PR has no fork-sync label, so the resolver and auto-merge leave it alone, and syncs wait while it is open."
    labels=()
    ;;
  *)
    echo "Unknown reason: $reason" >&2
    exit 1
    ;;
esac

{
  echo "Upstream tag: \`$tag\`"
  echo "Reason: $reason"
  echo
  if [ -n "$heading" ] && [ -n "$details" ]; then
    echo "## $heading"
    echo
    while IFS= read -r line; do
      echo "- \`$line\`"
    done <<<"$details"
    echo
  fi
  echo "$note"
  echo
  echo "Run: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
} >"$body_file"

gh label create fork-sync --force --description "Upstream sync pull request" >/dev/null

url="$(gh pr create --base main --head "$branch" --title "Sync upstream $tag" \
  ${labels[@]+"${labels[@]}"} --body-file "$body_file")"
echo "$url"

if [ "${#labels[@]}" -gt 0 ]; then
  "$(dirname "$0")/dispatch-resolver.sh" "$url"
fi
