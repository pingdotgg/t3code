import { hydratePartialDiff, parsePatchFiles } from "@pierre/diffs";
import { assert, it } from "@effect/vitest";

import {
  buildDiffReviewComment,
  buildFileReviewComment,
  fileReviewCommentMatches,
  relocateDiffReviewComment,
  stackedSelectionHidesComment,
} from "./reviewCommentContext.ts";

const patch = (key: string, hunk: ReadonlyArray<string>) => {
  const file = parsePatchFiles(
    ["diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts", ...hunk].join(
      "\n",
    ),
    { cacheKeyPrefix: `review-relocate-${key}` },
  )[0]?.files[0];
  if (file === undefined) throw new Error("patch did not parse");
  return file;
};

it("a diff comment follows its lines in a file with Windows line endings, as apps/web (#58039)", () => {
  const patchAt = (key: string, start: number) =>
    patch(key, [
      `@@ -${start - 1},3 +${start - 1},3 @@`,
      " line 4",
      "-line 5",
      "+LINE 5",
      " line 6",
    ]);
  const comment = buildDiffReviewComment({
    id: "comment-crlf",
    sectionId: "diff",
    sectionTitle: "Diff",
    filePath: "src/app.ts",
    fileDiff: patchAt("crlf-partial", 5),
    range: { start: 5, side: "additions", end: 5 },
    text: "fix",
  });
  if (comment === null) throw new Error("no comment");
  const refreshed = patchAt("crlf-hydrated", 7);
  const file = (line5: string) =>
    ["new a", "new b", "line 1", "line 2", "line 3", "line 4", line5, "line 6", ""].join("\r\n");
  hydratePartialDiff("merge", refreshed, {
    oldFile: { name: "src/app.ts", contents: file("line 5") },
    newFile: { name: "src/app.ts", contents: file("LINE 5") },
  });
  const relocated = relocateDiffReviewComment(refreshed, comment);
  assert.deepStrictEqual(relocated?.selection, {
    start: 7,
    side: "additions",
    end: 7,
    endSide: "additions",
  });
  assert.notInclude(relocated?.diff ?? "", "\r");
});

it("a selection ending on a context row's left side has no comment button in stacked view, as apps/web (#56158)", () => {
  const diff = patch("stacked", ["@@ -1,3 +1,3 @@", " keep", "-old", "+new", " tail"]);
  // A split-view selection over the left column's context and deleted rows.
  assert.isTrue(stackedSelectionHidesComment(diff, { start: 2, side: "deletions", end: 3 }));
  assert.isFalse(stackedSelectionHidesComment(diff, { start: 1, side: "deletions", end: 2 }));
  assert.isFalse(stackedSelectionHidesComment(diff, { start: 1, side: "additions", end: 3 }));
});

it("a file comment quotes its lines whichever way the file breaks them, as apps/web (#68947)", () => {
  const lines = ["const a = 1;", "const b = 2;", "const c = 3;"];
  for (const lineBreak of ["\n", "\r", "\r\n"]) {
    const contents = `${lines.join(lineBreak)}${lineBreak}`;
    const comment = (startLine: number, endLine: number) =>
      buildFileReviewComment({
        id: "comment",
        filePath: "src/server.ts",
        startLine,
        endLine,
        text: "Check these",
        contents,
      });
    assert.strictEqual(comment(2, 3).diff, "const b = 2;\nconst c = 3;");
    // The empty line after the last break is the file's fourth.
    assert.strictEqual(comment(2, 4).diff, "const b = 2;\nconst c = 3;\n");
    assert.strictEqual(comment(5, 6).diff, "");
    assert.isTrue(fileReviewCommentMatches(comment(1, 2), contents));
    assert.isFalse(fileReviewCommentMatches(comment(3, 5), contents));
    assert.isFalse(fileReviewCommentMatches(comment(1, 2), contents.replace("b = 2", "b = 3")));
  }
});
