import { describe, expect, it } from "vite-plus/test";

import {
  DIFF_EXCERPT_TRUNCATION_MARKER,
  findDiffExcerpt,
  findDiffExcerptInRows,
} from "./diffExcerpt.ts";

describe("findDiffExcerpt", () => {
  const added = (newLine: number, content: string, oldPosition = 81) => ({
    change: "add" as const,
    content,
    oldPosition,
    newPosition: newLine,
    newLineNumber: newLine,
  });

  it.each([
    // Undoing one deletion moved the copies from new lines 79 and 80 to 80 and 81.
    ["an undone deletion", [added(80, "dup"), added(81, "dup")], 80, 1, 2, 1],
    // Two lines left the top of the block for an earlier one, so the copies kept their lines.
    [
      "unrelated lines moving out of the block",
      [
        added(11, "one", 11),
        added(12, "two", 11),
        added(83, "dup"),
        added(84, "A"),
        added(85, "dup"),
      ],
      83,
      2,
      6,
      2,
    ],
    // The block stayed where it was, while an earlier copy was edited and a later one added.
    [
      "other copies changing",
      [added(81, "X"), added(82, "dup"), added(83, "Y"), added(84, "dup")],
      82,
      1,
      3,
      1,
    ],
  ] as const)(
    "keeps the copy inside an added block after %s",
    (_, lines, newLine, blockOffset, blockLength, expected) => {
      const excerpt = `@@ -80,0 +${newLine},1 @@\n+dup`;
      expect(findDiffExcerpt(lines, excerpt, 4, 1, { blockOffset, blockLength })?.startIndex).toBe(
        expected,
      );
    },
  );

  it("ignores a deletion's old line number when the base file changed", () => {
    const lines = [78, 80].map((oldLineNumber) => ({
      change: "delete" as const,
      content: "dup",
      oldLineNumber,
      oldPosition: oldLineNumber,
    }));
    const find = (baseFileId: string) =>
      findDiffExcerpt(lines, "@@ -78,1 +77,0 @@\n-dup", 1, 1, { baseFileId }, "2222222")
        ?.startIndex;
    expect(find("1111111")).toBe(1);
    expect(find("22222222")).toBe(0);
  });

  it("does not take a copy from another insertion point", () => {
    const lines = [added(81, "dup", 79), added(84, "dup"), added(85, "dup")];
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
