#!/bin/bash
# The release runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED in the runner's .env): it runs before any step of
# any job this runner is given, and a job it refuses ends there. Only a v* tag pushed to amiriteorg/invincible, running its
# Mac release workflow, gets through: no pull request, branch, dispatch or other workflow, whatever its runs-on says.
set -u
want_repo=amiriteorg/invincible
want_workflow=".github/workflows/release-mac.yml"
case "${GITHUB_REPOSITORY:-}|${GITHUB_EVENT_NAME:-}|${GITHUB_REF:-}" in
  "$want_repo|push|refs/tags/v"*) ;;
  *) echo "release runner: refused ${GITHUB_EVENT_NAME:-?} ${GITHUB_REF:-?} of ${GITHUB_REPOSITORY:-?}" >&2; exit 1 ;;
esac
case "${GITHUB_WORKFLOW_REF:-}" in
  "$want_repo/$want_workflow@refs/tags/v"*) ;;
  *) echo "release runner: refused workflow ${GITHUB_WORKFLOW_REF:-?}" >&2; exit 1 ;;
esac
echo "release runner: ${GITHUB_REF} of $want_repo"
