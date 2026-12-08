#!/usr/bin/env bash
# Disables every active workflow inherited from upstream. Fork workflows are named fork-*.
set -euo pipefail

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"

gh api "repos/$GITHUB_REPOSITORY/actions/workflows" --paginate \
  --jq '.workflows[]
    | select(.state == "active")
    | select(.path | startswith(".github/workflows/"))
    | select(.path | startswith(".github/workflows/fork-") | not)
    | "\(.id) \(.path)"' |
  while read -r id path; do
    echo "Disabling $path"
    gh workflow disable "$id" --repo "$GITHUB_REPOSITORY"
  done
