import { describe, expect, it } from "vite-plus/test";

import { listFeedback, newCommentsFromOthers, snapshotOf } from "./mergeRequestFeedback.logic";

const actor = (login: string) => ({ login, name: null, avatarUrl: null });
const comment = (login: string, createdAt: string, body = "Looks off") => ({
  id: `${login}-${createdAt}`,
  kind: "issue-comment" as const,
  author: actor(login),
  body,
  createdAt,
  url: null,
  path: null,
  reviewState: null,
});

describe("merge request feedback", () => {
  it("tells a new approval and a pipeline that starts failing, once", () => {
    const seen = snapshotOf({ updatedAt: "t1", checksState: "passing" }, "2026-12-09T10:00:00Z");
    expect(listFeedback(seen, { reviewDecision: "approved", checksState: "failing" })).toEqual([
      "approved",
      "pipeline-failed",
    ]);
    const after = snapshotOf(
      { updatedAt: "t2", reviewDecision: "approved", checksState: "failing" },
      "2026-12-09T10:00:00Z",
    );
    expect(listFeedback(after, { reviewDecision: "approved", checksState: "failing" })).toEqual([]);
  });

  it("counts only others' comments since the last look", () => {
    const news = newCommentsFromOthers(
      {
        comments: [
          comment("me", "2026-12-09T11:00:00Z"),
          comment("alice", "2026-12-09T09:00:00Z"),
          comment("bob", "2026-12-09T12:00:00Z"),
        ],
        reviewThreads: [],
      },
      "Me",
      "2026-12-09T10:00:00Z",
    );
    expect(news).toEqual({ count: 1, authors: ["bob"], latestAt: "2026-12-09T12:00:00Z" });
  });
});
