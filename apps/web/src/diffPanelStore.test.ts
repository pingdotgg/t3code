import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  resolveToolCallDiffTarget,
  selectThreadGitRepositoryPath,
  useDiffPanelSessionStore,
  useDiffPanelStore,
} from "./diffPanelStore";

describe("diffPanelStore", () => {
  it("resets repository-specific refs and commits when changing repositories", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const other = { ...ref, environmentId: EnvironmentId.make("remote") };
    const key = scopedThreadKey(ref);
    const store = useDiffPanelStore.getState();
    store.selectBranchBaseRef(ref, "parent-only-branch");
    store.selectCommit(ref, "parent-commit");
    store.selectGitRepository(ref, "/project/auth");
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: null,
    });
    expect(useDiffPanelStore.getState().gitRepositoryPathByThreadKey[key]).toBe("/project/auth");
    expect(
      useDiffPanelStore.getState().gitRepositoryPathByThreadKey[scopedThreadKey(other)],
    ).toBeUndefined();
    store.selectGitScope(ref, "unstaged");
    store.selectGitRepository(ref, "/project/ui");
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({ kind: "unstaged" });
    store.selectBranchBaseRef(ref, "child-only-branch");
    store.clearRepository(ref);
    store.selectCommit(ref, "linked-parent-commit");
    expect(useDiffPanelStore.getState().gitRepositoryPathByThreadKey[key]).toBeUndefined();
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "commit",
      sha: "linked-parent-commit",
      baseRef: null,
    });
    store.selectGitRepository(ref, "/project/auth");
    store.selectTurn(ref, RunId.make("turn"), "file.ts");
    const turn = useDiffPanelStore.getState().byThreadKey[key];
    store.clearRepository(ref);
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual(turn);
    store.selectGitRepository(ref, "/project/auth");
    store.selectToolCall(ref, {
      threadId: ThreadId.make("child"),
      itemId: TurnItemId.make("edit"),
      revision: "1",
    });
    const tool = useDiffPanelStore.getState().byThreadKey[key];
    store.clearRepository(ref);
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual(tool);
    store.selectGitRepository(ref, "/project/auth");
    store.removeThread(ref);
    expect(useDiffPanelStore.getState().gitRepositoryPathByThreadKey[key]).toBeUndefined();
  });

  it("keeps a newer repository and comparison when stale discovery clears a different one", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const key = scopedThreadKey(ref);
    const store = useDiffPanelStore.getState();
    store.selectGitRepository(ref, "/project/auth");
    store.selectGitRepository(ref, "/project/ui");
    store.selectBranchBaseRef(ref, "ui-base");
    store.selectCommit(ref, "ui-commit");

    store.clearRepository(ref, "/project/auth");
    const state = useDiffPanelStore.getState();
    expect(state.gitRepositoryPathByThreadKey[key]).toBe("/project/ui");
    expect(state.branchBaseRefByThreadKey[key]).toBe("ui-base");
    expect(state.byThreadKey[key]).toEqual({
      kind: "commit",
      sha: "ui-commit",
      baseRef: "ui-base",
    });

    store.clearRepository(ref, "/project/ui");
    expect(useDiffPanelStore.getState().gitRepositoryPathByThreadKey[key]).toBeUndefined();
  });
  beforeEach(() => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({ collapsedFileKeysByScopeKey: {} });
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

  it("keeps Unicode whitespace at the edges of a picked base branch", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const store = useDiffPanelStore.getState();
    store.selectBranchBaseRef(ref, "feat\u00a0");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: "feat\u00a0",
    });
    store.selectBranchBaseRef(ref, " \t");
    expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)]).toEqual({
      kind: "branch",
      baseRef: null,
    });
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
    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, defaults, (current) => {
      const next = new Set(current);
      next.delete("src/app.ts");
      return next;
    });

    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(["src/index.ts"]),
    );

    useDiffPanelSessionStore.getState().updateCollapsedFileKeys(scopeKey, new Set(), (current) => {
      const next = new Set(current);
      next.delete("src/index.ts");
      return next;
    });
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );

    useDiffPanelSessionStore
      .getState()
      .updateCollapsedFileKeys(scopeKey, defaults, (current) => current);
    expect(useDiffPanelSessionStore.getState().collapsedFileKeysByScopeKey[scopeKey]).toEqual(
      new Set(),
    );
    expect(defaults).toEqual(new Set(["src/app.ts", "src/index.ts"]));
  });

  it("keeps the repository filter across turns and drops it for a requested file", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const selection = () => useDiffPanelStore.getState().byThreadKey[scopedThreadKey(ref)];
    const store = useDiffPanelStore.getState();
    store.selectTurnRepository(ref, RunId.make("run-1"), "/work/api");
    store.selectTurn(ref, RunId.make("run-2"));
    expect(selection()).toMatchObject({ turnId: "run-2", repository: "/work/api" });
    store.selectTurn(ref, RunId.make("run-2"), "web/src/index.ts");
    expect(selection()).toEqual({
      kind: "turn",
      turnId: "run-2",
      filePath: "web/src/index.ts",
      revealRequestId: 2,
    });
    store.selectTurnRepository(ref, RunId.make("run-2"), "/work/api");
    store.selectTurnRepository(ref, RunId.make("run-2"), null);
    expect(selection()).not.toHaveProperty("repository");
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
});
