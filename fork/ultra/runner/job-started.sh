#!/bin/bash
# Ultra's CI runner's job-started hook (root's /etc/invci/job-started.sh, set in its unit, fork/ultra/runner/setup.sh): before
# any step of any job, only amiriteorg/invincible's main gets through (a push to main, a schedule or a dispatch on main, of a
# workflow as main has it, of a commit on main) and only while the runner's egress rule holds. No pull request, whatever its
# runs-on says.
set -u
want_repo=amiriteorg/invincible
refuse() { echo "invincible-ultra: refused $*" >&2; exit 1; }
[ "${GITHUB_REPOSITORY:-}" = "$want_repo" ] || refuse "repository ${GITHUB_REPOSITORY:-?}"
case "${GITHUB_EVENT_NAME:-}" in push | schedule | workflow_dispatch) ;; *) refuse "event ${GITHUB_EVENT_NAME:-?}" ;; esac
[ "${GITHUB_REF:-}" = refs/heads/main ] || refuse "ref ${GITHUB_REF:-?}"
case "${GITHUB_WORKFLOW_REF:-}" in "$want_repo/.github/workflows/"*"@refs/heads/main") ;; *) refuse "workflow ${GITHUB_WORKFLOW_REF:-?}" ;; esac
[[ ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]] || refuse "commit ${GITHUB_SHA:-?}"
# The egress rule holds: a port this machine listens on, below loopback's ephemeral range, doesn't answer.
port=$(ss -ltnH 2> /dev/null | awk '$4 ~ /^(127\.0\.0\.1|0\.0\.0\.0|\*):[0-9]+$/ {n = split($4, a, ":"); if (a[n] + 0 < 32768) {print a[n]; exit}}')
if [ -n "$port" ] && timeout 3 bash -c "exec 3<> /dev/tcp/127.0.0.1/$port" 2> /dev/null; then
  refuse "while its egress rule doesn't hold: 127.0.0.1:$port answered"
fi
main=$(mktemp -d)
trap 'rm -rf "$main"' EXIT
git clone -q --bare --filter=tree:0 --single-branch --branch main --no-tags "https://github.com/$want_repo" "$main" 2> /dev/null ||
  refuse "${GITHUB_SHA:0:12}: main couldn't be fetched"
GIT_NO_LAZY_FETCH=1 git -C "$main" merge-base --is-ancestor "$GITHUB_SHA" main 2> /dev/null ||
  refuse "${GITHUB_SHA:0:12}: it isn't on main"
echo "invincible-ultra: $GITHUB_EVENT_NAME of ${GITHUB_SHA:0:12}, on main of $want_repo"
