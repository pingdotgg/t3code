import { describe, expect, it } from "vite-plus/test";
import { buildNativeReviewDiffData } from "../review/nativeReviewDiffAdapter";
import { buildReviewParsedDiff } from "../review/reviewModel";
import {
  filterPullRequestTestFiles,
  filterPullRequestViewedFiles,
  viewedFilePaths,
} from "./pullRequestFileFilters";

function patch(path: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
}

describe("mobile PR test file filter", () => {
  it("removes whole files from the native diff while retaining source order and line anchors", () => {
    const parsed = buildReviewParsedDiff(
      ["src/first.test.ts", "src/first.ts", "src/__tests__/second.ts", "src/second.ts"]
        .map(patch)
        .join("\n"),
      "pr",
    );
    const visible = filterPullRequestTestFiles(parsed, true);
    if (parsed.kind !== "files" || visible.kind !== "files") throw new Error("Expected files");
    expect(visible.files.map((file) => file.path)).toEqual(["src/first.ts", "src/second.ts"]);
    expect(visible.fileCount).toBe(2);
    expect(visible.additions).toBe(2);
    expect(visible.deletions).toBe(2);
    expect(visible.files[0]).toBe(parsed.files[1]);
    expect(visible.files[1]).toBe(parsed.files[3]);
    const allRows = buildNativeReviewDiffData(parsed).rows;
    const visibleData = buildNativeReviewDiffData(visible);
    const visibleIds = new Set(visible.files.map((file) => file.id));
    expect(visibleData.rows).toEqual(allRows.filter((row) => visibleIds.has(row.fileId ?? "")));
    expect(filterPullRequestTestFiles(parsed, false)).toBe(parsed);
    expect(parsed.files).toHaveLength(4);
  });

  it("hides viewed files except those kept on screen", () => {
    const parsed = buildReviewParsedDiff(
      ["src/read.ts", "src/opened.ts", "src/drafted.ts", "src/unread.ts"].map(patch).join("\n"),
      "pr",
    );
    const paths = viewedFilePaths(
      parsed,
      (path) => path !== "src/unread.ts",
      (path) => path === "src/opened.ts" || path === "src/drafted.ts",
    );
    expect(paths).toEqual({
      viewed: ["src/read.ts", "src/opened.ts", "src/drafted.ts"],
      hidden: ["src/read.ts"],
    });
    const visible = filterPullRequestViewedFiles(parsed, new Set(paths.hidden));
    if (parsed.kind !== "files" || visible.kind !== "files") throw new Error("Expected files");
    expect(visible.files.map((file) => file.path)).toEqual([
      "src/opened.ts",
      "src/drafted.ts",
      "src/unread.ts",
    ]);
    expect(visible.fileCount).toBe(3);
    expect(filterPullRequestViewedFiles(parsed, new Set())).toBe(parsed);
  });
});
