#!/usr/bin/env bash
# Merge current upstream T3 Code into the T4 branch in a fresh worktree.
# Conflicts are recorded with git rerere, so each resolution is done only once.
#
#   ./scripts/sync-upstream.sh
#   # resolve the listed files, then:
#   git -C ../t4-sync add -A && git -C ../t4-sync rerere && git -C ../t4-sync commit
#
# Environment:
#   UPSTREAM_REMOTE  git remote for pingdotgg/t3code (default: upstream)
#   T4_BRANCH        branch holding the T4 changes (default: main)
#   SYNC_WORKTREE    worktree path (default: <repo-parent>/t4-sync)
set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-upstream}"
T4_BRANCH="${T4_BRANCH:-main}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
SYNC_WORKTREE="${SYNC_WORKTREE:-$(dirname "$REPO_ROOT")/t4-sync}"
STAMP="$(date +%Y%m%d)"
SYNC_BRANCH="t4/sync-$STAMP"

git -C "$REPO_ROOT" config rerere.enabled true
git -C "$REPO_ROOT" config rerere.autoupdate false
git -C "$REPO_ROOT" fetch --no-tags "$UPSTREAM_REMOTE" main

if [ -e "$SYNC_WORKTREE" ]; then
  printf 'sync-upstream: %s already exists; remove it or set SYNC_WORKTREE\n' "$SYNC_WORKTREE" >&2
  exit 1
fi

git -C "$REPO_ROOT" worktree add -b "$SYNC_BRANCH" "$SYNC_WORKTREE" "$UPSTREAM_REMOTE/main"
printf 'Merging %s into %s\n' "$T4_BRANCH" "$SYNC_BRANCH"

if git -C "$SYNC_WORKTREE" merge --no-commit --no-ff "$T4_BRANCH"; then
  printf 'Clean merge. Run checks before committing:\n'
  printf '  vp run check:changed\n'
  printf '  vp test run apps/server/src/persistence/Migrations.test.ts\n'
  printf '  git -C %s commit\n' "$SYNC_WORKTREE"
  exit 0
fi

if [ -z "$(git -C "$SYNC_WORKTREE" ls-files --unmerged)" ]; then
  printf 'sync-upstream: git did not start the merge; see its message above\n' >&2
  printf '  a missing git user.name or user.email is the usual cause\n' >&2
  exit 1
fi

printf '\nConflicts (%s files):\n' "$(git -C "$SYNC_WORKTREE" diff --name-only --diff-filter=U | wc -l)"
git -C "$SYNC_WORKTREE" diff --name-only --diff-filter=U |
  awk -F/ '{print $1"/"$2}' | sort | uniq -c | sort -rn

cat <<EOF

Resolution rules:
  - Shared core files: prefer the upstream side for branding/i18n and framework code.
  - T4 feature modules (companyBrain, companyChannels, muse, connectors, agentBridge):
    keep the T4 side.
  - Preserve upstream migration IDs. Register T4-only changes separately in
    apps/server/src/persistence/T4Migrations.ts and test both histories.
  - After resolving: git -C $SYNC_WORKTREE add -A && git -C $SYNC_WORKTREE rerere
    && git -C $SYNC_WORKTREE commit, then run vp run check:changed from that worktree.
EOF
exit 1
