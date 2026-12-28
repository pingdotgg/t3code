import type { GitHistoryFileContents, GitHistoryMutationAction } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

function createHistoryBrowserFixture() {
  const sha = "a".repeat(40);
  const committedAt = new Date(2026, 0, 1, 14, 5, 30).toISOString();
  const authoredAt = new Date(2026, 0, 1, 9, 15, 10).toISOString();
  const commit = {
    sha,
    parents: ["b".repeat(40), "c".repeat(40)],
    author: "Ada",
    authorEmail: "ada@example.test",
    authoredAt,
    committer: "Ada",
    committerEmail: "ada@example.test",
    committedAt,
    subject: "Add greeting",
  };
  return {
    sha,
    commit,
    canWrite: false,
    mutations: [] as GitHistoryMutationAction[],
    hasConflict: false,
    repository: {
      root: "/repo",
      head: sha,
      branch: "main",
      shallow: false,
      refs: [
        { name: "refs/heads/main", sha, kind: "local" as const, upstream: "origin/main" },
        { name: "refs/remotes/origin/main", sha, kind: "remote" as const },
      ],
      remotes: ["origin", "upstream"],
      truncated: false,
      userName: "Ada",
      userEmail: "ada@example.test",
    },
    detail: {
      commit,
      message: "Add greeting\n\n" + "A complete explanation.\n".repeat(12),
      parent: commit.parents[1]!,
      comparisonUnavailable: false,
      files: [
        { path: "src/hello.txt", oldPath: null, status: "M" },
        { path: "bye.txt", oldPath: "goodbye.txt", status: "R" },
      ],
      truncated: false,
    },
    patch:
      "diff --git a/src/hello.txt b/src/hello.txt\nindex 1111111..2222222 100644\n--- a/src/hello.txt\n+++ b/src/hello.txt\n@@ -3,3 +3,3 @@ line 2 unchanged\n line 3 unchanged\n-old greeting\n+hello world\n line 5 unchanged\n",
    oldContents:
      "line 1 from start\nline 2 unchanged\nline 3 unchanged\nold greeting\nline 5 unchanged\nline 6 to eof\n",
    newContents:
      "line 1 from start\nline 2 unchanged\nline 3 unchanged\nhello world\nline 5 unchanged\nline 6 to eof\n",
    workingTreeClean: {
      changes: [
        {
          path: "src/hello.txt",
          oldPath: null,
          status: "M" as const,
          staged: false,
          unstaged: true,
        },
      ],
      unversioned: [
        { path: "notes.txt", oldPath: null, status: "?" as const, staged: false, unstaged: true },
      ],
      conflict: null,
      stashes: [
        {
          ref: "stash@{0}",
          index: 0,
          branch: "main",
          message: "WIP on main",
          createdAt: committedAt,
        },
      ],
      headMessage: "Add greeting\n\nPrevious body",
      truncated: false,
    },
  };
}

export const historyBrowserFixture = createHistoryBrowserFixture();

export const loadedFileContents = AsyncResult.success<GitHistoryFileContents, Error>({
  oldContents: historyBrowserFixture.oldContents,
  newContents: historyBrowserFixture.newContents,
  isBinary: false,
  truncated: false,
});

export const fileContentsResultAtom = Atom.make<
  AsyncResult.AsyncResult<GitHistoryFileContents, Error>
>(loadedFileContents).pipe(Atom.keepAlive);
