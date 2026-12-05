import { describe, expect, it } from "vite-plus/test";

import { type PendingReviewComment, unchangedCommentMoves } from "./pullRequestReviewStore";

const comment = (id: string, path: string, extra: Partial<PendingReviewComment>) =>
  ({ id, path, body: id, position: { newLine: 1 }, ...extra }) as PendingReviewComment;

describe("unchangedCommentMoves", () => {
  it("moves only older comments whose file diff a push left unchanged", () => {
    const comments = [
      comment("untouched", "src/a.ts", { headSha: "A", fileVersion: 1 }),
      comment("changed", "src/b.ts", { headSha: "A", fileVersion: 2 }),
      comment("legacy", "src/a.ts", {}),
      comment("guide", "src/a.ts", { headSha: "A" }),
      comment("current", "src/a.ts", { headSha: "B", fileVersion: 1 }),
    ];
    const heads = new Map([
      ["src/a.ts", "B"],
      ["src/b.ts", "B"],
    ]);
    const versions = new Map([
      ["src/a.ts", 1],
      ["src/b.ts", 3],
    ]);

    expect(unchangedCommentMoves(comments, "B", heads, versions)).toEqual(["untouched"]);
    // Never back to an older head, which two tabs on different heads would trade forever.
    expect(unchangedCommentMoves(comments, "A", heads, versions)).toEqual([]);
  });
});
