#!/usr/bin/env bash
# Takes upstream's latest into the fork, the routine way (FORK.md, "Taking upstream's changes"):
#   1. fetches upstream and merges upstream/main into the branch it is on (never the other way, never a push);
#   2. on a conflict, lists the conflicting files and what FORK.md says the fork changed in each, and stops; a merge that
#      stops with no conflict (a fetch of upstream's files that failed) is undone, and says so;
#   3. checks what the fork holds to: the fork's own tests (the wording's rules against upstream's new source, the source
#      defaults, the release gate, the Mac's signing), the upstream files the fork edits against FORK.md's table, every file
#      under .github/ against the list of those read (fork/reviewed-github.txt), with --check that the fork's workflows
#      type-check (fork/workflows/tsconfig.json), and, with INVAPP_BUILD_HOST, a build on that machine with
#      fork/check-dist.mjs over what was built (fork/sync-ultra.sh).
# The gate of the merged commit (fork/sync-ultra.sh --gate) is the next step before any release.
# usage: fork/upstream-merge.sh            fetch, merge, check
#        fork/upstream-merge.sh --check    check only (after resolving conflicts and committing the merge)
set -euo pipefail
cd "$(dirname "$0")/.."
# FORK.md's table of upstream files edited, and nothing else of it.
edited_table() { awk '/^## Upstream files edited/ {on=1; next} /^## / {on=0} on' FORK.md; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "the tree isn't clean" >&2; exit 1; }

if [ "${1:-}" != --check ]; then
  # Into the fork's main, the daily sync's branch (upstream-sync/*), or a local inv2; never a detached head.
  case "$(git branch --show-current)" in
    main | inv2 | upstream-sync/*) ;;
    *) echo "a merge goes on main, inv2 or an upstream-sync/ branch, not '$(git branch --show-current)'" >&2; exit 1 ;;
  esac
  git fetch --no-tags upstream
  BASE=$(git merge-base HEAD upstream/main) NEW=$(git rev-parse upstream/main)
  # Merged already (a run before stopped, or failed, after its merge): its checks below run all the same.
  if [ "$BASE" = "$NEW" ]; then
    echo "upstream/main is merged already (${NEW:0:12}): checking"
  else
    echo "upstream: ${BASE:0:12} -> ${NEW:0:12}, $(git rev-list --count "$BASE..$NEW") commits"
  fi
  untracked=$(git -c core.quotePath=false ls-files --others --exclude-standard)
  if [ "$BASE" != "$NEW" ] && ! git merge --no-ff --no-edit -m "Merge upstream/main ${NEW:0:12}" upstream/main; then
    if [ -z "$(git diff --name-only --diff-filter=U)" ]; then
      # No conflict, yet no merge: git stopped partway, most often at a lazy fetch of upstream's files (a partial clone)
      # that failed, maybe after it had changed part of the tree, and a tree left so stops every later run above. It goes
      # back: git merge --abort where the merge recorded itself; where it died first (no MERGE_HEAD) the tracked files go
      # back to HEAD, as they were (the tree was clean), and an untracked file of upstream's it wrote goes.
      if git rev-parse -q --verify MERGE_HEAD > /dev/null; then git merge --abort; else git reset -q --hard HEAD; fi
      LC_ALL=C comm -13 <(printf '%s\n' "$untracked" | LC_ALL=C sort) \
        <(git -c core.quotePath=false ls-files --others --exclude-standard | LC_ALL=C sort) |
        while IFS= read -r file; do git cat-file -e "upstream/main:$file" 2> /dev/null && rm -f -- "$file"; done
      echo >&2
      echo "the merge stopped with no conflict: a fetch of upstream's files failed, most likely (git says why above)." >&2
      echo "It was undone and the tree is as it was: run again." >&2
      exit 1
    fi
    echo
    echo "conflicts:"
    git diff --name-only --diff-filter=U | while read -r file; do
      why=$(edited_table | grep -F "| \`$file\` |" | sed -n 's/^| *`[^`]*` *| *\(.*\) *|$/\1/p' | head -1)
      echo "  $file${why:+  (in the fork: $why)}"
    done
    echo
    echo "Take upstream's side of each and put the fork's line back as FORK.md says; for a file in fork/, keep the fork's."
    echo "Then: git add -A && git commit --no-edit && fork/upstream-merge.sh --check"
    exit 1
  fi
fi

BASE=$(git merge-base HEAD upstream/main)
echo "checking $(git rev-parse --short=12 HEAD) on upstream ${BASE:0:12}"
fail=0

# The upstream files the fork edits are FORK.md's table, no more and no fewer.
# Added Invincible kit files under .agents/ stay outside the table; upstream's own .agents/ files remain tracked.
edited=$(
  {
    git diff --name-only "$BASE" HEAD -- . ':!fork' ':!FORK.md' ':!.agents'
    git diff --name-only --diff-filter=a "$BASE" HEAD -- .agents
  } | sort -u
)
listed=$(edited_table | sed -n 's/^| *`\([^`]*\)` *|.*/\1/p' | sort -u)
if [ "$edited" != "$listed" ]; then
  echo "FORK.md's table and the upstream files edited differ (< edited, > listed):"
  diff <(printf '%s\n' "$edited") <(printf '%s\n' "$listed") | grep '^[<>]' || true
  fail=1
fi
echo "upstream files edited: $(printf '%s\n' "$edited" | grep -c .)"

# Every file under .github/ is one a person has read as it is: its content (git's blob id) and path are a line of
# fork/reviewed-github.txt. Workflows choose their runners and rights, and run the composite actions and scripts beside them;
# a file a merge adds or changes fails here, by name, so its pull request never lands by itself: on main it runs with main's
# rights, and a job of main's gets past the self-hosted runners' hooks.
reviewed=$(sed -e 's/#.*//' fork/reviewed-github.txt 2> /dev/null |
  awk 'NF >= 2 {blob = $1; sub(/^[^ \t]+[ \t]+/, ""); print blob "\t" $0}' | LC_ALL=C sort -u)
present=$(git ls-tree -r HEAD -- .github | awk -F '\t' '{split($1, m, " "); print m[3] "\t" $2}' | LC_ALL=C sort -u)
unread=$(LC_ALL=C comm -23 <(printf '%s\n' "$present") <(printf '%s\n' "$reviewed") | grep . || true)
if [ -n "$unread" ]; then
  echo "files under .github/ no person has read as they are (read each, then put its line in fork/reviewed-github.txt):"
  printf '%s\n' "$unread" | awk -F '\t' '{print "  " $1 "  " $2}'
  fail=1
fi
gone=$(LC_ALL=C comm -13 <(printf '%s\n' "$present") <(printf '%s\n' "$reviewed") | grep . || true)
[ -z "$gone" ] || { echo "lines of fork/reviewed-github.txt that no file is now (they may go):"; printf '%s\n' "$gone" | awk -F '\t' '{print "  " $1 "  " $2}'; }
echo ".github/: $(printf '%s\n' "$present" | grep -c .) files, $(printf '%s\n' "$unread" | grep -c .) of them unread"

# A branch's size against the fork's main, with --check: review rounds grow faster than a pull request does, so one over
# the line is split before it is opened, an idea each. A warning only: a big change can still be one idea.
if [ "${1:-}" = --check ]; then
  tracked=$(git rev-parse --abbrev-ref --symbolic-full-name 'main@{upstream}' 2> /dev/null || true)
  [ "${tracked%%/*}" = upstream ] && tracked=
  # The fork's own remote, when it has one main besides upstream's: a checkout's local main can be upstream's, kept.
  remote=$(git for-each-ref --format='%(refname:short)' 'refs/remotes/*/main' | grep -vx 'upstream/main' || true)
  [ "$(printf '%s\n' "$remote" | grep -c .)" = 1 ] || remote=
  main=
  for ref in origin/main "$tracked" "$remote" main; do
    if [ -n "$ref" ] && git rev-parse --verify --quiet "$ref^{commit}" > /dev/null; then main=$ref && break; fi
  done
  if [ -n "$main" ] && [ "$(git rev-parse HEAD)" != "$(git rev-parse "$main^{commit}")" ]; then
    # A diff that fails (a blob a partial clone hasn't fetched) is no size, not zero.
    if numstat=$(git diff --numstat "$main...HEAD" 2> /dev/null); then
      read -r files changed < <(printf '%s\n' "$numstat" | awk 'NF {f++; if ($1 != "-") n += $1 + $2} END {print f + 0, n + 0}')
      echo "branch size: $changed lines changed in $files file$([ "$files" = 1 ] || echo s) against $main"
      if [ "$changed" -gt 600 ] || [ "$files" -gt 10 ]; then
        echo "  over the split line (600 lines or 10 files): split it before opening a pull request, one idea each"
      fi
    else
      echo "branch size: unavailable (git diff against $main failed)"
    fi
  fi
fi

# The fork's own tests: what needs nothing installed runs here.
tests=(); while IFS= read -r one; do tests+=("$one"); done < <(find fork -name '*.test.ts' -not -path '*/node_modules/*' | sort)
said=$(mktemp)
# One ceiling for every test, not one of each's own (docs/internals/15_testing.md).
node --test --test-timeout=120000 "${tests[@]}" > "$said" 2>&1 || { tail -40 "$said"; fail=1; }
grep -E '^ℹ (tests|pass|fail|skipped)' "$said" || true
rm -f "$said"

# The fork's workflows load at runtime, where a type error shows only once a run reaches it: with --check (the Fork
# check) they're type-checked against the server's own types (fork/workflows/tsconfig.json) by the repository's
# compiler. The daily sync's merge installs nothing, and leaves that to its pull request's Fork check.
if [ "${1:-}" = --check ] && [ -d fork/workflows ]; then
  typed=$(mktemp)
  if [ ! -x node_modules/.bin/effect-tsgo ]; then
    echo "fork/workflows can't be type-checked: the repository's dependencies aren't installed (vp i)"
    fail=1
  elif node_modules/.bin/effect-tsgo tsrs --noEmit -p fork/workflows/tsconfig.json > "$typed" 2>&1; then
    echo "fork/workflows: type-checked"
  else
    echo "fork/workflows doesn't type-check (fork/workflows/tsconfig.json):"
    grep -E 'error TS' "$typed" | sed 's/^/  /' || sed 's/^/  /' "$typed"
    fail=1
  fi
  rm -f "$typed"
fi

if [ -n "${INVAPP_BUILD_HOST:-}" ]; then
  # Built from the commit, as a release would be, and looked through (fork/ultra/build.sh ends in fork/check-dist.mjs).
  fork/sync-ultra.sh "inv2-merge-$(git rev-parse --short=12 HEAD)" || fail=1
else
  echo "not built: with INVAPP_BUILD_HOST=root@<host>, the build and fork/check-dist.mjs run there"
fi
[ $fail = 0 ] && echo "merge checks passed; next: INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh --gate" || { echo "merge checks failed"; exit 1; }
