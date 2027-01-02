import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS as LABEL_MAX,
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS as MAX,
  ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildReviewCommentContextRecord,
  clampReviewCommentText,
  relocateReviewComment,
} from "./reviewCommentFormat.ts";

function fileQuoteDiff(contents: ReadonlyArray<string>): string {
  const lines = contents.map((content, index) => ({
    change: "context" as const,
    oldLineNumber: index + 1,
    newLineNumber: index + 1,
    oldPosition: index,
    newPosition: index,
    content,
  }));
  return buildReviewCommentContextRecord(
    {
      sectionId: "file:src/big.ts",
      sectionTitle: "File comment",
      filePath: "src/big.ts",
      lines,
      startIndex: 0,
      endIndex: lines.length - 1,
    },
    "",
  ).diff;
}

describe("file quote diff", () => {
  it("matches clamping the whole joined selection around the size limit", () => {
    const selections = [
      ["x".repeat(MAX + 500)],
      ["a".repeat(MAX), "b".repeat(10)],
      ["a".repeat(MAX - 1), "b"],
      ["a".repeat(MAX - 20), "😀".repeat(20)],
      ["a".repeat(MAX - 1)],
      ["a".repeat(MAX / 2), "b".repeat(MAX / 2 - 1)],
      ["a".repeat(MAX / 2), "", "b".repeat(MAX / 2)],
    ];
    for (const contents of selections) {
      expect(fileQuoteDiff(contents)).toBe(clampReviewCommentText(contents.join("\n"), MAX));
    }
  });
});

describe("relocateReviewComment", () => {
  it("keeps a comment on its own copy of a repeated line when an edit elsewhere shifts the rows", () => {
    const rows = (patch: ReadonlyArray<string>) => {
      let oldLine = 0;
      let newLine = 0;
      return patch.map((text) => {
        const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(text);
        if (header) {
          oldLine = Number(header[1]) + (header[2] === "0" ? 1 : 0);
          newLine = Number(header[3]) + (header[4] === "0" ? 1 : 0);
          return { kind: "hunk" as const };
        }
        const change = text[0] === "+" ? "add" : text[0] === "-" ? "delete" : "context";
        const row = {
          kind: "line" as const,
          change,
          oldLineNumber: change === "add" ? null : oldLine,
          newLineNumber: change === "delete" ? null : newLine,
          oldPosition: oldLine,
          newPosition: newLine,
          content: text.slice(1),
        } as const;
        if (change !== "add") oldLine += 1;
        if (change !== "delete") newLine += 1;
        return row;
      });
    };
    const rowAfterRefresh = (
      startIndex: number,
      before: string[],
      after: string[],
      bases: [string?, string?] = [],
    ) => {
      const comment = buildReviewCommentContextRecord(
        {
          sectionId: "working-tree",
          sectionTitle: "Working tree",
          filePath: "src/app.ts",
          lines: rows(before).filter((row) => row.kind === "line"),
          startIndex,
          endIndex: startIndex,
          baseFileId: bases[0],
        },
        "check this",
      );
      return (relocateReviewComment(comment, rows(after), bases[1]) ?? comment).startIndex;
    };

    // A changed line above adds rows, so the first copy takes the second copy's row index.
    expect(
      rowAfterRefresh(
        4,
        ["@@ -80,4 +80,4 @@", "-a", "+dup", " }", "-b", "+dup", " }"],
        [
          "@@ -9,2 +9,2 @@",
          "-m",
          "+M",
          " n",
          "@@ -80,4 +80,4 @@",
          "-a",
          "+dup",
          " }",
          "-b",
          "+dup",
          " }",
        ],
      ),
    ).toBe(7);
    expect(
      rowAfterRefresh(
        3,
        ["@@ -1,5 +1,3 @@", " a", " b", "-dup", "-dup", " c"],
        ["@@ -1,5 +1,4 @@", " a", "+x", " b", "-dup", "-dup", " c"],
      ),
    ).toBe(4);
    // The block moved and grew at its end: the first copy now has the saved new line.
    expect(
      rowAfterRefresh(
        4,
        ["@@ -1,4 +1,5 @@", " a", "-x", " b", "+dup", "+dup", " c"],
        ["@@ -1,4 +1,7 @@", " a", " x", " b", "+dup", "+dup", "+tail", " c"],
      ),
    ).toBe(4);
    // Lines directly above join or leave the block while the commented line stays put.
    expect(
      rowAfterRefresh(
        5,
        ["@@ -1,4 +1,6 @@", " top", "-A", "+a", " B", "+dup", "+dup", " bottom"],
        ["@@ -1,4 +1,6 @@", " top", " A", "-B", "+b", "+dup", "+dup", " bottom"],
      ),
    ).toBe(5);
    expect(
      rowAfterRefresh(
        5,
        ["@@ -1,3 +1,8 @@", " a", "-p", "+P", "+if", "+go", "+}", "+if", "+go", "+}", " z"],
        ["@@ -1,3 +1,8 @@", " a", " p", "+if", "+go", "+}", "+if", "+go", "+}", " z"],
      ),
    ).toBe(4);
    // A partial commit moves only the old side: the other copy takes the saved old position.
    expect(
      rowAfterRefresh(
        4,
        ["@@ -1,3 +1,6 @@", "+x", " top", "+dup", " middle", "+dup", " bottom"],
        ["@@ -1,4 +1,6 @@", " x", " top", "+dup", " middle", "+dup", " bottom"],
        ["aaaaaaa", "bbbbbbb"],
      ),
    ).toBe(4);
    // The base moved under adjacent deletions: the first copy now has both saved line numbers.
    expect(
      rowAfterRefresh(
        4,
        ["@@ -1,5 +1,4 @@", " a", "+x", " b", "-dup", "-dup", " c"],
        ["@@ -1,6 +1,4 @@", " a", " x", " b", "-dup", "-dup", " c"],
      ),
    ).toBe(4);
  });

  it("clamps relocated diffs and labels to schema limits when line numbers grow", () => {
    const isReviewCommentRecord = Schema.is(ReviewCommentContextRecord);
    const line = (lineNumber: number, content: string) => ({
      kind: "line" as const,
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: lineNumber,
      oldPosition: 1,
      newPosition: lineNumber,
      content,
    });
    const content = "x".repeat(MAX - "@@ -0,0 +1,1 @@\n+".length);
    const comment = buildReviewCommentContextRecord(
      {
        sectionId: "working-tree",
        sectionTitle: "Working tree",
        filePath: `${"a".repeat(LABEL_MAX - 6)}.ts`,
        lines: [line(1, content)],
        startIndex: 0,
        endIndex: 0,
      },
      "note",
    );
    expect(isReviewCommentRecord(comment)).toBe(true);

    const moved = relocateReviewComment(comment, [line(1000, content)]);
    expect(moved?.rangeLabel).toBe("+1000");
    expect(isReviewCommentRecord(moved)).toBe(true);

    const movedAgain = relocateReviewComment(moved!, [line(1001, content)]);
    expect(movedAgain?.rangeLabel).toBe("+1001");
    expect(isReviewCommentRecord(movedAgain)).toBe(true);
  });
});
