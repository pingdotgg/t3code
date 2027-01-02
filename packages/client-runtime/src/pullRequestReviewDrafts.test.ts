import { describe, expect, it } from "vite-plus/test";
import {
  clearSubmittedReview,
  decodeReviewDrafts,
  EMPTY_REVIEW_DRAFT,
  mergeRestoredReviewDrafts,
  pullRequestReviewKey,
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
  it("preserves replies edited or cleared during restoration without losing other drafts", () => {
    const saved = {
      review: draft,
      edited: { ...EMPTY_REVIEW_DRAFT, comment: "Older reply" },
      cleared: { ...EMPTY_REVIEW_DRAFT, comment: "Sent reply" },
    };
    const typed = {
      edited: { ...EMPTY_REVIEW_DRAFT, comment: "New reply" },
      cleared: EMPTY_REVIEW_DRAFT,
      new: { ...EMPTY_REVIEW_DRAFT, comment: "Another reply" },
    };

    expect(mergeRestoredReviewDrafts(saved, {})).toBe(saved);
    expect(mergeRestoredReviewDrafts(saved, typed)).toEqual({ review: draft, ...typed });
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

it("keys an unsent reply by its discussion, apart from the review and other discussions", () => {
  const params = { environmentId: "mac", projectId: "app", repository: "acme/app", number: 7 };
  // Drafts already saved on a device use this key.
  expect(pullRequestReviewKey(params)).toBe('["mac","app","","acme/app",7]');
  expect(pullRequestReviewKey(params, "one")).not.toBe(pullRequestReviewKey(params));
  expect(pullRequestReviewKey(params, "one")).not.toBe(pullRequestReviewKey(params, "two"));
});

describe("decodeReviewDrafts", () => {
  it("finds and keeps every draft saved when keys kept the repository's case", () => {
    // Keys as written by the version that did not lower-case them.
    const raw = JSON.stringify({
      version: 1,
      drafts: {
        '["mac","App","GitHub.com","TanStack/query",7]': draft,
        '["mac","App","github.com","tanstack/query",7]': {
          summary: "From the link",
          comment: draft.comment,
          comments: [{ ...comment, id: "two" }],
        },
        '["mac","App","github.com","TanStack/query",7,"PRRT_Ab"]': {
          ...EMPTY_REVIEW_DRAFT,
          comment: "Reply",
        },
        // Not this key's shape, so they stay as they are.
        '["mac","App","github.com","TanStack/query",7,"PRRT_Ab","more"]': draft,
        constructor: draft,
      },
    });
    const params = {
      environmentId: "mac",
      projectId: "App",
      host: "github.com",
      repository: "TanStack/query",
      number: 7,
    };
    const restored = decodeReviewDrafts(raw);
    expect(restored).toEqual({
      [pullRequestReviewKey(params)]: {
        summary: "Review\n\nFrom the link",
        comment: draft.comment,
        comments: [comment, { ...comment, id: "two" }],
      },
      [pullRequestReviewKey({ ...params, repository: "tanstack/query" }, "PRRT_Ab")]: {
        ...EMPTY_REVIEW_DRAFT,
        comment: "Reply",
      },
      '["mac","App","github.com","TanStack/query",7,"PRRT_Ab","more"]': draft,
      constructor: draft,
    });
    // The saved result reads back unchanged.
    expect(decodeReviewDrafts(JSON.stringify({ version: 1, drafts: restored }))).toEqual(restored);
  });

  it("starts empty only when the file is missing and preserves path whitespace", () => {
    expect(decodeReviewDrafts(undefined)).toEqual({});
    const spacedComment = { ...comment, path: " renamed.ts ", oldPath: " old.ts " };
    const drafts = { key: { ...draft, comments: [comment, spacedComment] } };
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
