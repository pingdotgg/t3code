#!/usr/bin/env bash
# Merges upstream's newest nightly tag into the fork's main and pushes it.
# .github/fork/daily-sync.md drives it. Needs an `upstream` remote for
# pingdotgg/t3code.
#
# Exit codes:
#   0  main already has the newest tag, or the clean merge was pushed
#   3  the merge conflicts; it is left in progress for resolution
#   4  a sync-conflict PR is still open, so nothing was merged
#   1  anything else
#
# Prints `previous=<tag>` and `latest=<tag>` so the caller can review the
# upstream range.

set -Eeuo pipefail
# The quiet git commands would otherwise fail without saying which one did.
trap 'echo "sync: failed: $BASH_COMMAND" >&2' ERR

FORK_REPO=tebiggs/t3code
TAG_FILE=.github/fork/upstream-tag

# Run before the merged workspace has dependencies. Even an entirely mechanical
# resolution goes through the sync PR and its exact budget and translation checks.
resolve_fork_json() {
  node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const budget = "apps/server/src/provider/agentContextBudget.json";
const catalog = /^apps\/(mobile|web)\/src\/i18n\/translations\/[\w-]+\.json$/;
for (const file of git("diff", "--name-only", "--diff-filter=U", "-z").split("\0")) {
  if (file !== budget && !catalog.test(file)) continue;
  const stages = git("ls-files", "-u", "--", file).trim().split("\n");
  if (stages.length !== 3 || stages.some((line) => !line.startsWith("100644 "))) continue;
  const [base, ours, theirs] = [1, 2, 3].map((stage) => JSON.parse(git("show", `:${stage}:${file}`)));
  const merged = Object.create(null);
  let conflict = false;
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours), ...Object.keys(base)])) {
    const [a, b, c] = [base, ours, theirs].map((obj) => Object.hasOwn(obj, key) ? obj[key] : undefined);
    if (file === budget && key === "mcpToolListJsonBytes") {
      if (![a, b, c].every(Number.isSafeInteger) || b - a !== 32) conflict = true;
      else merged[key] = c + (b - a);
    } else if (equal(a, b) || equal(b, c)) merged[key] = c;
    else if (file !== budget && equal(a, c)) merged[key] = b;
    else conflict = true;
  }
  if (conflict || (file === budget && !Object.hasOwn(merged, "mcpToolListJsonBytes"))) continue;
  writeFileSync(file, JSON.stringify(merged, null, 2) + "\n");
  git("add", "--", file);
  console.log("sync: resolved", file);
}
JS
}

main() {
  cd "$(git rev-parse --show-toplevel)"
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "sync: the worktree has local changes; resolve or discard them first" >&2
    exit 1
  fi

  # A later merge on top of an unmerged resolution would conflict the same way.
  local open_pr
  open_pr="$(gh pr list --repo "$FORK_REPO" --state open --limit 1000 --json number,headRefName \
    --jq '[.[] | select(.headRefName | startswith("sync-conflict/")) | .number] | first // empty')"
  if [[ -n "$open_pr" ]]; then
    echo "sync: waiting on sync-conflict PR #$open_pr"
    exit 4
  fi

  git fetch --quiet origin main
  local latest current
  latest="$(git ls-remote --tags --refs upstream 'refs/tags/v*-nightly.*' |
    sed 's#.*refs/tags/##' | sort -V | tail -n 1)"
  current="$(git show "origin/main:$TAG_FILE" | tr -d '[:space:]')"
  if [[ -z "$latest" || -z "$current" ]]; then
    echo "sync: could not read the upstream nightly tags or $TAG_FILE" >&2
    exit 1
  fi
  echo "previous=$current"
  echo "latest=$latest"
  if [[ "$latest" == "$current" ]]; then
    echo "sync: main already has $latest"
    exit 0
  fi

  git fetch --quiet --no-tags upstream \
    "refs/tags/$latest:refs/tags/$latest" "refs/tags/$current:refs/tags/$current"
  git checkout --quiet --detach origin/main

  # --no-ff even when main has no fork commits, so the tag file lands in a merge commit.
  if ! git merge --quiet --no-ff --no-commit "$latest"; then
    # Exit 3 promises a merge stopped on conflicts. Any other refusal, such as
    # unrelated histories, leaves nothing to resolve.
    if [[ -z "$(git ls-files --unmerged)" ]]; then
      echo "sync: merging $latest failed without conflicts" >&2
      git merge --abort 2>/dev/null || true
      exit 1
    fi
    printf '%s\n' "$latest" > "$TAG_FILE"
    git add "$TAG_FILE"
    resolve_fork_json
    echo "sync: remaining conflicts merging $latest:"
    git diff --name-only --diff-filter=U
    exit 3
  fi

  printf '%s\n' "$latest" > "$TAG_FILE"
  git add "$TAG_FILE"
  git commit --quiet \
    -m "chore(fork): merge upstream $latest" \
    -m "Co-Authored-By: Claude <noreply@anthropic.com>"
  # Not forced: if main moved since the fetch, this fails and the next run retries.
  git push --quiet origin HEAD:refs/heads/main
  echo "sync: pushed $(git rev-parse --short=8 HEAD) to main"
}

# Wrapped in main so bash parses the whole file before the checkout above can replace it.
main "$@"
