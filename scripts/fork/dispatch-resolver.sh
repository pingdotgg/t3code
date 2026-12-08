#!/usr/bin/env bash
# Starts Fork sync resolve for a sync PR. Usage: dispatch-resolver.sh <PR number, URL, or branch>.
# Fork checks never run on a PR that conflicts with main, so no workflow_run would reach the resolver.
set -euo pipefail

target="${1:?PR number, URL, or branch is required}"
: "${GH_TOKEN:?GH_TOKEN is required}"

pr="$(gh pr view "$target" --json number --jq .number)"
gh workflow run fork-sync-resolve.yml --ref main -f pr="$pr" -f from_sync=true
