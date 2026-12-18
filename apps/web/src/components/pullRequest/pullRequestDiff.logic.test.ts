import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { fileChangedRanges, getFileViewedRange, isLineInFileDiff } from "./pullRequestDiff.logic";

function fileWithHunks(
  hunks: ReadonlyArray<{
    deletionStart: number;
    deletionCount: number;
    additionStart: number;
    additionCount: number;
  }>,
): FileDiffMetadata {
  return { name: "src/app.ts", hunks } as unknown as FileDiffMetadata;
}

describe("isLineInFileDiff", () => {
  const file = fileWithHunks([
    { deletionStart: 10, deletionCount: 3, additionStart: 10, additionCount: 5 },
    { deletionStart: 40, deletionCount: 0, additionStart: 42, additionCount: 2 },
  ]);

  it("includes the first line of a hunk and excludes the one past its last", () => {
    expect(isLineInFileDiff(file, "right", 10)).toBe(true);
    expect(isLineInFileDiff(file, "right", 14)).toBe(true);
    expect(isLineInFileDiff(file, "right", 15)).toBe(false);
    expect(isLineInFileDiff(file, "left", 9)).toBe(false);
    expect(isLineInFileDiff(file, "left", 12)).toBe(true);
    expect(isLineInFileDiff(file, "left", 13)).toBe(false);
  });
});

describe("getFileViewedRange", () => {
  const files = ["c.ts", "a.ts", "b.ts", "d.ts"].map((fileKey) => ({ fileKey }));

  it("includes both endpoints in displayed order in either direction", () => {
    expect(getFileViewedRange(files, "b.ts", "c.ts")).toEqual(files.slice(0, 3));
    expect(getFileViewedRange(files, "c.ts", "b.ts")).toEqual(files.slice(0, 3));
    expect(getFileViewedRange(files, "a.ts", "a.ts")).toEqual([files[1]]);
  });
});

it("reports changed spans on their own revision without treating context as changed code", () => {
  const file = {
    name: "src/app.ts",
    hunks: [
      {
        deletionStart: 10,
        additionStart: 20,
        hunkContent: [
          { type: "context", lines: 2 },
          { type: "change", deletions: 3, additions: 1 },
          { type: "context", lines: 2 },
          { type: "change", deletions: 0, additions: 2 },
        ],
      },
    ],
  } as unknown as FileDiffMetadata;
  expect(fileChangedRanges(file)).toEqual([
    { side: "left", startLine: 12, endLine: 14 },
    { side: "right", startLine: 22, endLine: 22 },
    { side: "right", startLine: 25, endLine: 26 },
  ]);
});
