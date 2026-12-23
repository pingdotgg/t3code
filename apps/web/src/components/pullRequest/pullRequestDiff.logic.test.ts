import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import {
  getFileViewedRange,
  isLineInFileDiff,
  resolveFileViewedStep,
} from "./pullRequestDiff.logic";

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

describe("resolveFileViewedStep", () => {
  const tops: Record<string, number> = { a: 0, b: 32, c: 400, d: 1200 };
  const step = (viewed: string, collapsed: string, top: number) =>
    resolveFileViewedStep(
      Object.keys(tops).map((id) => ({
        id,
        viewed: viewed.includes(id),
        collapsed: collapsed.includes(id),
      })),
      (id) => tops[id],
      { top, height: 500 },
    );

  it("marks the first file on screen still to review and moves to the next unviewed one", () => {
    expect(step("a", "a", 0)).toEqual({ mark: "b", next: "c" });
    expect(step("ac", "ac", 0)).toEqual({ mark: "b", next: "d" });
    // Only the last pixels of b are left above c.
    expect(step("a", "a", 390)).toEqual({ mark: "c", next: "d" });
  });

  it("folds an open viewed file instead of marking the one below it", () => {
    expect(step("ab", "a", 32)).toEqual({ mark: "b", next: "c" });
  });

  it("shows an unviewed file below the screen without marking it", () => {
    expect(step("abc", "abc", 0)).toEqual({ mark: null, next: "d" });
    expect(step("abcd", "abcd", 0)).toEqual({ mark: null, next: null });
  });
});
