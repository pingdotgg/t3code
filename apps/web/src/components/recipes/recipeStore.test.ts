import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  readReviewPass,
  reviewPassKey,
  setPendingRecipe,
  takePendingRecipe,
  useReviewPassStore,
} from "./recipeStore";

const ref = scopeThreadRef("env" as EnvironmentId, "thread" as ThreadId);

describe("recipeStore", () => {
  it("hands a pending recipe to the first send only", () => {
    setPendingRecipe(ref, { linkPullRequestUrl: "https://github.com/a/b/pull/1" });
    expect(takePendingRecipe(scopeThreadRef("env" as EnvironmentId, "other" as ThreadId))).toBe(
      undefined,
    );
    expect(takePendingRecipe(ref)).toEqual({ linkPullRequestUrl: "https://github.com/a/b/pull/1" });
    expect(takePendingRecipe(ref)).toBeUndefined();
  });

  it("keeps every link a draft collects before its send", () => {
    setPendingRecipe(ref, { linkPullRequestUrl: "https://github.com/a/b/pull/1" });
    setPendingRecipe(ref, { reviewPass: { pullRequestUrl: "u", headSha: "abc" } });
    expect(takePendingRecipe(ref)).toEqual({
      linkPullRequestUrl: "https://github.com/a/b/pull/1",
      reviewPass: { pullRequestUrl: "u", headSha: "abc" },
    });
  });

  it("keys review passes by the pull request URL however it is written", () => {
    expect(reviewPassKey(" https://GitHub.com/a/b/pull/1/ ")).toBe("https://github.com/a/b/pull/1");
    const pass = {
      headSha: "abc",
      environmentId: "env",
      threadId: "thread",
      reviewedAt: "2026-12-01T00:00:00.000Z",
    };
    useReviewPassStore.getState().record("https://github.com/a/b/pull/1", pass);
    expect(readReviewPass("https://github.com/A/B/pull/1/")).toEqual(pass);
    expect(readReviewPass("https://github.com/a/b/pull/2")).toBeUndefined();
  });
});
