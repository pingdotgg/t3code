import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopThreadNotification,
  DesktopThreadNotificationEvent,
} from "@t3tools/contracts/ipc";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  onlyWhenNeeded: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      agentAlerts: ((target: { environmentId: string }) =>
        alertAtom(target.environmentId)) as never,
      configValueAtom: ((id: string) => configAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      get projectsAtom() {
        return projectsAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  isClientSettingsHydrated: () => true,
  subscribeClientSettingsHydration: () => () => undefined,
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    notificationsOnlyWhenNeeded: state.onlyWhenNeeded,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const alertAtom = Atom.family((_id: string) => Atom.make<unknown>(AsyncResult.initial()));
// Only "one" runs a server that serves agent alerts.
const configAtom = Atom.family((id: string) =>
  Atom.make<unknown>({ environment: { capabilities: id === "one" ? { agentAlerts: true } : {} } }),
);
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make<ReadonlyMap<string, "approval" | "user_input">>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const projectsAtom = Atom.make(
  ["project", "other"].map((id) => ({
    id,
    environmentId: "one",
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
    scripts: [],
  })),
);
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
  quiet: false,
  lastVisitedAt: null as DateTime.Utc | null,
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunQuiet: input.quiet,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: input.lastVisitedAt,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.onlyWhenNeeded = false;
  state.settingsListeners.clear();
  const unfiltered = { sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] };
  useUiStateStore.setState(unfiltered);
  stack.defer(() => useUiStateStore.setState(unfiltered));
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(noRequestsAtom, new Map());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    // The stream never ends, so its atom marks every alert as waiting for more.
    alert: (environmentId: string, alert: { id: string; threadId: string; body: string }) =>
      testRegistry.set(alertAtom(environmentId), AsyncResult.success(alert, { waiting: true })),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("notifies for a request added while a cursor-only snapshot keeps the thread list", async () => {
  await using app = setup();
  const initial = shell();
  app.setEnvironmentIds(["one"]);
  state.shells.set("one", initial);
  app.start();

  state.shells.set("one", {
    ...initial,
    snapshot: Option.map(initial.snapshot, (value) => ({ ...value, snapshotSequence: 1 })),
  });
  registry.set(noRequestsAtom, new Map([["thread", "approval"]]));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
});

it.each(["hasPendingApprovals"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("uses native Windows completion notifications without a persistent browser banner", async () => {
  await using app = setup();
  const show = vi.fn<(notification: DesktopThreadNotification) => Promise<boolean>>(
    async () => true,
  );
  const revealWindow = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  let emit: ((event: DesktopThreadNotificationEvent) => void) | undefined;
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    getLocalEnvironmentEnabled: () => true,
    threadNotifications: {
      show,
      close,
      setReady: async () => undefined,
      onEvent: (listener: (event: DesktopThreadNotificationEvent) => void) => {
        emit = listener;
        return () => undefined;
      },
    },
    revealWindow,
    onNotificationBadgeClear: () => () => undefined,
  });
  state.shells.set("one", sideChat(thread.latestTurn));
  app.start();
  using _timers = fakeTimers();
  const completed = sideChat({
    turnId: "turn",
    state: "completed",
    completedAt: "2026-09-13T07:00:01.000Z",
  });
  state.shells.set("one", completed);
  await vi.runOnlyPendingTimersAsync();
  expect(show).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: "one",
      threadId: "side-chat",
      sideChatParentId: "parent",
      title: "Thread completed",
      body: "Side question",
    }),
  );
  expect(TestNotification.sent).toEqual([]);
  const shown = show.mock.calls[0]![0];
  const parent = { environmentId: shown.environmentId, threadId: ThreadId.make("parent") };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => useRightPanelStore.getState().removeThread(parent));

  // A saved remote can load before the primary environment and its threads.
  app.setEnvironmentIds(["two"]);
  close.mockClear();
  const clicked = { ...shown, id: "c815595b-7739-4ff0-aef9-ec101a341639" };
  emit!({ type: "restore", notifications: [clicked] });
  emit!({ type: "activated", target: clicked });
  expect(revealWindow).toHaveBeenCalledTimes(1);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: parent,
  });
  expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, parent)?.id).toBe(
    "thread:side-chat",
  );
  expect(state.badge).toHaveBeenLastCalledWith(0);

  const retained = { ...shown, id: "36dd0c75-70bf-4123-a79f-53444c5b3ab7" };
  emit!({ type: "restore", notifications: [retained] });
  state.shells.set("one", { status: "empty", snapshot: Option.none() });
  app.setEnvironmentIds(["two", "one"]);
  state.shells.set("one", completed);
  expect(close).not.toHaveBeenCalled();
  app.setEnvironmentIds(["two"]);
  expect(close).toHaveBeenCalledWith(retained.id);
  emit!({ type: "failed", notification: retained });
  expect(TestNotification.sent).toEqual([]);
});

it("falls back to a tracked browser notification when native delivery fails", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  let emit: ((event: DesktopThreadNotificationEvent) => void) | undefined;
  const show = vi.fn<(notification: DesktopThreadNotification) => Promise<boolean>>(
    async () => true,
  );
  const close = vi.fn(async () => undefined);
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    threadNotifications: {
      show,
      close,
      setReady: async () => undefined,
      onEvent: (listener: (event: DesktopThreadNotificationEvent) => void) => {
        emit = listener;
        return () => undefined;
      },
    },
    onNotificationBadgeClear: () => () => undefined,
    revealWindow: async () => undefined,
  });
  app.start();
  state.badge.mockClear();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
  const shown = show.mock.calls[0]![0];
  expect(TestNotification.sent).toHaveLength(0);
  emit!({ type: "failed", notification: shown });
  emit!({ type: "failed", notification: shown });
  expect(TestNotification.sent).toHaveLength(1);
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Approval needed");
  expect(notification.options).toMatchObject({
    body: "Test thread",
    tag: expect.stringContaining(shown.tag),
  });
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(state.badge.mock.calls).not.toContainEqual([0]);
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith(shown.id);
  expect(notification.close).not.toHaveBeenCalled();
  state.mode = "off";
  app.changeSettings();
  expect(notification.close).toHaveBeenCalledOnce();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("presents a single completion when a connected monitor finishes its run with a final wake", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  state.mode = "notifications-and-sound";
  app.start();
  const watching = (
    turnId: string,
    turnState: string,
    completedAt: string | null,
    latestRunBackgroundWake: boolean,
    pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
  ) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId, state: turnState, completedAt },
          }),
          latestRunBackgroundWake,
          pendingBackgroundTasks,
        },
      ],
    }),
  });
  const monitor = [{ taskId: "watch", kind: "monitor" as const }];
  const titles = () => TestNotification.sent.map(({ title }) => title);
  state.shells.set(
    "one",
    watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  state.shells.set("one", watching("wake", "running", null, true, monitor));
  state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor));
  expect(titles()).toEqual(["Thread completed"]);

  // The adapter drains the roster before the final wake starts.
  state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
  expect(titles()).toEqual(["Thread completed"]);

  state.shells.set("one", watching("final", "running", null, false, []));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(titles()).toEqual(["Thread completed", "Thread completed"]);
  expect(state.sound).toHaveBeenCalledTimes(2);
});

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it("closes a completion notification once the thread is read on another client", async () => {
  await using app = setup();
  app.start();
  const completedAt = "2026-09-13T07:05:00.000Z";
  const completed = (lastVisitedAt: string | null) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId: "turn", state: "completed", completedAt },
          }),
          lastVisitedAt: lastVisitedAt === null ? null : DateTime.makeUnsafe(lastVisitedAt),
        },
      ],
    }),
  });
  state.shells.set("one", completed(null));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Thread completed");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.shells.set("one", completed("2026-09-13T07:06:00.000Z"));
  expect(notification.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("stays quiet for finished turns but still alerts approvals when only notifying on need", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.onlyWhenNeeded = true;
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    }),
  );
  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(state.sound).toHaveBeenCalledWith("input", expect.any(Function));
});

it("clears the macOS badge on focus without withdrawing the clickable banner", async () => {
  await using app = setup();
  const onNotificationBadgeClear = vi.fn<(_listener: () => void) => () => void>(() => () => {});
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    onNotificationBadgeClear,
    revealWindow: async () => {},
  });
  app.start();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const first = TestNotification.sent[0]!;
  onNotificationBadgeClear.mock.calls[0]![0]();
  window.dispatchEvent(new Event("focus"));
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(first.close).not.toHaveBeenCalled();

  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  expect(first.close).not.toHaveBeenCalled();
  first.dispatchEvent(new Event("click"));
  expect(first.close).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
  const second = TestNotification.sent[1]!;
  expect(second.close).not.toHaveBeenCalled();
  state.shells.set("two", shell({ hasPendingApprovals: true, pendingRequestId: "request-2" }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
  const replacement = TestNotification.sent[2]!;
  expect(replacement.tag).not.toBe(second.tag);
  second.dispatchEvent(new Event("close"));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  app.openThread("two", "thread");
  expect(replacement.close).toHaveBeenCalledOnce();
});

it("gives each Windows notification for a thread its own tag and closes the previous one", async () => {
  await using app = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  app.start();
  const waiting = (pendingRequestId: string) =>
    shell({ hasPendingApprovals: true, pendingRequestId });
  state.shells.set("one", waiting("request-1"));
  state.shells.set("one", waiting("request-2"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  const [first, second] = TestNotification.sent;
  expect(second!.tag).not.toBe(first!.tag);
  expect(first!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  second!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("follows this tab's project filter without replaying suppressed alerts", async () => {
  await using app = setup();
  app.start();
  const completed = (turnId: string, completedAt: string) =>
    shell({ latestTurn: { turnId, state: "completed", completedAt } });
  const titles = () => TestNotification.sent.map(({ title }) => title);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  state.shells.set("one", completed("turn", "2026-09-13T07:00:01.000Z"));
  expect(titles()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  expect(titles()).toEqual([]);

  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completed("next", "2026-09-13T07:00:05.000Z"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("stays quiet for environments hidden in the sidebar", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [EnvironmentId.make("two")] });
  app.start();

  state.shells.set("two", shell({ title: "Hidden", hasPendingApprovals: true }));
  state.shells.set("one", shell({ title: "Visible", hasPendingApprovals: true }));

  await vi.waitFor(() => expect(TestNotification.sent.length).toBeGreaterThan(0));
  expect(TestNotification.sent.map(({ options }) => options.body)).toEqual(["Visible"]);

  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [EnvironmentId.make("one")] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("notifies like the sidebar when the filtered project has not loaded", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["offline:/repo/elsewhere"] });
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
});

const sideChat = (latestTurn: (typeof thread)["latestTurn"], hasPendingApprovals = false) => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({ ...thread, id: "parent" }),
      {
        ...toV2ThreadShell({
          ...thread,
          id: "side-chat",
          title: "Side question",
          latestTurn,
          hasPendingApprovals,
        }),
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "parent",
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
  }),
});

it("notifies when a side chat finishes", async () => {
  await using app = setup();
  state.shells.set("one", sideChat(thread.latestTurn));
  app.start();
  // Its requests notify through the parent, so only the result is its own.
  state.shells.set("one", sideChat(thread.latestTurn, true));
  const completed = sideChat({
    turnId: "turn",
    state: "completed",
    completedAt: "2026-09-13T07:00:01.000Z",
  });
  state.shells.set("one", completed);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Thread completed");
  expect(TestNotification.sent[0]?.options.body).toBe("Side question");
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "parent" },
  });

  // A side chat can also arrive already at rest, after the alert for its last turn.
  state.shells.set("one", shell({ id: "parent" }));
  app.alert("one", { id: "late", threadId: "side-chat", body: "Job finished" });
  state.shells.set("one", completed);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(TestNotification.sent[1]?.options.body).toBe("Job finished");
});

it("shows an agent's alert once as a desktop notification that opens its thread", async () => {
  await using app = setup();
  // Left in the atom by an earlier subscription.
  app.alert("one", { id: "tool-0", threadId: "thread", body: "already shown" });
  state.shells.set("one", { ...shell(), status: "synchronizing" });
  app.start();
  const alert = { id: "tool-1", threadId: "thread", body: "fleet.lock stuck" };
  app.alert("one", alert);
  expect(TestNotification.sent).toEqual([]);
  // A scheduled run whose only reply was the alert completes quietly while the shell syncs.
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
      quiet: true,
    }),
  );
  // A reconnect replays the last alert the stream held.
  app.alert("one", { ...alert });
  app.alert("one", { ...alert, id: "tool-1b", body: "another alert" });
  app.alert("one", { ...alert });
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  app.alert("one", { ...alert, id: "tool-2", threadId: "gone" });
  // An older server must never receive an alert subscription.
  expect(registry.getNodes().has(alertAtom("two"))).toBe(false);
  state.shells.set("one", shell({ archivedAt: "2026-09-13T07:00:00.000Z" }, { id: "live" }));
  app.alert("one", { ...alert, id: "tool-4" });
  // Wait for a later presentation on the same stream before checking what stayed quiet.
  app.alert("one", { id: "tool-5", threadId: "live", body: "still live" });
  await vi.waitFor(() =>
    expect(TestNotification.sent.map((n) => n.options.body)).toContain("still live"),
  );

  expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
    ["Test thread", "fleet.lock stuck"],
    ["Test thread", "another alert"],
    ["Test thread", "still live"],
  ]);
  expect(state.badge).toHaveBeenLastCalledWith(3);
  expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("skips a buffered alert read on another client during shell sync", async () => {
  await using app = setup();
  app.start();
  state.shells.set("one", { ...shell(), status: "synchronizing" });
  app.alert("one", { id: "before", threadId: "thread", body: "already read" });
  state.shells.set("one", shell({ lastVisitedAt: SHELL_NOW }));
  app.alert("one", { id: "after", threadId: "thread", body: "unread" });

  await vi.waitFor(() =>
    expect(TestNotification.sent.map((n) => n.options.body)).toContain("unread"),
  );
  expect(TestNotification.sent.map((n) => n.options.body)).toEqual(["unread"]);
});

it("keeps an agent's alert on screen when its thread then completes", async () => {
  await using app = setup();
  state.shells.set("one", shell({ id: "other" }));
  app.start();
  // The alert stream can beat the batched shell update that adds its thread.
  const alert = { id: "tool-1", threadId: "thread", body: "fleet.lock stuck" };
  app.alert("one", alert);
  state.shells.set("one", shell({ id: "other" }));
  app.alert("one", { ...alert });
  state.shells.set("one", shell());
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );

  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual([
    "Test thread",
    "Thread completed",
  ]);
  expect(TestNotification.sent[0]!.close).not.toHaveBeenCalled();
});

it.each([
  ["completed", "Thread completed"],
  ["error", "Thread failed"],
])("notifies once when a finished side chat's follow-up is %s offline", async (result, title) => {
  await using app = setup();
  const firstTurn = { turnId: "first", state: result, completedAt: "2026-09-13T07:00:01.000Z" };
  const first = sideChat(firstTurn);
  const followUp = sideChat({
    turnId: "follow-up",
    state: result,
    completedAt: "2026-09-13T07:05:00.000Z",
  });
  state.shells.set("one", sideChat(firstTurn, true));
  app.start();
  // Closing a request that hid the first result must not announce it.
  state.shells.set("one", first);
  state.shells.set("one", { ...first, status: "cached" });
  state.shells.set("one", followUp);
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  state.shells.set("one", { ...followUp, status: "cached" });
  state.shells.set("one", followUp);
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual([title]);
});

it.each(["macOS notification", "toast"])(
  "closes a side chat's %s when its parent opens with it in the panel",
  async (surface) => {
    await using app = setup();
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      onNotificationBadgeClear: () => () => {},
      revealWindow: async () => {},
    });
    const parentRef = {
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("parent"),
    };
    useRightPanelStore.getState().openThread(parentRef, ThreadId.make("side-chat"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => useRightPanelStore.getState().removeThread(parentRef));
    state.inApp = true;
    focused = surface === "toast";
    state.toast.mockReturnValue("side-chat-toast");
    state.shells.set("one", sideChat(thread.latestTurn));
    app.start();
    app.openThread("one", "elsewhere");
    state.shells.set(
      "one",
      sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
    );
    const sent = () => (surface === "toast" ? state.toast.mock.calls : TestNotification.sent);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    focused = true;
    window.dispatchEvent(new Event("focus"));
    app.openThread("one", "parent");
    if (surface === "toast") expect(state.closeToast).toHaveBeenCalledWith("side-chat-toast");
    else expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  },
);
