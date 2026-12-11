import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useDiffPanelStore } from "../diffPanelStore";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";
import {
  readThreadDetailsExpanded,
  removeThreadDetailsExpanded,
  setThreadDetailsExpanded,
} from "../threadDetailsExpandedStore";

const state = vi.hoisted(() => ({
  serverConfig: {
    shellThreadFamilies: false,
    settings: {
      projectSettingsOverrides: {},
      worktreeCleanup: { mode: "custom", rules: { worktreeOnDelete: false } },
    },
  },
  /** By `session:<environment>`, `worktree:<path>`, or `family`. */
  lookupFailures: new Map<string, "fail" | "stall">(),
  stalledSignals: [] as (AbortSignal | undefined)[],
  scopes: new Map<string, Set<string>>(),
  threads: [] as {
    environmentId: EnvironmentId;
    id: ThreadId;
    projectId: ProjectId;
    title: string;
    worktreePath: string | null;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent: "fork" | "subagent" | null;
      rootThreadId: ThreadId;
      sideChat?: boolean;
    };
    session: { status: "ready" | "stopped" } | null;
    latestTurn: null;
  }[],
  familyThreads: [] as {
    id: ThreadId;
    lineage: {
      parentThreadId: ThreadId | null;
      relationshipToParent?: "fork" | "subagent" | null;
      sideChat?: boolean;
    };
  }[],
  worktreeThreadIds: [] as ThreadId[],
  projects: [] as { environmentId: EnvironmentId; workspaceRoot: string }[],
  requests: [] as { action: string; environmentId: string; input: { threadId?: string } }[],
  localEffects: [] as string[],
  confirmThreadDelete: true,
  confirm: vi.fn<typeof import("../confirmDialog").requestConfirmDialogChoice>(),
  toasts: [] as { title?: string; description?: string }[],
  afterRequest: undefined as ((action: string) => void) | undefined,
  failingDeleteIds: new Set<string>(),
  routeThreadRef: null as ScopedThreadRef | null,
  navigate: vi.fn(async () => {}),
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    state: { location: { href: "/" }, matches: [] },
    history: { subscribe: () => () => {} },
    navigate: state.navigate,
  }),
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: "session" },
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (action: string) =>
    async (request: { environmentId: string; input: { threadId?: string } }) => {
      state.requests.push({ action, ...request });
      const scope =
        action === "removeWorktree" ? AuthSourceControlWriteScope : AuthOrchestrationOperateScope;
      if (!state.scopes.get(request.environmentId)?.has(scope)) {
        return AsyncResult.failure(Cause.fail(new Error("Server denied the request")));
      }
      if (action === "delete") {
        if (state.failingDeleteIds.has(request.input.threadId!)) {
          return AsyncResult.failure(Cause.fail(new Error("Delete failed")));
        }
        // Like the server, the delete takes the thread's side chats and subagents with it.
        const removed = new Set([request.input.threadId]);
        for (const id of removed) {
          for (const { id: childId, lineage } of [...state.threads, ...state.familyThreads]) {
            if (
              lineage.parentThreadId === id &&
              (lineage.sideChat || lineage.relationshipToParent === "subagent")
            ) {
              removed.add(childId);
            }
          }
        }
        state.worktreeThreadIds = state.worktreeThreadIds.filter((id) => !removed.has(id));
      }
      state.afterRequest?.(action);
      return AsyncResult.success(undefined);
    },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    (family: unknown) =>
    async (
      request: string | { input: { worktreePath?: string } },
      call?: { signal?: AbortSignal },
    ) => {
      const key =
        typeof request === "string"
          ? `session:${request}`
          : family === "threadFamily"
            ? "family"
            : `worktree:${request.input.worktreePath}`;
      const failure = state.lookupFailures.get(key);
      if (failure === "stall") {
        state.stalledSignals.push(call?.signal);
        return new Promise<never>(() => {});
      }
      if (failure === "fail") return AsyncResult.failure(Cause.fail(new Error(`${key} failed`)));
      if (typeof request === "string") {
        return AsyncResult.success({
          authenticated: true,
          scopes: [...(state.scopes.get(request) ?? [])],
          auth: { serverUpdateScope: "environment:maintain" },
        });
      }
      return family === "threadFamily"
        ? AsyncResult.success({ threads: state.familyThreads })
        : AsyncResult.success({ threadIds: state.worktreeThreadIds });
    },
}));
vi.mock("../state/orchestration", () => ({
  orchestrationEnvironment: {
    threadFamily: "threadFamily",
    worktreeThreadIds: "worktreeThreadIds",
  },
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(
      new Map([
        ["primary", state.serverConfig],
        ["secondary", state.serverConfig],
      ]),
    ),
  };
});
vi.mock("../state/threads", () => ({
  threadEnvironment: Object.fromEntries(
    [
      "archive",
      "unarchive",
      "delete",
      "settle",
      "unsettle",
      "pin",
      "unpin",
      "reorderPin",
      "snooze",
      "unsnooze",
      "stopSession",
    ].map((action) => [action, action]),
  ),
}));
vi.mock("../state/vcs", () => ({
  vcsEnvironment: { removeWorktree: "removeWorktree", refreshStatus: "refreshStatus" },
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: (ref: ScopedThreadRef) =>
    state.threads.find(
      (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
    ) ?? null,
  readThreadShells: () => state.threads,
  readEnvironmentThreadRefs: (environmentId: EnvironmentId) =>
    state.threads
      .filter((thread) => thread.environmentId === environmentId)
      .map((thread) => ({ environmentId, threadId: thread.id })),
  readProject: () => ({ workspaceRoot: "/project" }),
  readProjects: () => state.projects,
  readDelegatedUnderParent: () => new Set(),
}));
vi.mock("../components/Sidebar.logic", async (importOriginal) => ({
  deleteSelectedThreadEntries: (
    await importOriginal<typeof import("../components/Sidebar.logic")>()
  ).deleteSelectedThreadEntries,
  getFallbackThreadIdAfterDelete: () => null,
  pinOrderKeyBetween: () => "a",
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: (select: (store: unknown) => unknown) =>
    select({
      clearDraftThread: (ref: ScopedThreadRef) =>
        state.localEffects.push(`clear-draft:${ref.threadId}`),
      clearProjectDraftThreadById: () => state.localEffects.push("clear-project-draft"),
    }),
}));
vi.mock("../terminalUiStateStore", () => ({
  useTerminalUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      clearTerminalUiState: () => state.localEffects.push("clear-terminal-ui"),
    }),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadVisited: () => state.localEffects.push("mark-visited"),
    }),
}));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: () => state.localEffects.push("refresh-archive"),
}));
vi.mock("../lib/composerDraftUploads", () => ({
  releaseComposerDraftUploads: (ref: ScopedThreadRef) =>
    state.localEffects.push(`release-uploads:${ref.threadId}`),
}));
vi.mock("../localApi", () => ({ readLocalApi: () => undefined }));
vi.mock("../confirmDialog", () => ({ requestConfirmDialogChoice: state.confirm }));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteRef: () => state.routeThreadRef,
  buildThreadRouteParams: (ref: ScopedThreadRef) => ref,
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { title?: string; description?: string }) => state.toasts.push(toast),
  },
}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      sidebarThreadSortOrder: "createdAt",
      confirmThreadDelete: state.confirmThreadDelete,
      confirmThreadUnpin: true,
    }),
}));

import { useThreadActions } from "./useThreadActions";

const shownCheckbox = () => state.confirm.mock.lastCall?.[1]?.checkbox;

function seedThreadPanelState(ref: ScopedThreadRef) {
  useRightPanelStore.getState().show(ref);
  useDiffPanelStore.getState().selectGitScope(ref, "branch");
  usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab"));
  setThreadDetailsExpanded(ref, "pullRequests", true);
}

function threadPanelStatePresence(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  return {
    rightPanel: key in useRightPanelStore.getState().byThreadKey,
    diffPanel: key in useDiffPanelStore.getState().byThreadKey,
    miniPlayer: key in usePreviewMiniPlayerStore.getState().byThreadKey,
    threadDetailsExpanded: readThreadDetailsExpanded(ref, "pullRequests"),
  };
}
const panelStateKept = {
  rightPanel: true,
  diffPanel: true,
  miniPlayer: true,
  threadDetailsExpanded: true,
};
const panelStateCleared = {
  rightPanel: false,
  diffPanel: false,
  miniPlayer: false,
  threadDetailsExpanded: false,
};

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const target = { environmentId: secondary, threadId: ThreadId.make("thread") };
type ThreadActions = ReturnType<typeof useThreadActions>;
const operations = [
  {
    name: "archive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.archiveThread(ref),
  },
  {
    name: "unarchive",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unarchiveThread(ref),
  },
  {
    name: "settle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.settleThread(ref),
  },
  {
    name: "unsettle",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsettleThread(ref),
  },
  {
    name: "snooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) =>
      actions.snoozeThread(ref, "2099-01-01T00:00:00Z"),
  },
  {
    name: "unsnooze",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unsnoozeThread(ref),
  },
  { name: "pin", run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.pinThread(ref) },
  {
    name: "unpin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.unpinThread(ref),
  },
  {
    name: "reorderPin",
    run: (actions: ThreadActions, ref: ScopedThreadRef) => actions.reorderPinnedThread(ref, "b"),
  },
] as const;

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  state.serverConfig.shellThreadFamilies = false;
  state.lookupFailures = new Map();
  state.stalledSignals = [];
  state.familyThreads = [];
  state.worktreeThreadIds = [];
  state.projects = [];
  state.scopes = new Map([
    [primary, new Set([AuthOrchestrationOperateScope])],
    [secondary, new Set<string>()],
  ]);
  state.threads = [
    {
      environmentId: secondary,
      id: target.threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      worktreePath: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: target.threadId },
      session: null,
      latestTurn: null,
    },
  ];
  state.requests = [];
  state.localEffects = [];
  state.confirmThreadDelete = true;
  // Confirms, checking the box whenever the dialog shows one.
  state.confirm.mockReset().mockImplementation(async (_message, options) => ({
    confirmed: true,
    checked: options?.checkbox !== undefined,
  }));
  state.toasts = [];
  state.afterRequest = undefined;
  state.failingDeleteIds = new Set();
  state.routeThreadRef = null;
  state.navigate.mockClear();
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState(), true);
  removeThreadDetailsExpanded(target);
  removeThreadDetailsExpanded(scopeThreadRef(secondary, ThreadId.make("side-chat")));
});

describe("thread action permissions", () => {
  it.each(operations)("$name requires the target environment's grant", async ({ run }) => {
    const result = await run(useThreadActions(), target);
    expect(result._tag).toBe("Failure");
    expect(state.requests).toEqual([]);
    expect(state.localEffects).toEqual([]);
  });

  it.each(operations)(
    "$name works after the target gains only task permission",
    async ({ name, run }) => {
      const actions = useThreadActions();
      state.scopes.get(primary)!.clear();
      state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
      expect((await run(actions, target))._tag).toBe("Success");
      expect(state.requests).toEqual([
        expect.objectContaining({ action: name, environmentId: secondary }),
      ]);
    },
  );

  it("names an archived thread in its delete confirmation and preserves it on cancel", async () => {
    state.threads = [];
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.confirm.mockResolvedValue({ confirmed: false, checked: false });
    await useThreadActions().confirmAndDeleteThread(target, "Archived release notes");
    expect(state.confirm).toHaveBeenCalledWith(
      expect.stringContaining('Delete thread "Archived release notes"?'),
      { variant: "destructive" },
    );
    expect(state.requests).toEqual([]);
  });

  it("deletes an archived thread only with its own environment's grant", async () => {
    state.serverConfig.shellThreadFamilies = true;
    state.familyThreads = [
      {
        id: ThreadId.make("side-chat"),
        lineage: { parentThreadId: target.threadId, sideChat: true },
      },
      { id: ThreadId.make("fork"), lineage: { parentThreadId: target.threadId } },
      {
        id: ThreadId.make("other-side-chat"),
        lineage: { parentThreadId: ThreadId.make("other-parent"), sideChat: true },
      },
    ];
    state.threads = [];
    state.confirmThreadDelete = false;
    const sideChatRef = scopeThreadRef(secondary, ThreadId.make("side-chat"));
    seedThreadPanelState(target);
    setThreadDetailsExpanded(sideChatRef, "pullRequests", true);
    const actions = useThreadActions();
    await actions.confirmAndDeleteThread(target);
    expect(state.requests).toEqual([]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateKept);
    expect(readThreadDetailsExpanded(sideChatRef, "pullRequests")).toBe(true);
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    expect((await actions.confirmAndDeleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
    expect(readThreadDetailsExpanded(sideChatRef, "pullRequests")).toBe(false);
    expect(state.localEffects).toEqual([
      "release-uploads:thread",
      "clear-draft:thread",
      "clear-terminal-ui",
      "release-uploads:side-chat",
      "clear-draft:side-chat",
      "clear-terminal-ui",
      "refresh-archive",
    ]);
    expect(state.localEffects).not.toContain("clear-draft:fork");
    expect(state.localEffects).not.toContain("clear-draft:other-side-chat");

    // The family read only finds drafts to clear; it never blocks the delete.
    state.lookupFailures.set("family", "fail");
    state.requests = [];
    state.localEffects = [];
    expect((await actions.confirmAndDeleteThread(target))._tag).toBe("Success");
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "delete", environmentId: secondary }),
    ]);
    expect(state.localEffects).toContain("clear-draft:thread");
  });

  it("deletes a worktree thread and keeps its worktree without source-control permission", async () => {
    state.scopes.get(secondary)!.add(AuthOrchestrationOperateScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    seedThreadPanelState(target);
    expect((await useThreadActions().confirmAndDeleteThread(target))._tag).toBe("Success");
    expect(state.confirm.mock.lastCall?.[1]).toEqual({ variant: "destructive" });
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
    expect(state.localEffects).toContain("clear-terminal-ui");
    expect(threadPanelStatePresence(target)).toEqual(panelStateCleared);
  });

  function seedWorktreeThread(
    children: ReadonlyArray<{
      id: ThreadId;
      parentId?: ThreadId;
      relationship: "fork" | "subagent";
      sideChat?: boolean;
    }> = [],
  ) {
    state.scopes
      .get(secondary)!
      .add(AuthOrchestrationOperateScope)
      .add(AuthSourceControlWriteScope);
    state.threads[0]!.worktreePath = "/worktrees/thread";
    for (const child of children) {
      state.threads.push({
        ...state.threads[0]!,
        id: child.id,
        lineage: {
          parentThreadId: child.parentId ?? target.threadId,
          relationshipToParent: child.relationship,
          rootThreadId: target.threadId,
          ...(child.sideChat ? { sideChat: true } : {}),
        },
      });
    }
  }

  function addRootThread(id: string, worktreePath: string, environmentId = secondary) {
    const ref = scopeThreadRef(environmentId, ThreadId.make(id));
    state.threads.push({
      ...state.threads[0]!,
      environmentId,
      id: ref.threadId,
      worktreePath,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ref.threadId },
    });
    return ref;
  }

  const removedWorktreeEnvironments = () =>
    state.requests.flatMap((request) =>
      request.action === "removeWorktree" ? [request.environmentId] : [],
    );

  async function expectWorktreeDelete(expected: "removed" | "kept") {
    expect((await useThreadActions().confirmAndDeleteThread(target))._tag).toBe("Success");
    expect(state.confirm).toHaveBeenCalledOnce();
    if (expected === "removed") {
      expect(shownCheckbox()?.label).toBe('Also delete worktree "thread"');
      expect(state.requests.map((request) => request.action)).toEqual([
        "stopSession",
        "delete",
        "removeWorktree",
        "refreshStatus",
      ]);
      return;
    }
    expect(shownCheckbox()).toBeUndefined();
    expect(state.requests.map((request) => request.action)).toEqual(["stopSession", "delete"]);
  }

  const cancel = { confirmed: false, checked: true };
  const deleted = ["stopSession", "delete"];
  it.each([
    [false, "Cancel", cancel, []],
    [false, "Confirm unchecked", { confirmed: true, checked: false }, deleted],
    [
      false,
      "Confirm checked",
      { confirmed: true, checked: true },
      [...deleted, "removeWorktree", "refreshStatus"],
    ],
    [false, "no dialog host", undefined, deleted],
    [true, "Cancel", cancel, []],
    [true, "no dialog host", undefined, []],
  ] as const)(
    "with delete confirmation %s, %s on the worktree dialog deletes only what it allows",
    async (confirmThreadDelete, _answer, choice, actions) => {
      state.confirmThreadDelete = confirmThreadDelete;
      seedWorktreeThread();
      state.confirm.mockReturnValue(choice && Promise.resolve(choice));
      expect((await useThreadActions().confirmAndDeleteThread(target))._tag).toBe("Success");
      expect(state.confirm).toHaveBeenCalledOnce();
      expect(shownCheckbox()?.label).toBe('Also delete worktree "thread"');
      expect(state.requests.map((request) => request.action)).toEqual(actions);
    },
  );

  it.each([
    {
      case: "a selected grandchild on screen goes with its parent",
      removed: [secondary],
      select: (subagentId: ThreadId) => {
        const grandchildRef = scopeThreadRef(secondary, ThreadId.make("grandchild"));
        seedWorktreeThread([
          { id: subagentId, relationship: "subagent" },
          { id: grandchildRef.threadId, parentId: subagentId, relationship: "subagent" },
        ]);
        state.routeThreadRef = grandchildRef;
        return [target, grandchildRef];
      },
    },
    {
      case: "the selected parent of an idle subagent fails",
      removed: [],
      select: (subagentId: ThreadId) => {
        state.serverConfig.shellThreadFamilies = true;
        seedWorktreeThread();
        state.familyThreads = [
          {
            id: subagentId,
            lineage: { parentThreadId: target.threadId, relationshipToParent: "subagent" },
          },
        ];
        const siblingRef = addRootThread("sibling", "/worktrees/thread");
        state.worktreeThreadIds = [siblingRef.threadId, subagentId];
        state.threads[0]!.worktreePath = null;
        state.failingDeleteIds.add(target.threadId);
        return [target, siblingRef];
      },
    },
    {
      case: "the selected parent of a selected subagent fails",
      removed: [secondary],
      select: (subagentId: ThreadId) => {
        seedWorktreeThread([{ id: subagentId, relationship: "subagent" }]);
        state.threads[0]!.worktreePath = null;
        state.failingDeleteIds.add(target.threadId);
        return [target, scopeThreadRef(secondary, subagentId)];
      },
    },
  ])(
    "removes a worktree only once all its threads go when $case, without a toast",
    async ({ select, removed }) => {
      await useThreadActions().confirmThreadDeletion(select(ThreadId.make("subagent")), () => "?");
      expect(shownCheckbox()?.label).toBe('Also delete worktree "thread"');
      expect(removedWorktreeEnvironments()).toEqual(removed);
      expect(state.toasts).toEqual([]);
      expect(state.navigate).toHaveBeenCalledTimes(state.routeThreadRef ? 1 : 0);
    },
  );

  it("keeps a worktree whose session lookup stalls or occupants lookup fails", async () => {
    vi.useFakeTimers();
    state.serverConfig.shellThreadFamilies = true;
    seedWorktreeThread();
    state.scopes.get(primary)!.add(AuthSourceControlWriteScope);
    const refs = [
      target,
      addRootThread("b", "/worktrees/b"),
      addRootThread("c", "/worktrees/c", primary),
    ];
    state.lookupFailures.set("session:primary", "stall").set("worktree:/worktrees/b", "fail");
    const deletion = useThreadActions().confirmThreadDeletion(refs, () => "Delete?");
    await vi.advanceTimersByTimeAsync(3_000);
    await deletion;
    expect(shownCheckbox()?.label).toBe('Also delete worktree "thread"');
    expect(removedWorktreeEnvironments()).toEqual([secondary]);
    expect(state.toasts).toEqual([]);
    // The timeout aborts a stalled lookup instead of leaving it running.
    expect(state.stalledSignals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it.each([
    {
      change: "the thread leaves the shell, not deleted, while another thread joins it",
      apply: () => {
        state.threads = [];
        state.worktreeThreadIds.push(ThreadId.make("newcomer"));
      },
    },
    {
      change: "its occupants lookup stalls",
      apply: () => state.lookupFailures.set("worktree:/worktrees/thread", "stall"),
    },
    {
      change: "a project opens inside it",
      apply: () =>
        state.projects.push({ environmentId: secondary, workspaceRoot: "/worktrees/thread/app" }),
    },
  ])("keeps an approved worktree when $change during the dialog", async (row) => {
    vi.useFakeTimers();
    state.serverConfig.shellThreadFamilies = true;
    seedWorktreeThread();
    state.worktreeThreadIds = [target.threadId];
    state.confirm.mockImplementation(async () => {
      row.apply();
      return { confirmed: true, checked: true };
    });
    const deletion = useThreadActions().confirmAndDeleteThread(target);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await deletion)._tag).toBe("Success");
    expect(state.requests).toContainEqual(
      expect.objectContaining({ action: "delete", input: { threadId: target.threadId } }),
    );
    expect(removedWorktreeEnvironments()).toEqual([]);
    expect(state.toasts).toEqual([]);
  });

  it("ignores a duplicate delete and sends no second delete for a subagent its parent's delete took", async () => {
    const subagentRef = scopeThreadRef(secondary, ThreadId.make("subagent"));
    seedWorktreeThread([{ id: subagentRef.threadId, relationship: "subagent" }]);
    const answers = new Map<string, (choice: { confirmed: boolean; checked: boolean }) => void>();
    state.confirm.mockImplementation(
      (message) =>
        new Promise((resolve) => {
          answers.set(message, resolve);
          if (answers.size === 2) answers.get("Parent?")!({ confirmed: true, checked: false });
        }),
    );
    const actions = useThreadActions();
    const parentDeletion = actions.confirmThreadDeletion([target], () => "Parent?");
    expect(await actions.confirmThreadDeletion([target], () => "Parent?")).toBeNull();
    const subagentDeletion = actions.confirmThreadDeletion([subagentRef], () => "Subagent?");
    await parentDeletion;
    answers.get("Subagent?")!({ confirmed: true, checked: false });
    expect((await subagentDeletion)?.firstFailure).toBeNull();
    expect(
      state.requests.flatMap(({ action, input }) => (action === "delete" ? [input.threadId] : [])),
    ).toEqual([target.threadId]);
  });

  it("offers to delete the worktree that only its side chats and subagents share", async () => {
    const sideChatId = ThreadId.make("side-chat");
    const subagentId = ThreadId.make("subagent");
    seedWorktreeThread([
      { id: sideChatId, relationship: "fork", sideChat: true },
      { id: subagentId, relationship: "subagent" },
      { id: ThreadId.make("nested-subagent"), parentId: subagentId, relationship: "subagent" },
      {
        id: ThreadId.make("nested-side-chat"),
        parentId: subagentId,
        relationship: "fork",
        sideChat: true,
      },
    ]);
    const sideChatRef = scopeThreadRef(secondary, sideChatId);
    setThreadDetailsExpanded(sideChatRef, "issues", true);
    // The middle subagent's shell can leave before its own subagent's does.
    state.afterRequest = (action) => {
      if (action === "delete") state.threads = state.threads.filter(({ id }) => id !== subagentId);
    };
    await expectWorktreeDelete("removed");
    expect(readThreadDetailsExpanded(sideChatRef, "issues")).toBe(false);
  });

  it("offers to delete the worktree when idle subagents are omitted from the shell, and keeps it if family lookup fails", async () => {
    state.serverConfig.shellThreadFamilies = true;
    seedWorktreeThread();
    const subagentId = ThreadId.make("idle-subagent");
    const nestedId = ThreadId.make("idle-nested-subagent");
    const occupants = [target.threadId, subagentId, nestedId];
    state.worktreeThreadIds = occupants;
    state.familyThreads = [
      {
        id: subagentId,
        lineage: { parentThreadId: target.threadId, relationshipToParent: "subagent" },
      },
      {
        id: nestedId,
        lineage: { parentThreadId: subagentId, relationshipToParent: "subagent" },
      },
    ];
    await expectWorktreeDelete("removed");

    state.lookupFailures.set("family", "fail");
    state.worktreeThreadIds = occupants;
    state.confirm.mockClear();
    state.requests = [];
    await expectWorktreeDelete("kept");
    expect(state.toasts).toEqual([]);
  });

  it("keeps the worktree when a regular fork child shares it under another spelling", async () => {
    seedWorktreeThread([{ id: ThreadId.make("fork"), relationship: "fork" }]);
    state.threads[0]!.worktreePath = "C:\\worktrees\\thread";
    state.threads[1]!.worktreePath = "c:/worktrees/thread/";
    await expectWorktreeDelete("kept");
  });

  it.each([
    { case: "another thread works in a checkout inside it", thread: "/worktrees/thread/nested" },
    { case: "a project's root is the worktree", project: "/worktrees/thread/" },
    { case: "a project's root is inside it", project: "/worktrees/thread/packages/app" },
  ])("keeps the worktree when $case", async ({ thread, project }) => {
    seedWorktreeThread();
    if (thread) addRootThread("nested", thread);
    if (project) state.projects.push({ environmentId: secondary, workspaceRoot: project });
    await expectWorktreeDelete("kept");
  });

  it("keeps a worktree on non-family servers when a holding thread leaves the shell and fails to delete", async () => {
    seedWorktreeThread();
    const otherRef = addRootThread("other", "/worktrees/other");
    state.failingDeleteIds.add(otherRef.threadId);
    state.confirm.mockImplementation(async () => {
      state.threads = state.threads.filter(({ id }) => id !== otherRef.threadId);
      return { confirmed: true, checked: true };
    });
    await useThreadActions().confirmThreadDeletion([target, otherRef], () => "Delete?");
    expect(
      state.requests.flatMap(({ action, input }) =>
        action === "removeWorktree" ? [(input as { path?: string }).path] : [],
      ),
    ).toEqual(["/worktrees/thread"]);
  });

  it("keeps a bulk-approved worktree that a thread joins while an earlier one is removed", async () => {
    seedWorktreeThread();
    const otherRef = addRootThread("other", "/worktrees/other");
    state.afterRequest = (action) => {
      if (action === "removeWorktree") addRootThread("newcomer", "/worktrees/other");
    };
    await useThreadActions().confirmThreadDeletion([target, otherRef], () => "Delete?");
    expect(
      state.requests.flatMap(({ action, input }) =>
        action === "removeWorktree" ? [(input as { path?: string }).path] : [],
      ),
    ).toEqual(["/worktrees/thread"]);
  });
});
