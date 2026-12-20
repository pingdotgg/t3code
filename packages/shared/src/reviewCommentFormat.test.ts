import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS as LABEL_MAX,
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS as MAX,
  ReviewCommentContextRecord,
} from "@t3tools/contracts";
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
  const isReviewCommentRecord = Schema.is(ReviewCommentContextRecord);

  it("clamps relocated diffs and labels to schema limits when line numbers grow", () => {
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
    const baseLine = line(1, content);
    const comment = buildReviewCommentContextRecord(
      {
        sectionId: "working-tree",
        sectionTitle: "Working tree",
        filePath: `${"a".repeat(LABEL_MAX - 6)}.ts`,
        lines: [baseLine],
        startIndex: 0,
        endIndex: 0,
      },
      "note",
    );
    expect(comment.diff.length).toBe(MAX);
    expect(comment.label.length).toBe(LABEL_MAX);
    expect(isReviewCommentRecord(comment)).toBe(true);

    const shiftedLines = [line(1000, content)];
    const moved = relocateReviewComment(comment, shiftedLines);
    expect(moved).not.toBeNull();
    expect(moved!.rangeLabel).toBe("+1000");
    expect(moved!.diff.length).toBe(MAX);
    expect(moved!.diff).toBe(clampReviewCommentText(`@@ -0,0 +1000,1 @@\n+${content}`, MAX));
    expect(moved!.label.length).toBeLessThanOrEqual(LABEL_MAX);
    expect(isReviewCommentRecord(moved)).toBe(true);
    expect(relocateReviewComment(moved!, shiftedLines)).toBeNull();
  });

  it("preserves omitted label when relocating without one", () => {
    const relocated = relocateReviewComment(
      {
        startIndex: 0,
        endIndex: 0,
        rangeLabel: "+1",
        diff: "@@ -0,0 +1,1 @@\n+hello",
      },
      [
        {
          kind: "line",
          change: "context",
          oldLineNumber: 1,
          newLineNumber: 1,
          oldPosition: 1,
          newPosition: 1,
          content: "top",
        },
        {
          kind: "line",
          change: "add",
          oldLineNumber: null,
          newLineNumber: 2,
          oldPosition: 2,
          newPosition: 2,
          content: "hello",
        },
      ],
    );
    expect(relocated).not.toBeNull();
    expect(relocated!.rangeLabel).toBe("+2");
    expect("label" in relocated!).toBe(false);
  });
});
