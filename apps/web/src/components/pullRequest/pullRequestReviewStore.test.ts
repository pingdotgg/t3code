import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type PendingReviewComment,
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("isolates review drafts, summaries, and comment bodies across environments sharing a projectId", () => {
    const reference = {
      projectId: ProjectId.make("project-1"),
      host: "GitHub.com",
      repository: "Acme/App",
      number: 7,
    };
    const keyA = pullRequestReviewKey(EnvironmentId.make("env-a"), reference);
    const keyB = pullRequestReviewKey(EnvironmentId.make("env-b"), reference);
    const store = usePullRequestReviewStore.getState();

    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe('["env-a","project-1","github.com","acme/app",7]');
    expect(keyB).toBe('["env-b","project-1","github.com","acme/app",7]');

    store.addComment(keyA, comment("from-a"));
    store.setSummary(keyA, "Summary A");
    store.setCommentBody(keyA, "Body A");

    const state = usePullRequestReviewStore.getState();
    expect(state.drafts[keyB]).toBeUndefined();
    expect(state.summaries[keyB]).toBeUndefined();
    expect(state.commentBodies[keyB]).toBeUndefined();

    state.clear(keyB);
    expect(usePullRequestReviewStore.getState().drafts[keyA]).toEqual([comment("from-a")]);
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

  const storageKey = "t3code:pull-request-review-drafts:v1";
  const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };
  const partlyRestorable = JSON.stringify({
    state: {
      drafts: { "review-a": [comment("kept"), unknownComment] },
      summaries: { "review-a": "Summary A" },
      commentBodies: {},
    },
    version: 0,
  });
  const malformedCollection = JSON.stringify({
    state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
    version: 0,
  });
  const unreadableSummary = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
    version: 0,
  });
  const versionless = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  });
  const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

  it.each([
    {
      name: "writes back a comment it could not restore",
      stored: partlyRestorable,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: { "review-a": [comment("kept")] },
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: { "review-a": [unknownComment] } }],
        },
        version: 0,
      },
    },
    {
      name: "keeps a summary it could not restore when that pull request is edited",
      stored: unreadableSummary,
      edit: "review-a",
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary B" },
          commentBodies: {},
          unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
        },
        version: 0,
      },
    },
    {
      name: "restores a value stored without a version",
      stored: versionless,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
        },
        version: 0,
      },
    },
    {
      name: "keeps the drafts beside a collection it could not restore",
      stored: malformedCollection,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: null }],
        },
        version: 0,
      },
    },
    {
      name: "writes back a value of another version",
      stored: otherVersion,
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [otherVersion],
        },
        version: 0,
      },
    },
    {
      name: "leaves the stored value alone when storage has no room for both",
      stored: partlyRestorable,
      room: 10,
      restored: { "review-a": "Summary A" },
      saved: JSON.parse(partlyRestorable) as unknown,
    },
  ])("saving a draft $name", async ({ stored, edit = "review-b", room, restored, saved }) => {
    const values = new Map([[storageKey, stored]]);
    const quota = stored.length + room;
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > quota) throw new Error("QuotaExceededError");
        values.set(name, value);
      },
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      expect(store.getState().summaries).toEqual(restored);
      store.getState().setSummary(edit, "Summary B");

      expect(store.getState().summaries[edit]).toBe("Summary B");
      expect([...values.keys()]).toEqual([storageKey]);
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);

      vi.resetModules();
      const { usePullRequestReviewStore: reloaded } = await import("./pullRequestReviewStore");
      const kept = room > 100 ? { ...restored, [edit]: "Summary B" } : restored;
      expect(reloaded.getState().summaries).toEqual(kept);
      reloaded.getState().setSummary(edit, "Summary B");
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("adopts legacy drafts keyed without environmentId once for the first environment", async () => {
    const legacyKey = '["project-1","github.com","acme/app",7]';
    const reference = {
      projectId: ProjectId.make("project-1"),
      host: "GitHub.com",
      repository: "Acme/App",
      number: 7,
    };
    const stored = JSON.stringify({
      state: {
        drafts: { [legacyKey]: [comment("legacy")] },
        summaries: { [legacyKey]: "Legacy summary" },
        commentBodies: { [legacyKey]: "Legacy body" },
      },
      version: 0,
    });
    const values = new Map([[storageKey, stored]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => void values.set(name, value),
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { pullRequestReviewKey: reviewKey, usePullRequestReviewStore: store } =
        await import("./pullRequestReviewStore");
      const keyA = reviewKey(EnvironmentId.make("env-a"), reference);
      const keyB = reviewKey(EnvironmentId.make("env-b"), reference);
      await Promise.resolve();

      expect(store.getState().drafts[keyA]).toEqual([comment("legacy")]);
      expect(store.getState().summaries[keyA]).toBe("Legacy summary");
      expect(store.getState().commentBodies[keyA]).toBe("Legacy body");
      expect(store.getState().drafts[keyB]).toBeUndefined();
      expect(store.getState().summaries[keyB]).toBeUndefined();
      expect(store.getState().commentBodies[keyB]).toBeUndefined();

      const saved = JSON.parse(String(values.get(storageKey))) as {
        state: {
          drafts: Record<string, unknown>;
          summaries: Record<string, unknown>;
          commentBodies: Record<string, unknown>;
        };
      };
      expect(saved.state.drafts[legacyKey]).toBeUndefined();
      expect(saved.state.summaries[legacyKey]).toBeUndefined();
      expect(saved.state.commentBodies[legacyKey]).toBeUndefined();
      expect(saved.state.drafts[keyA]).toEqual([comment("legacy")]);
      expect(saved.state.summaries[keyA]).toBe("Legacy summary");
      expect(saved.state.commentBodies[keyA]).toBe("Legacy body");

      store.getState().clear(keyA);
      store.getState().clearSummary(keyA, "Legacy summary");
      store.getState().clearCommentBody(keyA, "Legacy body");

      vi.resetModules();
      const reloaded = await import("./pullRequestReviewStore");
      const reloadedKeyA = reloaded.pullRequestReviewKey(EnvironmentId.make("env-a"), reference);
      const reloadedKeyB = reloaded.pullRequestReviewKey(EnvironmentId.make("env-b"), reference);
      await Promise.resolve();

      expect(reloaded.usePullRequestReviewStore.getState().drafts[reloadedKeyA]).toBeUndefined();
      expect(reloaded.usePullRequestReviewStore.getState().summaries[reloadedKeyA]).toBeUndefined();
      expect(
        reloaded.usePullRequestReviewStore.getState().commentBodies[reloadedKeyA],
      ).toBeUndefined();
      expect(reloaded.usePullRequestReviewStore.getState().drafts[reloadedKeyB]).toBeUndefined();
      expect(reloaded.usePullRequestReviewStore.getState().summaries[reloadedKeyB]).toBeUndefined();
      expect(
        reloaded.usePullRequestReviewStore.getState().commentBodies[reloadedKeyB],
      ).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("keeps legacy drafts untouched when the target environment already has entries", async () => {
    const legacyKey = '["project-1","github.com","acme/app",7]';
    const reference = {
      projectId: ProjectId.make("project-1"),
      host: "github.com",
      repository: "acme/app",
      number: 7,
    };
    const keyA = pullRequestReviewKey(EnvironmentId.make("env-a"), reference);
    const stored = JSON.stringify({
      state: {
        drafts: { [legacyKey]: [comment("legacy")] },
        summaries: { [legacyKey]: "Legacy summary", [keyA]: "Scoped summary" },
        commentBodies: { [legacyKey]: "Legacy body" },
      },
      version: 0,
    });
    const values = new Map([[storageKey, stored]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => void values.set(name, value),
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { pullRequestReviewKey: reviewKey, usePullRequestReviewStore: store } =
        await import("./pullRequestReviewStore");
      const scopedKeyA = reviewKey(EnvironmentId.make("env-a"), reference);
      await Promise.resolve();

      expect(store.getState().drafts[scopedKeyA]).toBeUndefined();
      expect(store.getState().summaries[scopedKeyA]).toBe("Scoped summary");
      expect(store.getState().commentBodies[scopedKeyA]).toBeUndefined();
      expect(store.getState().drafts[legacyKey]).toEqual([comment("legacy")]);
      expect(store.getState().summaries[legacyKey]).toBe("Legacy summary");
      expect(store.getState().commentBodies[legacyKey]).toBe("Legacy body");

      const keyB = reviewKey(EnvironmentId.make("env-b"), reference);
      await Promise.resolve();

      expect(store.getState().drafts[keyB]).toEqual([comment("legacy")]);
      expect(store.getState().summaries[keyB]).toBe("Legacy summary");
      expect(store.getState().commentBodies[keyB]).toBe("Legacy body");
      expect(store.getState().summaries[scopedKeyA]).toBe("Scoped summary");
      expect(store.getState().drafts[legacyKey]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
