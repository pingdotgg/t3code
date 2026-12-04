#!/usr/bin/env bash
# Takes upstream's latest into the fork, the routine way (FORK.md, "Taking upstream's changes"):
#   1. fetches upstream and merges upstream/main into the branch it is on (never the other way, never a push);
#   2. on a conflict, lists the conflicting files and what FORK.md says the fork changed in each, and stops;
#   3. checks what the fork holds to: the fork's own tests (the wording's rules against upstream's new source, the source
#      defaults, the release gate, the Mac's signing), the upstream files the fork edits against FORK.md's table, and, with
#      INVAPP_BUILD_HOST, a build on that machine with fork/check-dist.mjs over what was built (fork/sync-ultra.sh).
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
  if [ "$BASE" != "$NEW" ] && ! git merge --no-ff --no-edit -m "Merge upstream/main ${NEW:0:12}" upstream/main; then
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
edited=$(git diff --name-only "$BASE" HEAD -- . ':!fork' ':!FORK.md' | sort)
listed=$(edited_table | sed -n 's/^| *`\([^`]*\)` *|.*/\1/p' | sort -u)
if [ "$edited" != "$listed" ]; then
  echo "FORK.md's table and the upstream files edited differ (< edited, > listed):"
  diff <(printf '%s\n' "$edited") <(printf '%s\n' "$listed") | grep '^[<>]' || true
  fail=1
fi
echo "upstream files edited: $(printf '%s\n' "$edited" | grep -c .)"
# The count FORK.md gives above the table is the table's.
said=$(edited_table | sed -n 's/^\([0-9][0-9]*\) files, one row each.*/\1/p')
rows=$(printf '%s\n' "$listed" | grep -c .)
[ "$said" = "$rows" ] || { echo "FORK.md says ${said:-no number of} files above a table of $rows"; fail=1; }

# The fork's own tests: what needs nothing installed runs here.
tests=(); while IFS= read -r one; do tests+=("$one"); done < <(find fork -name '*.test.ts' -not -path '*/node_modules/*' | sort)
said=$(mktemp)
node --test "${tests[@]}" > "$said" 2>&1 || { tail -40 "$said"; fail=1; }
grep -E '^ℹ (tests|pass|fail|skipped)' "$said" || true
rm -f "$said"

if [ -n "${INVAPP_BUILD_HOST:-}" ]; then
  # Built from the commit, as a release would be, and looked through (fork/ultra/build.sh ends in fork/check-dist.mjs).
  fork/sync-ultra.sh "inv2-merge-$(git rev-parse --short=12 HEAD)" || fail=1
else
  echo "not built: with INVAPP_BUILD_HOST=root@<host>, the build and fork/check-dist.mjs run there"
fi
[ $fail = 0 ] && echo "merge checks passed; next: INVAPP_BUILD_HOST=root@<host> fork/sync-ultra.sh --gate" || { echo "merge checks failed"; exit 1; }
