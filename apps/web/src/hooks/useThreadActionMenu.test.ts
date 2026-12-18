import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ThreadId,
  type ContextMenuItem,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
// Its toast description is a React element; this test's React mock renders none.
vi.mock("../components/errors/ErrorDetails", () => ({
  errorToastDescription: (error: unknown) => String(error),
}));
vi.mock("../product/threadActions", () => ({
  productThreadActions: () => [
    { id: "feature:test:act", label: "Act", run: () => recordEffect("feature") },
  ],
  runProductThreadAction: (
    actions: ReadonlyArray<{ readonly id: string; readonly run: () => void }>,
    menuId: string,
  ) => actions.find((action) => action.id === menuId)?.run(),
}));
vi.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: vi.fn(),
  ungrouped: vi.fn(),
  useSetThreadGroups: () => vi.fn(),
}));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("../threadPopoutActions", () => ({ popOutThread: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
}));
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useMessages: () => (message: string) => message,
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.granted.has(environmentId),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readThreadShell: () => ({
    id: "thread",
    environmentId: "secondary",
    projectId: "project",
    title: "Thread",
    branch: "main",
    worktreePath: null,
    lineage: { relationshipToParent: null },
    runtime: null,
    latestRun: state.latestRun,
  }),
  readProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  readCanMoveThreadWorkspace: (environmentId: string) => state.granted.has(environmentId),
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "primary" }));
vi.mock("../state/threads", () => ({ threadEnvironment: { updateMetadata: "metadata" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => async () => {
    recordEffect("metadata");
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: () => state.completed.resolve() },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));

import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { useThreadActionMenu } from "./useThreadActionMenu";

const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

beforeEach(() => {
  state.granted = new Set(["primary"]);
  state.effects = [];
  state.latestRun = null;
  state.completed = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it.each(["rename", "regenerate-title", "delete", "pin", "settle", "archive"] as const)(
    "%s rechecks after the native menu closes",
    async (action) => {
      state.granted.add("secondary");
      const choice = deferred<ThreadActionMenuId | null>();
      state.show.mockReturnValue(choice.promise);
      createMenu().openMenu(position);
      state.granted.delete("secondary");
      choice.resolve(action);
      await state.completed.promise;
      expect(state.effects).toEqual([]);
    },
  );

  it("runs a feature entry once chosen", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("feature:test:act");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["feature"]);
  });

  it("offers find only to a header that can open it, without task permission", async () => {
    createMenu().openMenu(position);
    expect(state.show.mock.calls[0]![0].some((item) => item.id === "find")).toBe(false);
    state.show.mockResolvedValue("find");
    const onFind = vi.fn(() => recordEffect("find"));
    createMenu({ onFind }).openMenu(position);
    await state.completed.promise;
    const items = state.show.mock.calls[1]![0];
    expect(items[0]).toMatchObject({ id: "find", label: "Find in thread" });
    expect(items[0]?.disabled).not.toBe(true);
    expect(state.effects).toEqual(["find"]);
    expect(onFind).toHaveBeenCalledExactlyOnceWith(target);
  });
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});
