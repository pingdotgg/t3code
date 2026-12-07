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
  pair: null as { readonly lifecycle: string; readonly paused: boolean } | null,
  pairDenied: new Set<string>(),
  pairRuns: [] as string[],
  pairLookups: [] as Array<readonly [string | null, string | null]>,
  pairControlsFor: [] as Array<{ environmentId: string | null; initiative: string | null }>,
  primary: "primary" as string | null,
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

vi.mock("../components/chat/pair/pairState", () => ({
  usePairForThread: (environmentId: string | null, threadId: string | null) => {
    state.pairLookups.push([environmentId, threadId]);
    return environmentId === null || state.pair === null
      ? null
      : {
          role: "planner",
          pair: {
            initiative: "checkout",
            lifecycle: state.pair.lifecycle,
            supervision: { paused: state.pair.paused },
          },
        };
  },
}));
vi.mock("../components/chat/pair/usePairActions", () => ({
  usePairActions: (environmentId: string | null, pair: { initiative: string } | null) => {
    state.pairControlsFor.push({ environmentId, initiative: pair?.initiative ?? null });
    return {
      busy: null,
      allowed: (action: string) => !state.pairDenied.has(action),
      run: async (action: string) => {
        state.pairRuns.push(action);
        recordEffect(`pair:${action}`);
      },
    };
  },
}));
vi.mock("../components/CustomSnoozeDialog", () => ({ requestCustomSnooze: vi.fn() }));
vi.mock("./useContinueInTerminal", () => ({ useContinueInTerminal: () => vi.fn() }));
vi.mock("../pluginCards/live/liveAtoms", () => ({ readThreadCliSession: () => null }));
vi.mock("../components/cliSession.logic", () => ({ isClaudeThread: () => false }));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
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
    runtime: null,
    latestRun: state.latestRun,
  }),
  useProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => state.primary,
  readEnvironmentProviders: () => [],
}));
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
}));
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
  state.pair = null;
  state.pairDenied = new Set();
  state.pairRuns = [];
  state.pairLookups = [];
  state.pairControlsFor = [];
  state.primary = "primary";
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

describe("thread menu mark unread", () => {
  it.each([
    ["completed", true],
    ["interrupted", false],
    ["cancelled", false],
  ] as const)("a %s latest run offers Mark unread: %s", (status, offered) => {
    // A stopped run never shows Done, so marking it unread would change nothing.
    state.latestRun = { status, completedAt: "2026-01-01T00:00:00.000Z" };
    createMenu().openMenu(position);
    const items = state.show.mock.calls[0]![0];
    expect(items.some((item) => item.id === "mark-unread")).toBe(offered);
  });
});

describe("thread menu pair controls", () => {
  const ids = () => state.show.mock.calls[0]![0].map((item) => item.id);

  it("leads a running pair's menu with its controls and nothing pair-related otherwise", () => {
    state.granted.add("secondary");
    createMenu().openMenu(position);
    expect(ids().some((id) => id.startsWith("pair-"))).toBe(false);

    state.show.mockClear();
    state.pair = { lifecycle: "running", paused: false };
    createMenu().openMenu(position);
    expect(ids().slice(0, 4)).toEqual([
      "pair-pause-supervision",
      "pair-check-in",
      "pair-stop",
      "pair-settle",
    ]);
  });

  it("offers Resume supervision while paused and only Settle once stopped", () => {
    state.granted.add("secondary");
    state.pair = { lifecycle: "paused", paused: true };
    createMenu().openMenu(position);
    expect(ids().slice(0, 2)).toEqual(["pair-resume-supervision", "pair-check-in"]);

    state.show.mockClear();
    state.pair = { lifecycle: "stopped", paused: false };
    createMenu().openMenu(position);
    expect(ids().filter((id) => id.startsWith("pair-"))).toEqual(["pair-settle"]);
  });

  it("looks the pair up, and runs its actions, for the thread's own environment", () => {
    state.pair = { lifecycle: "running", paused: false };
    createMenu();
    expect(state.pairLookups).toEqual([["secondary", "thread"]]);
    expect(state.pairControlsFor).toEqual([{ environmentId: "secondary", initiative: "checkout" }]);
  });

  it.each(["primary", null] as const)(
    "looks up no pair, and no environment, with no thread and primary %s",
    (primary) => {
      state.primary = primary;
      state.pair = { lifecycle: "running", paused: false };
      const menu = useThreadActionMenu({
        threadRef: null,
        projectCwd: null,
        canShareWithGuest: false,
      });
      expect(menu.readMenu()).toBeNull();
      expect(state.pairLookups).toEqual([[null, null]]);
      expect(state.pairControlsFor).toEqual([{ environmentId: null, initiative: null }]);
    },
  );

  it("shows no pair items without operate permission", () => {
    state.pair = { lifecycle: "running", paused: false };
    createMenu().openMenu(position);
    expect(ids().some((id) => id.startsWith("pair-"))).toBe(false);
  });

  it("leaves out an action the connection may not run", () => {
    state.granted.add("secondary");
    state.pair = { lifecycle: "running", paused: false };
    state.pairDenied.add("check-in");
    createMenu().openMenu(position);
    expect(ids().slice(0, 3)).toEqual(["pair-pause-supervision", "pair-stop", "pair-settle"]);
  });

  it.each([
    ["pair-pause-supervision", "pause-supervision"],
    ["pair-resume-supervision", "resume-supervision"],
    ["pair-check-in", "check-in"],
    ["pair-stop", "stop"],
    ["pair-settle", "settle"],
  ] as const)("choosing %s runs the pair's %s and nothing else", async (id, action) => {
    state.granted.add("secondary");
    state.pair = { lifecycle: "running", paused: false };
    state.show.mockResolvedValue(id);
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.pairRuns).toEqual([action]);
    expect(state.effects).toEqual([`pair:${action}`]);
  });

  it("refuses a pair action chosen after operate was revoked", async () => {
    state.granted.add("secondary");
    state.pair = { lifecycle: "running", paused: false };
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve("pair-stop");
    await state.completed.promise;
    expect(state.pairRuns).toEqual([]);
  });
});
