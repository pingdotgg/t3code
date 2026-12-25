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
