import type { PullRequestReviewThread } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  mergePendingReviewComments,
  pendingReviewDiscardTargets,
  savePendingReviewComment,
  type PendingReviewComment,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

function pendingSave() {
  let resolve!: (hosted: NonNullable<PendingReviewComment["hostedComment"]>) => void;
  const promise = new Promise<NonNullable<PendingReviewComment["hostedComment"]>>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function hostedThread(pending = true): PullRequestReviewThread {
  return {
    id: "thread",
    path: "src/app.ts",
    line: 1,
    side: "right",
    isResolved: false,
    isOutdated: false,
    comments: [
      {
        id: "remote",
        author: null,
        body: "remote",
        createdAt: "2026-10-14T16:00:00Z",
        url: "https://github.com/owner/repo/pull/7/changes#r1",
        ...(pending ? { pendingReviewId: "review" } : {}),
      },
    ],
  };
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

  it("saves concurrent additions as private host drafts and suppresses a duplicate in-flight save", async () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("first"));
    store.addComment("review-a", comment("second"));
    const first = pendingSave();
    const second = pendingSave();
    const one = savePendingReviewComment("review-a", comment("first"), () => first.promise);
    const two = savePendingReviewComment("review-a", comment("second"), () => second.promise);
    expect(usePullRequestReviewStore.getState().busyComments["review-a"]).toEqual([
      "first",
      "second",
    ]);
    expect(
      await savePendingReviewComment("review-a", comment("first"), () => {
        throw new Error("duplicate request");
      }),
    ).toBeNull();
    first.resolve({
      reviewId: "review",
      commentId: "host-first",
      url: "https://github.com/o/r/pull/1#r1",
    });
    await one;
    expect(usePullRequestReviewStore.getState().busyComments["review-a"]).toEqual(["second"]);
    second.resolve({
      reviewId: "review",
      commentId: "host-second",
      url: "https://github.com/o/r/pull/1#r2",
    });
    await two;
    expect(
      usePullRequestReviewStore
        .getState()
        .drafts["review-a"]?.map((entry) => entry.hostedComment?.commentId),
    ).toEqual(["host-first", "host-second"]);
  });

  it("keeps a failed draft for retry and reuses a saved host identity without another request", async () => {
    const local = comment("failed", "Keep this feedback");
    usePullRequestReviewStore.getState().addComment("review-a", local);
    await expect(
      savePendingReviewComment("review-a", local, async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([local]);
    expect(usePullRequestReviewStore.getState().busyComments["review-a"]).toEqual([]);
    const hosted = {
      reviewId: "review",
      commentId: "host",
      url: "https://github.com/o/r/pull/1#r1",
    };
    expect(await savePendingReviewComment("review-a", local, async () => hosted)).toEqual(hosted);
    expect(
      await savePendingReviewComment("review-a", local, () => {
        throw new Error("already saved");
      }),
    ).toEqual(hosted);
  });

  it("does not resurrect a removed hosted draft from a stale host snapshot", () => {
    const saved = {
      ...comment("local"),
      hostedComment: {
        reviewId: "review",
        commentId: "remote",
        url: "https://github.com/owner/repo/pull/7/changes#r1",
      },
    };
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", saved);
    store.removeComments("review-a", [saved.id]);
    expect(usePullRequestReviewStore.getState().removedHostComments["review-a"]).toEqual([
      "remote",
    ]);
    expect(mergePendingReviewComments([saved], [hostedThread()], ["remote"])).toEqual([]);
    expect(mergePendingReviewComments([saved], [hostedThread(false)], [])).toEqual([]);
    expect(
      mergePendingReviewComments(
        [saved],
        [{ ...hostedThread(), line: null, isOutdated: true }],
        [],
      ),
    ).toEqual([]);
    expect(mergePendingReviewComments([saved, comment("new")], [], ["remote"])).toEqual([
      comment("new"),
    ]);
  });

  it("records remote-only removals when no local draft was ever added", () => {
    usePullRequestReviewStore.getState().removeComments("review-a", ["remote"], ["remote"]);
    expect(usePullRequestReviewStore.getState().removedHostComments["review-a"]).toEqual([
      "remote",
    ]);
    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toBeUndefined();
    const outdated = { ...hostedThread(), line: null, isOutdated: true };
    const targets = pendingReviewDiscardTargets([], [outdated], []);
    expect(targets).toEqual([
      {
        id: "remote",
        hostedComment: {
          reviewId: "review",
          commentId: "remote",
          url: "https://github.com/owner/repo/pull/7/changes#r1",
        },
      },
    ]);
    expect(pendingReviewDiscardTargets([], [outdated], ["remote"])).toEqual([]);
  });

  it("updates only the matching hosted draft body within its account scope", () => {
    const store = usePullRequestReviewStore.getState();
    const saved = {
      ...comment("local", "Original"),
      hostedComment: { reviewId: "review", commentId: "remote", url: "https://example.com/r1" },
    };
    store.addComment("review-a", saved);
    store.addComment("review-a", comment("other"));
    store.addComment("review-b", saved);
    store.updateHostedCommentBody("review-a", "remote", "Edited");
    expect(
      mergePendingReviewComments(
        usePullRequestReviewStore.getState().drafts["review-a"]!,
        [hostedThread()],
        [],
      ),
    ).toEqual([{ ...saved, body: "Edited" }, comment("other")]);
    expect(usePullRequestReviewStore.getState().drafts["review-b"]).toEqual([saved]);
  });
});
