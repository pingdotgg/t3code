import { describe, expect, it } from "vite-plus/test";

import {
  DIFF_EXCERPT_TRUNCATION_MARKER,
  findDiffExcerpt,
  findDiffExcerptInRows,
} from "./diffExcerpt.ts";

describe("findDiffExcerpt", () => {
  it("matches truncated excerpts across line, newline, and hunk-header cuts while keeping span", () => {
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

    // Cut right after a newline or inside a following hunk header: the preceding line stays exact.
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,3 @@\n+alpha\n${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 3),
    ).toEqual({ startIndex: 1, endIndex: 3 });
    expect(
      findDiffExcerpt(lines, `@@ -0,0 +1,2 @@\n+alpha\n@${DIFF_EXCERPT_TRUNCATION_MARKER}`, 0, 5),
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
