import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveToolCallDiffTarget,
  selectThreadDiffPanelSelection,
  selectThreadGitRepositoryPath,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "./diffPanelStore";
import { createMemoryStorage } from "./lib/storage";

describe("diffPanelStore", () => {
  const previousTurnId = RunId.make("previous");
  const latestTurnId = RunId.make("latest");

  beforeEach(() => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
      revealedFileRequestByScopeKey: {},
    });
  });

  it("keeps a tool call selection independent of checkpoints and allows returning to Git changes", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "1",
    };
    const store = useDiffPanelStore.getState();
    store.selectToolCall(ref, target);
    store.reconcileTurnSelection(ref, []);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "tool-call",
      ...target,
    });
    store.selectGitScope(ref, "branch");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
  });

  it("persists only when reconciliation replaces a missing turn", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const store = useDiffPanelStore.getState();
    store.selectTurn(ref, previousTurnId, "src/app.ts");
    const { storage } = useDiffPanelStore.persist.getOptions();
    using persistWrite = vi.spyOn(storage!, "setItem");

    store.reconcileTurnSelection(ref, [latestTurnId, previousTurnId]);
    expect(persistWrite).not.toHaveBeenCalled();

    store.reconcileTurnSelection(ref, [latestTurnId]);
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toMatchObject({
      kind: "turn",
      turnId: latestTurnId,
      filePath: "src/app.ts",
    });
    expect(persistWrite).toHaveBeenCalledOnce();

    store.selectBranchBaseRef(ref, "origin/dev");
    store.selectTurn(ref, latestTurnId);
    store.reconcileTurnSelection(ref, []);
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref)).toEqual({
      kind: "branch",
      baseRef: "origin/dev",
    });
  });

  it("uses a fresh reveal identity across scope switches and reload state", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") };
    const store = useDiffPanelStore.getState();

    store.selectTurn(ref, previousTurnId, "src/app.ts");
    const first = useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    if (first?.kind !== "turn") throw new Error("Expected a turn selection");

    store.selectGitScope(ref, "branch");
    store.selectTurn(ref, latestTurnId, "src/index.ts");
    const second = useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    if (second?.kind !== "turn") throw new Error("Expected a turn selection");
    expect(second.revealRequestId).not.toBe(first.revealRequestId);
    expect(typeof second.revealRequestId).toBe("string");

    store.selectTurn(other, latestTurnId, "src/other.ts");
    const third = useDiffPanelStore.getState().byThreadKey[scopedThreadKey(other)];
    if (third?.kind !== "turn") throw new Error("Expected a turn selection");
    expect(third.revealRequestId).not.toBe(second.revealRequestId);
  });

  it("keeps legacy persisted reveal identities and allocates a new one", async () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const { storage, name, version } = useDiffPanelStore.persist.getOptions();
    await storage!.setItem(name!, {
      version: version!,
      state: {
        byThreadKey: {
          [scopedThreadKey(ref)]: {
            kind: "turn",
            turnId: previousTurnId,
            filePath: "src/app.ts",
            revealRequestId: 41,
          },
        },
        defaultScope: "branch",
        branchBaseRefByThreadKey: {},
        gitRepositoryPathByThreadKey: {},
      },
    });

    await useDiffPanelStore.persist.rehydrate();
    const restored = useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    expect(restored).toMatchObject({
      kind: "turn",
      turnId: previousTurnId,
      filePath: "src/app.ts",
      revealRequestId: 41,
    });
    const store = useDiffPanelStore.getState();
    store.selectGitScope(ref, "branch");
    store.selectTurn(ref, latestTurnId, "src/index.ts");

    const selection = useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    if (selection?.kind !== "turn") throw new Error("Expected a turn selection");
    expect(selection.revealRequestId).not.toBe(
      restored?.kind === "turn" ? restored.revealRequestId : null,
    );
  });

  it("keeps reveal identities distinct when tabs select from the same baseline", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./diffPanelStore")).useDiffPanelStore;
    };
    const environmentId = EnvironmentId.make("env");
    const refA = { environmentId, threadId: ThreadId.make("thread-a") };
    const refB = { environmentId, threadId: ThreadId.make("thread-b") };
    try {
      const first = await openTab();
      const second = await openTab();
      first.getState().selectTurn(refA, previousTurnId, "src/a.ts");
      second.getState().selectTurn(refB, latestTurnId, "src/b.ts");

      const combined = (await openTab()).getState().byThreadKey;
      const firstSelection = combined[scopedThreadKey(refA)];
      const secondSelection = combined[scopedThreadKey(refB)];
      if (firstSelection?.kind !== "turn" || secondSelection?.kind !== "turn") {
        throw new Error("Expected both tab selections to persist");
      }
      expect(firstSelection.revealRequestId).not.toBe(secondSelection.revealRequestId);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("refreshes a live tool-call target when its source item completes", () => {
    const target = {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "live",
    };
    const now = DateTime.makeUnsafe("2026-10-28T00:00:00Z");
    const row = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: target.threadId,
      sourceItemId: target.itemId,
      item: {
        id: target.itemId,
        threadId: target.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "file_change" as const,
        fileName: "a.ts",
      },
    };
    expect(resolveToolCallDiffTarget(target, [row])).toBe(target);
    const completed = {
      ...row,
      item: { ...row.item, status: "completed" as const, completedAt: now },
    };
    expect(resolveToolCallDiffTarget(target, [completed])).toEqual({
      ...target,
      revision: DateTime.formatIso(now),
    });
    expect(
      resolveToolCallDiffTarget(target, [{ ...completed, sourceThreadId: ThreadId.make("other") }]),
    ).toBe(target);
    expect(resolveToolCallDiffTarget(target, [])).toBe(target);
  });

  it("retains fold choices when a panel consumer returns with fresh defaults", () => {
    const scopeKey = "environment-1:thread-1:branch";
    const defaults = new Set(["src/app.ts", "src/index.ts"]);
    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, [...defaults], defaults, (current) => {
        const next = new Set(current);
        next.delete("src/app.ts");
        return next;
      });

    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(["src/index.ts"]),
    );

    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, [...defaults], new Set(), (current) => {
        const next = new Set(current);
        next.delete("src/index.ts");
        return next;
      });
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );

    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, [...defaults], defaults, (current) => current);
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );
    expect(defaults).toEqual(new Set(["src/app.ts", "src/index.ts"]));
  });

  it("keeps a thread's Git repository until another checkout is chosen or the thread is removed", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") };
    const repository = (threadRef: typeof ref) =>
      selectThreadGitRepositoryPath(useDiffPanelStore.getState(), threadRef);
    const store = useDiffPanelStore.getState();
    store.selectGitRepository(ref, "/work/api");
    expect(repository(ref)).toBe("/work/api");
    expect(repository(other)).toBeNull();
    store.selectGitRepository(ref, null);
    expect(repository(ref)).toBeNull();

    store.selectCommit(ref, "abc123", "/work/web");
    expect(repository(ref)).toBe("/work/web");
    store.selectCommit(ref, "def456", null);
    expect(repository(ref)).toBeNull();

    store.selectGitRepository(other, "/work/api");
    store.removeThread(other);
    expect(repository(other)).toBeNull();
  });

  it("keeps the picks another browser tab saved or removed after this tab loaded", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./diffPanelStore")).useDiffPanelStore;
    };
    const environmentId = EnvironmentId.make("env");
    const refA = { environmentId, threadId: ThreadId.make("thread-a") };
    const refB = { environmentId, threadId: ThreadId.make("thread-b") };
    const saved = async (ref: typeof refA) => {
      const state = (await openTab()).getState();
      return {
        selection: selectThreadDiffPanelSelection(state, ref),
        repository: selectThreadGitRepositoryPath(state, ref),
      };
    };
    try {
      const first = await openTab();
      const second = await openTab();
      first.getState().selectGitRepository(refA, "/work/web");
      first.getState().selectBranchBaseRef(refA, "release");
      first.getState().setDefaultScope("unstaged");
      second.getState().selectDefaultScope(refB);
      const release = { kind: "branch", baseRef: "release" };
      expect(await saved(refA)).toEqual({ selection: release, repository: "/work/web" });
      expect((await openTab()).getState().defaultScope).toBe("unstaged");

      // The first tab's repository does not have this commit. The second pick is no change here.
      second.getState().selectCommit(refA, "abc123", null);
      first.getState().selectGitScope(refA, "unstaged");
      second.getState().selectCommit(refA, "abc123", null);
      expect(await saved(refA)).toEqual({
        selection: { kind: "commit", sha: "abc123", baseRef: null },
        repository: null,
      });

      first.getState().selectGitRepository(refA, "/work/api");
      second.getState().setDefaultScope("branch");
      expect(await saved(refA)).toEqual({
        selection: { kind: "unstaged" },
        repository: "/work/api",
      });
      expect((await openTab()).getState().defaultScope).toBe("branch");

      first.getState().removeThread(refB);
      expect((await openTab()).getState().byThreadKey).not.toHaveProperty(scopedThreadKey(refB));
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("opens threads on the scope picked last and keeps a thread's base ref", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") };
    const selection = (threadRef: typeof ref) =>
      selectThreadDiffPanelSelection(useDiffPanelStore.getState(), threadRef);
    const store = useDiffPanelStore.getState();
    expect(selection(other)).toEqual({ kind: "branch", baseRef: null });

    store.selectBranchBaseRef(ref, "origin/dev");
    store.setDefaultScope("latest-turn");
    expect(selection(other)).toEqual({ kind: "latest-turn" });
    store.selectDefaultScope(ref);
    expect(selection(ref)).toEqual({ kind: "latest-turn" });

    store.setDefaultScope("unstaged");
    store.selectGitScope(other, "branch");
    expect(selection(other)).toEqual({ kind: "branch", baseRef: null });
    store.selectDefaultScope(other);
    expect(selection(other)).toEqual({ kind: "unstaged" });

    store.setDefaultScope("branch");
    store.selectDefaultScope(ref);
    expect(selection(ref)).toEqual({ kind: "branch", baseRef: "origin/dev" });
  });
});
