import { describe, expect, it } from "vite-plus/test";
import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import type { ReviewParsedDiff } from "../review/reviewModel";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  combinePullRequestDiffPages,
  getCachedPullRequestDiffPages,
  retainPullRequestDiffPage,
  withWithheldFiles,
  type WithheldFileLoad,
} from "./pullRequestDiffPages";

const GITHUB = sourceControlClients.get("github").changeRequest;

function diff(path: string): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
    truncated: false,
    nextCursor: null,
  };
}

function withheldDiff(): PullRequestDiffResult {
  return {
    patch: "diff --git a/large.ts b/large.ts\n--- a/large.ts\n+++ b/large.ts\n",
    truncated: true,
    nextCursor: null,
    omittedFileStats: [{ path: "large.ts", additions: 3000, deletions: 1800 }],
  };
}

describe("paged mobile pull request diffs", () => {
  it("combines normal and withheld pages and refreshes counts with unchanged patch text", () => {
    const first = { ...diff("first.ts"), nextCursor: "second" };
    const withheld = withheldDiff();
    const cache = new WeakMap<PullRequestDiffResult, ReviewParsedDiff>();
    const pages = retainPullRequestDiffPage(
      retainPullRequestDiffPage([], null, first),
      "second",
      withheld,
    );
    const before = combinePullRequestDiffPages(pages, cache, "pr", GITHUB);
    if (before.kind !== "files") throw new Error("Expected structured diff");
    expect(before.files.map((file) => [file.path, file.additions, file.deletions])).toEqual([
      ["first.ts", 1, 1],
      ["large.ts", 3000, 1800],
    ]);
    expect(before.additions).toBe(3001);
    expect(before.deletions).toBe(1801);

    const refreshed = retainPullRequestDiffPage(pages, "second", {
      ...withheld,
      omittedFileStats: [{ path: "large.ts", additions: 4000, deletions: 2000 }],
    });
    const after = combinePullRequestDiffPages(refreshed, cache, "pr", GITHUB);
    if (after.kind !== "files") throw new Error("Expected structured diff");
    expect(after.files[0]).toBe(before.files[0]);
    expect(after.files[1]?.id).toBe(before.files[1]?.id);
    expect(after.files[1]).toMatchObject({ additions: 4000, deletions: 2000, rows: [] });
    expect(after.additions).toBe(4001);
    expect(after.deletions).toBe(2001);
    expect(after.notice).toBe(before.notice);
    expect(before.additions).toBe(3001);
  });

  it("counts whitespace changes that hide whitespace leaves out of the rows", () => {
    const pages = [
      {
        cursor: null,
        result: {
          patch: [
            "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-one\n-two\n+  one\n+three\n",
            "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-same\n+  same\n",
          ].join(""),
          truncated: false,
          nextCursor: null,
        },
      },
    ];
    const github = sourceControlClients.get("github").changeRequest;
    const parsed = getCachedPullRequestDiffPages(pages, "pr", github, undefined, "", true);
    expect(parsed).toMatchObject({
      additions: 3,
      deletions: 3,
      files: [
        { path: "a.ts", additions: 2, deletions: 2 },
        { path: "b.ts", additions: 1, deletions: 1 },
      ],
    });
  });

  it("discards later pages when a refreshed page changes", () => {
    const first = diff("first.ts");
    const pages = retainPullRequestDiffPage(
      retainPullRequestDiffPage([], null, first),
      "second",
      diff("second.ts"),
    );
    expect(retainPullRequestDiffPage(pages, null, first)).toBe(pages);
    expect(retainPullRequestDiffPage(pages, null, { ...first })).toBe(pages);
    const refreshed = retainPullRequestDiffPage(pages, null, diff("changed.ts"));
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]?.result.patch).toContain("changed.ts");
  });

  it("swaps a loaded withheld file in under its id and says what a tap does for the rest", () => {
    const pages = [{ cursor: null, result: withheldDiff() }];
    const parsed = combinePullRequestDiffPages(pages, new WeakMap(), "pr", GITHUB);
    if (parsed.kind !== "files") throw new Error("Expected structured diff");
    const placeholder = parsed.files[0];
    let merged: ReviewParsedDiff = parsed;
    const fileWith = (load: WithheldFileLoad | undefined, canLoad = true) => {
      merged = withWithheldFiles(
        parsed,
        new Map(load === undefined ? [] : [["large.ts", load]]),
        canLoad,
        "pr",
      );
      return merged.kind === "files" ? merged.files[0] : undefined;
    };
    expect(fileWith(undefined)).toMatchObject({
      notice: "Diff too large to display. Tap to load it.",
      noticeTone: "warning",
      noticeActionable: true,
    });
    expect(fileWith(undefined, false)).toMatchObject({
      notice: "Diff too large to display here.",
      noticeActionable: false,
    });
    expect(fileWith({ status: "loading" })).toMatchObject({ noticeActionable: false });
    expect(fileWith({ status: "error" })).toMatchObject({
      notice: "Couldn't load this diff. Tap to try again.",
      noticeActionable: true,
    });
    const loaded = fileWith({ status: "loaded", result: diff("large.ts") });
    expect(loaded).toMatchObject({ id: placeholder?.id, path: "large.ts" });
    expect(loaded?.notice).toBeUndefined();
    expect(loaded?.rows.length).toBeGreaterThan(0);
    // The totals follow the loaded file, which may have changed since the page was read.
    expect(merged).toMatchObject({ additions: 1, deletions: 1 });
  });
});
