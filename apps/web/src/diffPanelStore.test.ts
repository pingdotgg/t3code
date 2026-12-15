import {
  EnvironmentId,
  ExecutionResourceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveToolCallDiffTarget,
  selectThreadBranchBaseRef,
  selectThreadDiffPanelSelection,
  selectThreadGitRepositoryPath,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "./diffPanelStore";

describe("diffPanelStore", () => {
  const previousTurnId = RunId.make("previous");
  const latestTurnId = RunId.make("latest");

  beforeEach(() => {
    useDiffPanelStore.setState({
      selectedRepositoryByThreadKey: {},
      byThreadKey: {},
      defaultScope: "branch",
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
    });
  });

  it("keeps each repository's diff scope and same-named file selection isolated and removes every scope with its thread", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const front = ExecutionResourceId.make("frontend");
    const back = ExecutionResourceId.make("backend");
    const store = useDiffPanelStore.getState();
    store.selectRepository(ref, front);
    store.selectBranchBaseRef(ref, "main");
    store.selectTurn(ref, RunId.make("front-turn"), "src/index.ts");
    store.selectRepository(ref, back);
    store.selectBranchBaseRef(ref, "develop");
    store.selectTurn(ref, RunId.make("back-turn"), "src/index.ts");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toMatchObject({
      turnId: "front-turn",
      filePath: "src/index.ts",
    });
    store.selectGitScope(ref, "branch");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, back)).toEqual({
      kind: "branch",
      baseRef: "develop",
    });
    store.selectRepository(ref, front);
    store.selectGitScope(ref, "branch");
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "branch",
      baseRef: "main",
    });
    store.selectCommit(ref, "front-sha", { keepSelectionOnOpen: true });
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "commit",
      sha: "front-sha",
      baseRef: "main",
    });
    expect(selectThreadBranchBaseRef(useDiffPanelStore.getState(), ref, front)).toBe("main");
    const tool = { threadId: ref.threadId, itemId: TurnItemId.make("edit"), revision: "1" };
    store.selectToolCall(ref, tool);
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), ref, front)).toEqual({
      kind: "tool-call",
      ...tool,
    });
    store.selectRepository(ref, back);
    expect(selectThreadBranchBaseRef(useDiffPanelStore.getState(), ref, back)).toBe("develop");
    expect(store.consumeKeepSelectionOnOpen(ref)).toBe(false);
    store.selectRepository(ref, front);
    expect(store.consumeKeepSelectionOnOpen(ref)).toBe(true);
    store.removeThread(ref);
    expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey).toEqual({});
    expect(useDiffPanelStore.getState().selectedRepositoryByThreadKey).toEqual({});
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

    store.selectCommit(ref, "abc123", { repositoryPath: "/work/web" });
    expect(repository(ref)).toBe("/work/web");
    store.selectCommit(ref, "def456", { repositoryPath: null });
    expect(repository(ref)).toBeNull();

    store.selectGitRepository(other, "/work/api");
    store.removeThread(other);
    expect(repository(other)).toBeNull();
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
