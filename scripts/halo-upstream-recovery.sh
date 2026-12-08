#!/usr/bin/env bash
set -euo pipefail

base="$(git rev-parse "refs/remotes/origin/$HALO_BASE_BRANCH")"
upstream="$(git rev-parse refs/remotes/upstream/main)"
api="repos/$GH_REPO"
context='Halo upstream sync state'
run_url="$GITHUB_SERVER_URL/$GH_REPO/actions/runs/$GITHUB_RUN_ID"

record() {
  local outcome="$1" description state prior since
  description="$outcome $upstream${2:+ at ${2:0:12}}"
  printf 'Halo upstream %s (%s)\n' "$description" "$base" >> "$GITHUB_STEP_SUMMARY"
  [[ "$DRY_RUN" != true ]] || return 0
  prior="$(gh api "$api/commits/$base/status" --jq '.statuses[] | select(.context == "Halo upstream sync state")')"
  state=pending
  case "$outcome" in
    synced) state=success ;;
    protected-change) state=failure ;;
  esac
  if [[ "$(jq -r .description <<< "$prior")" == "escalated $description" ]]; then
    return 0
  fi
  if [[ "$(jq -r .description <<< "$prior")" == "$description" ]]; then
    case "$outcome" in
      conflict|current-pr|protected-change)
        since="$(date -d "$(jq -r .created_at <<< "$prior")" +%s)"
        if (( $(date +%s) - since < 5 * 3600 )); then
          return 0
        fi
        state=failure
        description="escalated $description"
        ;;
      *) return 0 ;;
    esac
  fi
  gh api --method POST "$api/statuses/$base" -f context="$context" -f state="$state" \
    -f description="$description" -f target_url="$run_url" --silent
  if [[ "$description" == escalated\ * ]]; then
    echo "::error::Halo upstream $upstream has needed attention for five hours. See the sync status and PRs."
    return 1
  fi
}

retry_runner_failure() {
  [[ "$DRY_RUN" != true ]] || return 0
  local run_id conclusion
  read -r run_id conclusion < <(gh api --method GET "$api/actions/workflows/halo-ci.yml/runs" \
    -f event=push -f "head_sha=$1" -f "branch=$2" --jq '
      .workflow_runs[0] | select(.status == "completed" and .run_attempt < 3) |
      "\(.id) \(.conclusion)"') || return 0
  case "$conclusion" in
    startup_failure | timed_out) ;;
    # When hosted macOS runners are short, GitHub cancels a job no runner ever picked up.
    failure | cancelled)
      gh api "$api/actions/runs/$run_id/jobs" --jq '
        .jobs[] | select(.conclusion == "cancelled" and (.runner_name // "") == "")' |
        grep -q . || return 0
      ;;
    *) return 0 ;;
  esac
  if [[ -n "$run_id" ]]; then
    gh api --method POST "$api/actions/runs/$run_id/rerun" --silent
    echo "Retried Halo CI runner failure on run $run_id." >> "$GITHUB_STEP_SUMMARY"
  fi
}

prs="$(gh api --method GET --paginate "$api/pulls" -f state=open -f base="$HALO_BASE_BRANCH" |
  jq -sc --arg repo "$GH_REPO" '
    [.[][] | select(.head.repo.full_name == $repo and
      (.head.ref | startswith("halo/upstream-sync/") or startswith("halo/upstream-resolution/")))]')"
args=("$base" "$upstream")
expected=""
if (( $(jq length <<< "$prs") > 0 )); then
  pr="$(jq -c '.[0]' <<< "$prs")"
  printf 'Open upstream PR: %s\n' "$(jq -r .html_url <<< "$pr")" >> "$GITHUB_STEP_SUMMARY"
  if ! jq -e --arg id "$SYNC_BOT_ID" '
    .draft == false and .user.type == "Bot" and (.user.id | tostring) == $id and
    (.head.ref | test("^halo/upstream-sync/[0-9a-f]{40}/[0-9a-f]{40}$"))
  ' <<< "$pr" >/dev/null || (( $(jq length <<< "$prs") != 1 )); then
    record current-pr
    exit
  fi
  branch="$(jq -r .head.ref <<< "$pr")"
  expected="$(jq -r .head.sha <<< "$pr")"
  git fetch --no-tags --filter=blob:none origin "refs/heads/$branch"
  if [[ "$(git rev-parse FETCH_HEAD)" != "$expected" ]]; then
    echo 'The sync PR changed while it was being inspected.'
    exit 0
  fi
  args+=("$expected" "$branch")
fi

output="$RUNNER_TEMP/halo-upstream-candidate"
: > "$output"
GITHUB_OUTPUT="$output" bash "$RUNNER_TEMP/halo-upstream-sync.sh" "${args[@]}"
outcome="$(sed -n 's/^outcome=//p' "$output")"
if [[ "$outcome" == current-pr ]]; then
  retry_runner_failure "$expected" "$branch"
fi
record "$outcome" "$(sed -n 's/^blocking=//p' "$output")"
cat "$output" >> "$GITHUB_OUTPUT"
printf 'expected=%s\n' "$expected" >> "$GITHUB_OUTPUT"
