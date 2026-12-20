import { assert, describe, it } from "@effect/vitest";

import { cutLineNoteStart, findDiffExcerptInRows } from "./diffCutLines.ts";

describe("cutLineNoteStart", () => {
  it.each(["", "\r"])("finds the note without counting the line ending %j", (ending) => {
    assert.strictEqual(cutLineNoteStart(`😀ab …[1,000 more characters]${ending}`), 5);
    assert.isNull(cutLineNoteStart(`😀ab${ending}`));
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

    assert.deepStrictEqual(findDiffExcerptInRows(rows, "+b", 0).found, {
      startIndex: 1,
      endIndex: 1,
    });
    assert.isNull(findDiffExcerptInRows(rows, "+gone", 0).found);
    const searched = reads;
    assert.deepStrictEqual(findDiffExcerptInRows(rows, "+b", 0).found, {
      startIndex: 1,
      endIndex: 1,
    });
    assert.isNull(findDiffExcerptInRows(rows, "+gone", 0).found);
    assert.strictEqual(reads, searched);

    assert.isNull(findDiffExcerptInRows([...rows], "+gone", 0).found);
    assert.isAbove(reads, searched);
  });
});
