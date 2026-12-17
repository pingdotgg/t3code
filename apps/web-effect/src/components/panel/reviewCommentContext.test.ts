import { hydratePartialDiff, parsePatchFiles } from "@pierre/diffs";
import { assert, it } from "@effect/vitest";

import {
  buildDiffReviewComment,
  buildReviewCommentRenderablePatch,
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

it("a diff comment follows the lines it quotes after a refresh, as apps/web", () => {
  const before = patch("before", ["@@ -0,0 +1,3 @@", "+dup", "+keep", "+dup"]);
  const commentOn = (line: number) => {
    const comment = buildDiffReviewComment({
      id: "comment",
      sectionId: "diff",
      sectionTitle: "Diff",
      filePath: "src/app.ts",
      fileDiff: before,
      range: { start: line, side: "additions", end: line },
      text: "check this",
    });
    if (comment === null) throw new Error("no comment");
    return comment;
  };
  const at = (line: number) => ({
    start: line,
    side: "additions",
    end: line,
    endSide: "additions",
  });

  const shifted = patch("shifted", ["@@ -0,0 +1,5 @@", "+new", "+new", "+dup", "+keep", "+dup"]);
  const moved = relocateDiffReviewComment(shifted, commentOn(2));
  assert.deepStrictEqual(moved?.selection, at(4));
  assert.strictEqual(moved?.text, "check this");
  // Deleted rows above shift row indices, not line numbers; the nearer copy must not win.
  const unmoved = patch("unmoved", ["@@ -1,3 +1,3 @@", "-x", "-y", "-z", "+dup", "+keep", "+dup"]);
  assert.deepStrictEqual(relocateDiffReviewComment(unmoved, commentOn(3))?.selection, at(3));
  // Quoted lines that are gone leave the comment where it was.
  const gone = patch("gone", ["@@ -0,0 +1,1 @@", "+other"]);
  assert.isNull(relocateDiffReviewComment(gone, commentOn(2)));
});

it("a selection ending on a context row's left side has no comment button in stacked view, as apps/web (#56158)", () => {
  const diff = patch("stacked", ["@@ -1,3 +1,3 @@", " keep", "-old", "+new", " tail"]);
  // A split-view selection over the left column's context and deleted rows.
  assert.isTrue(stackedSelectionHidesComment(diff, { start: 2, side: "deletions", end: 3 }));
  assert.isFalse(stackedSelectionHidesComment(diff, { start: 1, side: "deletions", end: 2 }));
  assert.isFalse(stackedSelectionHidesComment(diff, { start: 1, side: "additions", end: 3 }));
});

it("keeps a decoded tab in the filename of a chat diff excerpt", () => {
  const filePath = "review\tnotes.ts";
  const patch = buildReviewCommentRenderablePatch({
    sectionId: "turn:1",
    filePath,
    diff: "@@ -1 +1 @@\n-before\n+after",
  });
  const [parsed] = parsePatchFiles(patch, { throwOnError: true });
  assert.strictEqual(parsed?.files[0]?.name, filePath);
});
