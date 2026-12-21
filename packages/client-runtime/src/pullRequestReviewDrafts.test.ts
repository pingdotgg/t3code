import { describe, expect, it } from "vite-plus/test";
import {
  canSaveReviewComment,
  clearSubmittedReview,
  decodeReviewDrafts,
  reviewCommentDetailTarget,
  reviewDraftReplacement,
  type ReviewDraft,
} from "./pullRequestReviewDrafts.ts";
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

  it("saves a line comment only against a head the host has just confirmed", () => {
    const target = { environmentId: "environment", input: { repository: "owner/repo", number: 1 } };
    expect(reviewCommentDetailTarget(target).input).toStrictEqual({
      ...target.input,
      allowStale: false,
    });
    const settled = {
      draftsReady: true,
      body: "Rename this",
      headSha: "abc",
      detail: { headSha: "abc" },
      detailPending: false,
      detailError: null,
      canInlineComment: true,
    };
    expect(canSaveReviewComment(settled)).toBe(true);
    expect(canSaveReviewComment({ ...settled, detailPending: true })).toBe(false);
    expect(canSaveReviewComment({ ...settled, detailError: "rate limited" })).toBe(false);
    expect(canSaveReviewComment({ ...settled, detail: { headSha: "def" } })).toBe(false);
  });
});

describe("decodeReviewDrafts", () => {
  it("starts empty only when the file is missing", () => {
    expect(decodeReviewDrafts(undefined)).toEqual({});
    const drafts = { key: draft };
    expect(decodeReviewDrafts(JSON.stringify({ version: 1, drafts }))).toEqual(drafts);
  });

  it.each([
    ["truncated JSON", '{"version":1,"drafts":'],
    ["a newer version", '{"version":2,"drafts":{}}'],
    ["a malformed draft", '{"version":1,"drafts":{"key":{"summary":1}}}'],
  ])("throws on %s so saved drafts are not overwritten", (_, raw) => {
    expect(() => decodeReviewDrafts(raw)).toThrow();
  });
});
