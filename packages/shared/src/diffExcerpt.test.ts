import { describe, expect, it } from "vite-plus/test";

import { findDiffExcerptInRows } from "./diffExcerpt.ts";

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
