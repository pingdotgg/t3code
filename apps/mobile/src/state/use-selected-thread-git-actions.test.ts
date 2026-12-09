import { AuthOrchestrationOperateScope, AuthSourceControlWriteScope } from "@t3tools/contracts";
import type { VcsListRefsResult } from "@t3tools/contracts";
import { resolveAutoFeatureBranchName } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  primaryScopes: new Set<string>(),
  supportsPromotion: false,
  promotionSetupScript: { status: "no-script" } as
    | { readonly status: "no-script" }
    | { readonly status: "failed"; readonly detail: string },
  promotionLeftOutDetail: undefined as string | undefined,
  branch: "main",
  worktrees: [] as string[],
  promotions: [] as Array<{
    environmentId: string;
    threadId: string;
    branch?: string;
    baseRef?: string;
  }>,
  thread: {
    id: "thread",
    environmentId: "environment",
    branch: "main",
    worktreePath: null as string | null,
    archivedAt: null as string | null,
    deletedAt: null as string | null,
    lineage: { relationshipToParent: null as "subagent" | null },
    handoff: null as { state: string } | null,
    runtime: null as { status: string } | null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingBackgroundTasks: [] as unknown[],
  },
  commits: 0,
  pushes: 0,
  actionCwds: [] as (string | null)[],
  repositoryActions: [] as { cwd: string }[],
  metadataRequests: [] as { environmentId: string; branch: string }[],
  results: [] as { type: string; description?: string }[],
  afterGitAction: undefined as (() => void) | undefined,
  statusRefreshes: 0,
  readRefs: vi.fn(),
  cachedRefs: [] as VcsListRefsResult["refs"],
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => {},
  useAtomValue: (atom: unknown, selector?: (value: unknown) => unknown) =>
    selector ? selector(atom) : atom,
}));
vi.mock("./session", () => ({
  useEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === state.thread.environmentId ? state.scopes : state.primaryScopes).has(scope),
  readEnvironmentScope: (environmentId: unknown, scope: string) =>
    (environmentId === state.thread.environmentId ? state.scopes : state.primaryScopes).has(scope),
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadProject: { workspaceRoot: "/repo", isScratch: false, archivedAt: null },
  }),
}));
vi.mock("./projects", () => ({
  projectEnvironment: {
    promoteThreadToWorktree: async ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: { threadId: string; branch?: string; baseRef?: string };
    }) => {
      state.promotions.push({ environmentId, ...input });
      const branch = input.branch ?? "t3/promoted";
      state.thread.branch = branch;
      state.thread.worktreePath = "/repo-promoted";
      return AsyncResult.success({
        worktreePath: "/repo-promoted",
        branch,
        baseRef: input.baseRef ?? "main",
        startedFromOrigin: false,
        setupScript: state.promotionSetupScript,
        ...(state.promotionLeftOutDetail === undefined
          ? {}
          : { leftOutDetail: state.promotionLeftOutDetail }),
      });
    },
  },
}));
vi.mock("./server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({
      environment: {
        capabilities: {
          threadWorktreePromotion: state.supportsPromotion,
        },
      },
    }),
  },
}));
vi.mock("./use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({
    selectedThreadCwd: "/repo",
    selectedThreadWorktreePath: null,
  }),
}));
vi.mock("./queries", () => ({
  useBranches: () => ({ data: { refs: state.cachedRefs }, refresh: () => {} }),
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./use-remote-environment-registry", () => ({
  environmentConnectedAtom: () => null,
  setPendingConnectionError: () => {},
}));
vi.mock("./use-vcs-action-state", () => ({
  showGitActionResult: (result: { type: string; description?: string }) =>
    state.results.push(result),
  noteRepositoryGitAction: (action: { cwd: string }) => state.repositoryActions.push(action),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "action" }));
vi.mock("./threads", () => ({
  threadEnvironment: {
    updateMetadata: async ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: { branch: string; worktreePath: string | null };
    }) => {
      state.metadataRequests.push({ environmentId, branch: input.branch });
      if (!state.scopes.has(AuthOrchestrationOperateScope)) {
        return AsyncResult.failure(Cause.fail(new Error("Task operation denied")));
      }
      Object.assign(state.thread, input);
      return AsyncResult.success(undefined);
    },
  },
}));
vi.mock("./vcs", () => ({
  vcsEnvironment: {
    readRefs: state.readRefs,
    refreshStatus: async () => {
      state.statusRefreshes += 1;
      return AsyncResult.success({ refName: state.branch });
    },
    switchRef: async ({ input }: { input: { refName: string } }) => {
      state.branch = input.refName;
      state.afterGitAction?.();
      return AsyncResult.success({ refName: state.branch });
    },
    createRef: async ({ input }: { input: { refName: string } }) => {
      state.branch = input.refName;
      state.afterGitAction?.();
      return AsyncResult.success({ refName: state.branch });
    },
    createWorktree: async ({ input }: { input: { newRefName: string } }) => {
      state.worktrees.push("/repo-worktree");
      state.afterGitAction?.();
      return AsyncResult.success({
        worktree: { path: "/repo-worktree", refName: input.newRefName },
      });
    },
    pull: async () => AsyncResult.success({ status: "pulled", refName: state.branch }),
  },
  vcsActionManager: {
    track: (_registry: unknown, _target: unknown, _operation: unknown, run: () => unknown) => run(),
    runStackedAction:
      (target: { cwd: string | null }) =>
      async (input: { action: string; featureBranch?: boolean }) => {
        state.actionCwds.push(target.cwd);
        if (input.featureBranch) state.branch = "feature";
        if (input.action === "commit") state.commits += 1;
        if (input.action === "push") state.pushes += 1;
        state.afterGitAction?.();
        return AsyncResult.success({
          branch: input.featureBranch
            ? { status: "created", name: "feature" }
            : { status: "skipped_not_requested" },
          toast: { title: "Done", description: "Done", cta: { kind: "none" } },
        });
      },
  },
}));

import { useSelectedThreadGitActions } from "./use-selected-thread-git-actions";

describe("thread Git mutation permissions", () => {
  beforeEach(() => {
    state.scopes = new Set([AuthSourceControlWriteScope]);
    state.primaryScopes = new Set([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]);
    state.supportsPromotion = false;
    state.promotionSetupScript = { status: "no-script" };
    state.promotionLeftOutDetail = undefined;
    state.branch = "main";
    state.worktrees = [];
    state.promotions = [];
    state.thread.branch = "main";
    state.thread.worktreePath = null;
    state.thread.archivedAt = null;
    state.thread.deletedAt = null;
    state.thread.lineage = { relationshipToParent: null };
    state.thread.handoff = null;
    state.thread.runtime = null;
    state.thread.hasPendingApprovals = false;
    state.thread.hasPendingUserInput = false;
    state.thread.pendingBackgroundTasks = [];
    state.commits = 0;
    state.pushes = 0;
    state.actionCwds = [];
    state.repositoryActions = [];
    state.metadataRequests = [];
    state.results = [];
    state.afterGitAction = undefined;
    state.statusRefreshes = 0;
  });

  it.each([false, true])(
    "requires task permission before creating and attaching a worktree: %s",
    async (canOperate) => {
      if (canOperate) state.scopes.add(AuthOrchestrationOperateScope);
      const actions = useSelectedThreadGitActions();
      const result = await actions.onCreateSelectedThreadWorktree({
        baseBranch: "main",
        newBranch: "feature/task",
      });
      expect(result).toEqual(
        canOperate ? { worktree: { path: "/repo-worktree", refName: "feature/task" } } : null,
      );
      expect(state.worktrees).toEqual(canOperate ? ["/repo-worktree"] : []);
      expect(state.thread.worktreePath).toBe(canOperate ? "/repo-worktree" : null);
      expect(state.thread.branch).toBe(canOperate ? "feature/task" : "main");
    },
  );

  it("keeps ordinary commits and pushes available without task permission", async () => {
    const actions = useSelectedThreadGitActions();
    await actions.onRunSelectedThreadGitAction({ action: "commit" });
    await actions.onRunSelectedThreadGitAction({ action: "push" });
    expect(state.commits).toBe(1);
    expect(state.pushes).toBe(1);
    expect(state.thread.branch).toBe("main");
    expect(state.metadataRequests).toEqual([]);
  });

  it("runs a tracked repository's actions in its folder without touching the thread", async () => {
    const actions = useSelectedThreadGitActions({
      key: "/repo/api",
      cwd: "/repo/api",
      name: "api",
    });
    expect(actions.canChangeThreadBranch).toBe(false);
    expect(actions.canCreateFeatureBranch).toBe(true);
    expect(
      await actions.onRunSelectedThreadGitAction({ action: "commit", featureBranch: true }),
    ).not.toBeNull();
    expect(await actions.onCreateSelectedThreadBranch("feature/api")).toEqual({
      refName: "feature/api",
    });
    expect(
      await actions.onCreateSelectedThreadWorktree({ baseBranch: "main", newBranch: "feature" }),
    ).toBeNull();
    expect(state.actionCwds).toEqual(["/repo/api"]);
    expect(state.repositoryActions.map((action) => action.cwd)).toEqual(["/repo/api", "/repo/api"]);
    expect(state.worktrees).toEqual([]);
    expect(state.thread.branch).toBe("main");
    expect(state.metadataRequests).toEqual([]);
    expect(state.results.map((result) => result.type)).toEqual(["success"]);
  });

  it.each(["create", "checkout", "worktree"] as const)(
    "returns the accepted %s result when only source-control permission is revoked after Git",
    async (operation) => {
      state.scopes.add(AuthOrchestrationOperateScope);
      state.afterGitAction = () => state.scopes.delete(AuthSourceControlWriteScope);
      const actions = useSelectedThreadGitActions();
      const result =
        operation === "create"
          ? await actions.onCreateSelectedThreadBranch("feature/task")
          : operation === "checkout"
            ? await actions.onCheckoutSelectedThreadBranch("feature/task")
            : await actions.onCreateSelectedThreadWorktree({
                baseBranch: "main",
                newBranch: "feature/task",
              });
      expect(result).toEqual(
        operation === "worktree"
          ? { worktree: { path: "/repo-worktree", refName: "feature/task" } }
          : { refName: "feature/task" },
      );
      expect(state.thread.branch).toBe("feature/task");
      expect(state.metadataRequests).toHaveLength(1);
      expect(state.results).toEqual([]);
    },
  );

  it("uses threads.promoteToWorktree for idle local threads on capable servers", async () => {
    state.supportsPromotion = true;
    state.promotionSetupScript = { status: "no-script" };
    state.promotionLeftOutDetail = undefined;
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    const actions = useSelectedThreadGitActions();
    expect(actions.supportsWorktreePromotion).toBe(true);
    expect(actions.canPromoteToWorktree).toBe(true);

    const result = await actions.onCreateSelectedThreadWorktree({});
    expect(result).toEqual({
      worktree: { path: "/repo-promoted", refName: "t3/promoted" },
    });
    expect(state.promotions).toEqual([{ environmentId: "environment", threadId: "thread" }]);
    expect(state.worktrees).toEqual([]);
    expect(state.metadataRequests).toEqual([]);
    expect(state.results).toEqual([
      expect.objectContaining({ type: "success", description: "t3/promoted" }),
    ]);
  });

  it("surfaces setup failure and left-out repository warnings without marking the move failed", async () => {
    state.supportsPromotion = true;
    state.promotionSetupScript = {
      status: "failed",
      detail: "Could not open the setup script terminal.",
    };
    state.promotionLeftOutDetail = "Could not create the docs worktree. Continued without it.";
    state.scopes = new Set([AuthOrchestrationOperateScope]);
    const actions = useSelectedThreadGitActions();

    const result = await actions.onCreateSelectedThreadWorktree({});
    expect(result).toEqual({
      worktree: { path: "/repo-promoted", refName: "t3/promoted" },
    });
    expect(state.results).toEqual([
      expect.objectContaining({
        type: "success",
        description:
          "t3/promoted · Setup script failed. Could not create the docs worktree. Continued without it.",
      }),
    ]);
  });

  it("blocks promotion while a local thread is running and falls back for worktree threads", async () => {
    state.supportsPromotion = true;
    state.scopes = new Set([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]);
    state.thread.runtime = { status: "running" };
    const runningActions = useSelectedThreadGitActions();
    expect(runningActions.canPromoteToWorktree).toBe(false);
    expect(
      await runningActions.onCreateSelectedThreadWorktree({
        baseBranch: "main",
        newBranch: "feature/blocked",
      }),
    ).toBeNull();
    expect(state.promotions).toEqual([]);

    state.thread.runtime = null;
    state.thread.worktreePath = "/repo-existing-wt";
    const worktreeActions = useSelectedThreadGitActions();
    expect(worktreeActions.supportsWorktreePromotion).toBe(false);
    const fallbackResult = await worktreeActions.onCreateSelectedThreadWorktree({
      baseBranch: "main",
      newBranch: "feature/fallback",
    });
    expect(fallbackResult).toEqual({
      worktree: { path: "/repo-worktree", refName: "feature/fallback" },
    });
    expect(state.promotions).toEqual([]);
    expect(state.worktrees).toEqual(["/repo-worktree"]);
    expect(state.metadataRequests).toHaveLength(1);
  });
});

describe("automatic feature branch refs", () => {
  const empty: VcsListRefsResult = {
    refs: [],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 0,
  };

  it.each([true])("awaits fresh refs before naming, cached: %s", async (cached) => {
    const request = Promise.withResolvers<VcsListRefsResult>();
    state.cachedRefs = cached
      ? [
          {
            name: "old-branch",
            isRemote: false,
            current: false,
            isDefault: false,
            worktreePath: null,
          },
        ]
      : [];
    state.readRefs.mockReturnValue(request.promise.then(AsyncResult.success));
    let settled = false;
    const refresh = useSelectedThreadGitActions()
      .refreshSelectedThreadBranches()
      .then((refs) => {
        settled = true;
        return refs;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    const local = {
      name: "feature/update",
      isRemote: false,
      current: false,
      isDefault: false,
      worktreePath: null,
    };
    request.resolve({
      ...empty,
      refs: [local],
      totalCount: 1,
    });
    const refs = await refresh;
    expect(refs).toEqual([local]);
    expect(resolveAutoFeatureBranchName(refs!.map((ref) => ref.name))).toBe("feature/update-2");
    expect(state.readRefs).toHaveBeenCalledWith({
      environmentId: "environment",
      input: { cwd: "/repo", refKind: "local", limit: 100, cursor: 0, refresh: true },
    });
  });

  it("reads every local ref page before naming", async () => {
    const ref = (name: string) => ({
      name,
      isRemote: false,
      current: name === "main",
      isDefault: name === "main",
      worktreePath: null,
    });
    const firstPage = [
      ref("main"),
      ...Array.from({ length: 99 }, (_, index) => ref(`bugfix/${String(index).padStart(3, "0")}`)),
    ];
    state.readRefs
      .mockReset()
      .mockResolvedValueOnce(
        AsyncResult.success({ ...empty, refs: firstPage, nextCursor: 100, totalCount: 101 }),
      )
      .mockResolvedValueOnce(
        AsyncResult.success({ ...empty, refs: [ref("feature/update")], totalCount: 101 }),
      );
    const refs = await useSelectedThreadGitActions().refreshSelectedThreadBranches();
    expect(resolveAutoFeatureBranchName(refs!.map((branch) => branch.name))).toBe(
      "feature/update-2",
    );
    expect(state.readRefs).toHaveBeenCalledTimes(2);
    expect(state.readRefs).toHaveBeenNthCalledWith(2, {
      environmentId: "environment",
      input: { cwd: "/repo", refKind: "local", limit: 100, cursor: 100, refresh: false },
    });
  });
});
