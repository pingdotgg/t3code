import { describe, expect, it } from "vite-plus/test";
import {
  clearSubmittedReview,
  decodeReviewDrafts,
  pullRequestReviewKey,
  restoreFailedReply,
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
});

it("keeps an unsent reply with its own discussion and restores one that failed to post", () => {
  const params = { environmentId: "mac", projectId: "app", repository: "acme/app", number: 7 };
  const reply: ReviewDraft = { summary: "", comment: "Half a reply", comments: [] };
  const drafts = decodeReviewDrafts(
    JSON.stringify({
      version: 1,
      drafts: {
        [pullRequestReviewKey(params)]: draft,
        [pullRequestReviewKey(params, "one")]: reply,
      },
    }),
  );
  expect(drafts[pullRequestReviewKey(params)]).toEqual(draft);
  expect(drafts[pullRequestReviewKey(params, "one")]).toEqual(reply);
  expect(drafts[pullRequestReviewKey(params, "two")]).toBeUndefined();
  expect(drafts[pullRequestReviewKey({ ...params, number: 8 }, "one")]).toBeUndefined();
  expect(drafts[pullRequestReviewKey({ ...params, environmentId: "pi" }, "one")]).toBeUndefined();
  const sent = { ...reply, comment: "" };
  expect(restoreFailedReply(sent, "Half a reply")).toEqual(reply);
  expect(restoreFailedReply({ ...sent, comment: "Newer" }, "Half a reply").comment).toBe(
    "Half a reply\n\nNewer",
  );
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
