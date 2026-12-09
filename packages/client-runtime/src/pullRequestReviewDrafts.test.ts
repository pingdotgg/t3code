import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  clearSubmittedReview,
  reviewDraftReplacement,
  pullRequestReviewKey,
  ReviewDraftDocument,
  type ReviewDraft,
} from "./pullRequestReviewDrafts.ts";
const decodeDocument = Schema.decodeUnknownSync(ReviewDraftDocument);
const comment = {
  id: "one",
  path: "renamed.ts",
  oldPath: "old.ts",
  position: { kind: "deleted" as const, oldLine: 9 },
  body: "Keep this",
  headSha: "abc",
  code: "old line",
};
const draft: ReviewDraft = {
  summary: "Review",
  comment: "Separate PR comment",
  comments: [comment],
};
describe("mobile review draft recovery", () => {
  it("recovers a line range and keeps a range changed while submission was in flight", () => {
    const ranged = {
      ...draft,
      comments: [
        {
          ...comment,
          position: { kind: "added" as const, newLine: 12 },
          startPosition: { kind: "added" as const, newLine: 9 },
        },
      ],
    };
    const recovered = decodeDocument(
      JSON.parse(JSON.stringify({ version: 1, drafts: { key: ranged } })),
    ).drafts.key!;
    expect(recovered).toEqual(ranged);
    const params = {
      environmentId: "same",
      projectId: "project",
      repository: "owner/repo",
      number: 1,
    };
    const one = pullRequestReviewKey(params, "Jake");
    expect(pullRequestReviewKey(params, "jake")).toBe(one);
    expect(pullRequestReviewKey(params, "Maria")).not.toBe(one);
    const updated = {
      ...recovered,
      comments: recovered.comments.map((entry) => ({
        ...entry,
        startPosition: { kind: "added" as const, newLine: 10 },
      })),
    };
    expect(clearSubmittedReview(updated, recovered).comments).toEqual(updated.comments);
    expect(clearSubmittedReview(recovered, recovered).comments).toEqual([]);
  });

  it("clears a submitted snapshot while retaining edits made during the request", () => {
    const current = {
      ...draft,
      summary: "New summary",
      comments: [
        { ...comment, body: "New feedback" },
        { ...comment, id: "two" },
      ],
    };
    expect(clearSubmittedReview(current, draft)).toEqual(current);
    expect(clearSubmittedReview(draft, draft)).toEqual({
      summary: "",
      comment: draft.comment,
      comments: [],
    });
  });

  it("keeps replacing an outdated draft until it is moved to the current head", () => {
    expect(reviewDraftReplacement(draft, null, "one")).toStrictEqual({});
    expect(reviewDraftReplacement(draft, "def", "one")).toStrictEqual({ draftId: "one" });
    expect(reviewDraftReplacement(draft, "abc", "one")).toStrictEqual({
      resetOnReload: { replacingDraftId: undefined },
    });
  });
});
