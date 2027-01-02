import { describe, expect, it } from "vite-plus/test";

import {
  DIFF_EXCERPT_TRUNCATION_MARKER,
  findDiffExcerpt,
  findDiffExcerptInRows,
} from "./diffExcerpt.ts";

describe("findDiffExcerpt", () => {
  it("keeps the copy inside an added block when earlier deletions are undone", () => {
    // Undoing one deletion moved the copies from new lines 79 and 80 to 80 and 81.
    const lines = [80, 81].map((newLineNumber, insertionOffset) => ({
      change: "add" as const,
      content: "dup",
      oldPosition: 81,
      newLineNumber,
      insertionOffset,
    }));
    const find = (newLine: number, offset?: number) =>
      findDiffExcerpt(
        lines,
        `@@ -80,0 +${newLine},1 @@\n+dup`,
        9,
        1,
        offset === undefined ? undefined : { insertionOffset: offset },
      )?.startIndex;
    expect(find(79, 0)).toBe(0);
    expect(find(80, 1)).toBe(1);
    // Older comments have no offset, so the new line decides.
    expect(find(80)).toBe(0);
  });

  it("ignores a deletion's old line number when the base file changed", () => {
    const lines = [78, 80].map((oldLineNumber) => ({
      change: "delete" as const,
      content: "dup",
      oldLineNumber,
      baseFileId: "2222222",
    }));
    const find = (baseFileId: string) =>
      findDiffExcerpt(lines, "@@ -78,1 +77,0 @@\n-dup", 1, 1, { baseFileId })?.startIndex;
    expect(find("1111111")).toBe(1);
    expect(find("22222222")).toBe(0);
  });

  it("does not take a copy from another insertion point", () => {
    const line = (oldPosition: number, newLineNumber: number) => ({
      change: "add" as const,
      content: "dup",
      oldPosition,
      newLineNumber,
    });
    const lines = [line(79, 81), line(81, 84), line(81, 85)];
    expect(findDiffExcerpt(lines, "@@ -80,0 +81,1 @@\n+dup", 8)?.startIndex).toBe(2);
  });

  it("follows a truncated excerpt and keeps its full span", () => {
    const lines = [
      { change: "add" as const, content: "inserted" },
      { change: "add" as const, content: "alpha" },
      { change: "add" as const, content: "beta-long-snapshot" },
      { change: "add" as const, content: "gamma" },
    ];

    expect(
      findDiffExcerpt(
        lines,
        `@@ -0,0 +1,3 @@\n+alpha\n+beta-long${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        0,
        3,
      ),
    ).toEqual({ startIndex: 1, endIndex: 3 });

    // Cut right after a newline: the preceding line stays exact.
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,3 @@\n+alpha\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 3),
    ).toEqual({ startIndex: 1, endIndex: 3 });
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,2 @@\n+alph\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 2),
    ).toBeNull();

    // A full-span match beats a clipped match at nearIndex when lines above were deleted.
    expect(
      findDiffExcerpt(
        [
          { change: "add", content: "snapshot-prefix-one" },
          { change: "add", content: "snapshot-prefix-two" },
        ],
        `@@ -0,0 +2,2 @@\n+snapshot-prefix${DIFF_EXCERPT_TRUNCATION_MARKER}`,
        1,
        2,
      ),
    ).toEqual({ startIndex: 0, endIndex: 1 });
  });
});

describe("findDiffExcerptInRows", () => {
  it.each([
    ["add", "@@ -80,0 +78,1 @@\n+return null;"],
    ["delete", "@@ -80,1 +79,0 @@\n-return null;"],
    ["context", "@@ -80,1 +78,1 @@\n return null;"],
    ["context", "@@ -82,1 +80,1 @@\n return null;"],
  ] as const)(
    "keeps a repeated %s row at its file line after a refresh (%#)",
    (change, excerpt) => {
      const row = (n: number, content = "return null;") => ({
        kind: "line" as const,
        change,
        oldLineNumber: change === "add" ? null : n,
        newLineNumber: change === "delete" ? null : n,
        oldPosition: change === "add" ? n + 1 : n,
        newPosition: n,
        content,
      });
      const rows = [row(10, "earlier"), row(78), row(80)];
      expect(findDiffExcerptInRows(rows, excerpt, 1).found).toEqual({ startIndex: 2, endIndex: 2 });

      // If the original line changed, fall back to the closest matching quote.
      expect(
        findDiffExcerptInRows([row(40), row(60), row(80, "changed")], excerpt, 1).found,
      ).toEqual({ startIndex: 1, endIndex: 1 });
    },
  );

  it("searches each quote once per rows array, a miss included", () => {
    let reads = 0;
    const row = (index: number, content: string) => ({
      kind: "line" as const,
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: index + 1,
      oldPosition: index,
      newPosition: index,
      get content() {
        reads += 1;
        return content;
      },
    });
    const rows = [{ kind: "hunk" as const }, row(0, "a"), row(1, "b")];

    expect(findDiffExcerptInRows(rows, "+b", 0).found).toEqual({ startIndex: 1, endIndex: 1 });
    expect(findDiffExcerptInRows(rows, "+gone", 0).found).toBeNull();
    const searched = reads;
    expect(findDiffExcerptInRows(rows, "+b", 0).found).toEqual({ startIndex: 1, endIndex: 1 });
    expect(findDiffExcerptInRows(rows, "+gone", 0).found).toBeNull();
    expect(reads).toBe(searched);

    expect(findDiffExcerptInRows([...rows], "+gone", 0).found).toBeNull();
    expect(reads).toBeGreaterThan(searched);
  });
});
