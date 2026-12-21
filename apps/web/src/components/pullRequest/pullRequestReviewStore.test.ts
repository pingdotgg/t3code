import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type PendingReviewComment, usePullRequestReviewStore } from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds =
      usePullRequestReviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    usePullRequestReviewStore.getState().addComment("review-a", comment("added-in-flight"));
    usePullRequestReviewStore.getState().removeComments("review-a", submittedIds);

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  // regression: #42078 line comments and the summary were lost when the window reloaded
  it("keeps unsubmitted line comments, the summary and a comment across a reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().addComment("review-a", comment("drafted"));
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Drafted summary");
      before.usePullRequestReviewStore.getState().setCommentBody("review-a", "Drafted comment");
      await vi.runAllTimersAsync();

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      await vi.runAllTimersAsync();

      expect(after.usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
        comment("drafted"),
      ]);
      expect(after.usePullRequestReviewStore.getState().summaries["review-a"]).toBe(
        "Drafted summary",
      );
      expect(after.usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe(
        "Drafted comment",
      );
      expect(localStorage.getItem("t3code:pull-request-review-drafts:v1:unrestored")).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs review drafts across tabs without overwriting another tab's saves", async () => {
    const storageKey = "t3code:pull-request-review-drafts:v1";
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./pullRequestReviewStore");
      vi.resetModules();
      const otherTab = await import("./pullRequestReviewStore");

      otherTab.usePullRequestReviewStore.getState().addComment("review-b", comment("from-b"));
      otherTab.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");
      otherTab.usePullRequestReviewStore.getState().setCommentBody("review-b", "Comment B");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

      thisTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Comment A");

      const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
        state: unknown;
      };
      expect(saved.state).toEqual({
        drafts: { "review-b": [comment("from-b")] },
        summaries: { "review-b": "Summary B" },
        commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
      });

      sharedStorage.removeItem(storageKey);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      const cleared = thisTab.usePullRequestReviewStore.getState();
      expect({
        drafts: cleared.drafts,
        summaries: cleared.summaries,
        commentBodies: cleared.commentBodies,
      }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
      expect(sharedStorage.getItem(storageKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each([
    ["truncated JSON", (raw: string) => raw.slice(0, -1)],
    ["an unsupported version", (raw: string) => raw.replace('"version":0', '"version":2')],
    [
      "a comment that does not decode",
      () =>
        JSON.stringify({
          version: 0,
          state: {
            drafts: {
              "review-a": [{ ...comment("kept"), position: { kind: "added", newLine: null } }],
            },
            summaries: {},
            commentBodies: {},
          },
        }),
    ],
  ])("sets aside a stored value with %s before saving over it", async (_, damage) => {
    const storageKey = "t3code:pull-request-review-drafts:v1";
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Summary A");
      const damaged = damage(String(storage.getItem(storageKey)));
      storage.setItem(storageKey, damaged);

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      after.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");

      expect(storage.getItem(`${storageKey}:unrestored`)).toBe(damaged);
      const saved = JSON.parse(String(storage.getItem(storageKey))) as {
        state: { summaries: Record<string, string> };
      };
      expect(saved.state.summaries["review-b"]).toBe("Summary B");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
