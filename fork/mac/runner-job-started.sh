#!/bin/bash
# The release runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED in the runner's .env): it runs before any step of
# any job this runner is given, and a job it refuses ends there. Only a v* tag pushed to amiriteorg/invincible, of a commit
# on its main (so one that passed main's required checks), running its Mac release workflow, gets through: no pull request,
# branch, dispatch, other workflow or other commit, whatever its runs-on says.
set -u
# Whatever a job before left, the signing keychain starts every job locked.
KC="$HOME/Library/Keychains/invincible-signing.keychain-db"
if [ -f "$KC" ]; then /usr/bin/security lock-keychain "$KC" || { echo "release runner: refused: the signing keychain didn't lock" >&2; exit 1; }; fi
want_repo=amiriteorg/invincible
want_workflow=".github/workflows/release-mac.yml"
refuse() { echo "release runner: refused $*" >&2; exit 1; }
case "${GITHUB_REPOSITORY:-}|${GITHUB_EVENT_NAME:-}|${GITHUB_REF:-}" in
  "$want_repo|push|refs/tags/v"*) ;;
  *) refuse "${GITHUB_EVENT_NAME:-?} ${GITHUB_REF:-?} of ${GITHUB_REPOSITORY:-?}" ;;
esac
case "${GITHUB_WORKFLOW_REF:-}" in
  "$want_repo/$want_workflow@refs/tags/v"*) ;;
  *) refuse "workflow ${GITHUB_WORKFLOW_REF:-?}" ;;
esac
[[ ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]] || refuse "commit ${GITHUB_SHA:-?}"
# main's history alone (its commits, no trees or files), to find the tag's commit in it.
main=$(mktemp -d)
trap 'rm -rf "$main"' EXIT
git clone -q --bare --filter=tree:0 --single-branch --branch main --no-tags "https://github.com/$want_repo" "$main" 2> /dev/null ||
  refuse "$GITHUB_REF: main couldn't be fetched"
GIT_NO_LAZY_FETCH=1 git -C "$main" merge-base --is-ancestor "$GITHUB_SHA" main 2> /dev/null ||
  refuse "$GITHUB_REF: ${GITHUB_SHA:0:12} isn't on main"
echo "release runner: $GITHUB_REF (${GITHUB_SHA:0:12}, on main) of $want_repo"
