import type { AnyRouter } from "@tanstack/react-router";
import {
  type DesktopBridge,
  type DesktopThreadNotificationActivation,
  type DesktopThreadNotificationResult,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE,
  WINDOWS_THREAD_NOTIFICATION_SW_PATH,
  WINDOWS_THREAD_NOTIFICATION_TAG,
} from "../threadNotifications";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(
  import("./ui/toast"),
  () =>
    ({
      toastManager: { add: state.toast, close: state.closeToast },
    }) as never,
);
vi.mock(
  import("../state/shell"),
  () =>
    ({
      environmentShell: { stateValueAtom: (id: string) => shellAtom(id) },
    }) as never,
);
vi.mock(
  import("../state/presentation"),
  () =>
    ({
      environmentSummaries: {
        get environmentIdsAtom() {
          return environmentIdsAtom;
        },
      },
    }) as never,
);
vi.mock(
  import("../state/threads"),
  () =>
    ({
      environmentThreadShells: {
        pendingSubagentRequestsAtom: () => noRequestsAtom,
        get delegatedUnderParentAtom() {
          return noDelegatedAtom;
        },
        get hiddenThreadKeysAtom() {
          return hiddenThreadKeysAtom;
        },
        get anyEnvironmentHidingAtom() {
          return anyEnvironmentHidingAtom;
        },
        get threadRefsAtom() {
          return threadRefsAtom;
        },
      },
    }) as never,
);
vi.mock(
  import("../hooks/useSettings"),
  () =>
    ({
      subscribeClientSettings: (listener: () => void) => {
        state.settingsListeners.add(listener);
        return () => state.settingsListeners.delete(listener);
      },
      getClientSettings: () => ({
        notificationMode: state.mode,
        inAppNotificationsEnabled: state.inApp,
      }),
    }) as never,
);
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const hiddenThreadKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const anyEnvironmentHidingAtom = Atom.make(false);
const threadRefsAtom = Atom.make<ReadonlyArray<never>>([]);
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
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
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
function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeServiceWorker extends EventTarget {
  state: ServiceWorkerState;
  constructor(initialState: ServiceWorkerState) {
    super();
    this.state = initialState;
  }
  setState(nextState: ServiceWorkerState) {
    this.state = nextState;
    this.dispatchEvent(new Event("statechange"));
  }
}

interface FakeSwRegistration {
  active: FakeServiceWorker | null;
  installing: FakeServiceWorker | null;
  waiting: FakeServiceWorker | null;
  showNotification: ReturnType<typeof vi.fn>;
  getNotifications: ReturnType<typeof vi.fn>;
}

function createFakeSwRegistration(initialState: ServiceWorkerState = "activated"): {
  readonly registration: FakeSwRegistration;
  readonly worker: FakeServiceWorker;
} {
  const worker = new FakeServiceWorker(initialState);
  const registration: FakeSwRegistration = {
    active: initialState === "activated" ? worker : null,
    installing: initialState === "installing" ? worker : null,
    waiting: initialState === "installed" ? worker : null,
    showNotification: vi.fn(async () => undefined),
    getNotifications: vi.fn(async () => []),
  };
  return { registration, worker };
}

function createFakeServiceWorkerContainer(options?: {
  readonly register?: ReturnType<typeof vi.fn>;
  readonly ready?: Promise<FakeSwRegistration>;
}) {
  const target = new EventTarget();
  const register = options?.register ?? vi.fn(async () => createFakeSwRegistration().registration);
  const container = {
    register,
    ready: options?.ready ?? new Promise<FakeSwRegistration>(() => {}),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  return { container, register };
}

function fakeTimers(): Disposable {
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

function stubGlobal(name: string, value: unknown): Disposable {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  return {
    [Symbol.dispose]() {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    },
  };
}

interface SetupOptions {
  readonly platform?: string;
  readonly desktopBridge?: Partial<DesktopBridge> | undefined;
  readonly isSecureContext?: boolean;
  readonly serviceWorker?: unknown;
  readonly hasServiceWorker?: boolean;
}

// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup(options: SetupOptions = {}) {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  stack.use(fakeTimers());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(hiddenThreadKeysAtom, new Set());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(
    stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        desktopBridge: options.desktopBridge,
        isSecureContext: options.isSecureContext ?? false,
        location: { origin: "https://t3.test" },
        focus: vi.fn(),
      }),
    ),
  );
  stack.use(
    stubGlobal(
      "document",
      Object.defineProperty(
        Object.assign(new EventTarget(), { hasFocus: () => focused }),
        "visibilityState",
        { get: () => visibility },
      ),
    ),
  );
  stack.use(
    stubGlobal("navigator", {
      platform: options.platform ?? "Linux x86_64",
      ...(options.hasServiceWorker === false ? {} : { serviceWorker: options.serviceWorker }),
    }),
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
    setHiddenThreadKeys: (keys: ReadonlySet<string>) =>
      testRegistry.set(hiddenThreadKeysAtom, keys),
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

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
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

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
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
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("presents completion notifications and sound as soon as the shell completes", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it.each([
  {
    client: "desktop app",
    when: "at startup",
    bridge: { getClientPlatform: () => "win32" },
    beforeGesture: 1,
  },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup({ desktopBridge: bridge });
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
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
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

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

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});

it("uses desktopBridge thread notifications on Windows Electron for background alerts, activation, focus clearing, and pruning while keeping foreground toasts", async () => {
  const badgeClearListeners = new Set<() => void>();
  const activateListeners = new Set<(target: DesktopThreadNotificationActivation) => void>();
  const showThreadNotification = vi.fn(
    async (): Promise<DesktopThreadNotificationResult> => "shown",
  );
  const dismissThreadNotification = vi.fn(async () => undefined);

  await using app = setup({
    platform: "Win32",
    desktopBridge: {
      getClientPlatform: () => "win32",
      setNotificationBadge: vi.fn(async () => undefined),
      onNotificationBadgeClear: (listener) => {
        badgeClearListeners.add(listener);
        return () => badgeClearListeners.delete(listener);
      },
      showThreadNotification,
      dismissThreadNotification,
      onThreadNotificationActivate: (listener) => {
        activateListeners.add(listener);
        return () => activateListeners.delete(listener);
      },
    },
  });
  state.inApp = true;
  state.shells.set(
    "one",
    shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
  );
  state.shells.set("two", shell({ id: "thread-c", title: "Gamma" }));
  app.start();
  dismissThreadNotification.mockClear();

  state.shells.set(
    "one",
    shell(
      {
        id: "thread-a",
        title: "Alpha",
        latestTurn: {
          turnId: "turn-1",
          state: "completed",
          completedAt: "2026-09-13T07:01:00.000Z",
        },
      },
      { id: "thread-b", title: "Beta" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(TestNotification.sent).toEqual([]);
  expect(showThreadNotification).toHaveBeenLastCalledWith({
    environmentId: EnvironmentId.make("one"),
    threadId: ThreadId.make("thread-a"),
    title: "Thread completed",
    body: "Alpha",
    actionLabel: "Open thread",
  });

  state.shells.set(
    "one",
    shell(
      {
        id: "thread-a",
        title: "Alpha",
        latestTurn: {
          turnId: "turn-1",
          state: "completed",
          completedAt: "2026-09-13T07:01:00.000Z",
        },
      },
      { id: "thread-b", title: "Beta", hasPendingApprovals: true, pendingRequestId: "req-1" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(2);
  expect(showThreadNotification).toHaveBeenLastCalledWith({
    environmentId: EnvironmentId.make("one"),
    threadId: ThreadId.make("thread-b"),
    title: "Approval needed",
    body: "Beta",
    actionLabel: "Open thread",
  });

  // Hiding the earlier replaced thread drops the badge count without dismissing the newer banner.
  app.setHiddenThreadKeys(
    new Set([
      threadKey({ environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-a") }),
    ]),
  );
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(dismissThreadNotification).not.toHaveBeenCalled();

  // Hiding the latest alerted thread dismisses the Windows banner and clears the badge.
  app.setHiddenThreadKeys(
    new Set([
      threadKey({ environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-a") }),
      threadKey({ environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-b") }),
    ]),
  );
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(dismissThreadNotification).toHaveBeenLastCalledWith({ reason: "dismiss" });

  app.setHiddenThreadKeys(new Set());
  showThreadNotification.mockResolvedValueOnce("unsupported");
  state.shells.set("two", shell({ id: "thread-c", title: "Gamma", hasPendingUserInput: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(showThreadNotification).toHaveBeenCalledTimes(3);
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Removing the environment of the active banner dismisses it.
  state.shells.set(
    "two",
    shell({ id: "thread-c", title: "Gamma", hasPendingUserInput: true, pendingRequestId: "req-2" }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(1);
  dismissThreadNotification.mockClear();
  app.setEnvironmentIds(["one"]);
  expect(dismissThreadNotification).toHaveBeenLastCalledWith({ reason: "dismiss" });
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Activation navigates to the target thread and clears pending state.
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha" },
      { id: "thread-b", title: "Beta", hasPendingApprovals: true, pendingRequestId: "req-3" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(1);
  for (const listener of activateListeners) {
    listener({ environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-b") });
  }
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-b") },
  });
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Focus, visible+focused visibilitychange, and onNotificationBadgeClear dismiss without navigating.
  state.navigate.mockClear();
  dismissThreadNotification.mockClear();
  window.dispatchEvent(new Event("focus"));
  expect(dismissThreadNotification).toHaveBeenLastCalledWith({ reason: "focus" });

  dismissThreadNotification.mockClear();
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(dismissThreadNotification).not.toHaveBeenCalled();

  visibility = "visible";
  focused = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(dismissThreadNotification).toHaveBeenLastCalledWith({ reason: "focus" });

  dismissThreadNotification.mockClear();
  for (const listener of badgeClearListeners) listener();
  expect(dismissThreadNotification).toHaveBeenLastCalledWith({ reason: "focus" });
  expect(state.navigate).not.toHaveBeenCalled();

  // Foreground focused alerts still use in-app toasts without calling showThreadNotification.
  const callsBeforeToast = showThreadNotification.mock.calls.length;
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha" },
      { id: "thread-b", title: "Beta", hasPendingApprovals: true, pendingRequestId: "req-4" },
    ),
  );
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(showThreadNotification).toHaveBeenCalledTimes(callsBeforeToast);
});

it("ignores replaced and stale suppressed results from an earlier Windows Electron notification request", async () => {
  const firstShow = createDeferred<DesktopThreadNotificationResult>();
  const secondShow = createDeferred<DesktopThreadNotificationResult>();
  const thirdShow = createDeferred<DesktopThreadNotificationResult>();
  const fourthShow = createDeferred<DesktopThreadNotificationResult>();
  const showThreadNotification = vi
    .fn<() => Promise<DesktopThreadNotificationResult>>()
    .mockReturnValueOnce(firstShow.promise)
    .mockReturnValueOnce(secondShow.promise)
    .mockReturnValueOnce(thirdShow.promise)
    .mockReturnValueOnce(fourthShow.promise);
  const dismissThreadNotification = vi.fn(async () => undefined);

  await using app = setup({
    platform: "Win32",
    desktopBridge: {
      getClientPlatform: () => "win32",
      setNotificationBadge: vi.fn(async () => undefined),
      onNotificationBadgeClear: () => () => undefined,
      showThreadNotification,
      dismissThreadNotification,
      onThreadNotificationActivate: () => () => undefined,
    },
  });
  state.shells.set("one", shell({ id: "thread-a" }, { id: "thread-b" }, { id: "thread-c" }));
  app.start();
  dismissThreadNotification.mockClear();

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b" },
      { id: "thread-c" },
    ),
  );
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", hasPendingApprovals: true, pendingRequestId: "r2" },
      { id: "thread-c" },
    ),
  );
  expect(showThreadNotification).toHaveBeenCalledTimes(2);

  firstShow.resolve("replaced");
  secondShow.resolve("shown");
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(dismissThreadNotification).not.toHaveBeenCalled();

  // A stale "suppressed" from an older request must also leave the newer successor untouched.
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", hasPendingApprovals: true, pendingRequestId: "r3" },
      { id: "thread-b", hasPendingApprovals: true, pendingRequestId: "r2" },
      { id: "thread-c" },
    ),
  );
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", hasPendingApprovals: true, pendingRequestId: "r3" },
      { id: "thread-b", hasPendingApprovals: true, pendingRequestId: "r2" },
      { id: "thread-c", hasPendingApprovals: true, pendingRequestId: "r4" },
    ),
  );
  thirdShow.resolve("suppressed");
  fourthShow.resolve("shown");
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(2);
  expect(dismissThreadNotification).not.toHaveBeenCalled();
});

it.each(["hidden", "removed"] as const)(
  "keeps the newer Windows Electron alert when the previous thread is %s before display settles",
  async (pruning) => {
    const firstShow = createDeferred<DesktopThreadNotificationResult>();
    const secondShow = createDeferred<DesktopThreadNotificationResult>();
    let displayedThread: ThreadId | null = null;
    const showThreadNotification = vi
      .fn<NonNullable<DesktopBridge["showThreadNotification"]>>()
      .mockImplementationOnce((target) => {
        displayedThread = target.threadId;
        return firstShow.promise;
      })
      .mockImplementationOnce((target) => {
        displayedThread = target.threadId;
        return secondShow.promise;
      });
    const dismissThreadNotification = vi.fn(async () => {
      if (displayedThread === "thread-b") secondShow.resolve("suppressed");
      displayedThread = null;
    });

    await using app = setup({
      platform: "Win32",
      desktopBridge: {
        getClientPlatform: () => "win32",
        setNotificationBadge: vi.fn(async () => undefined),
        onNotificationBadgeClear: () => () => undefined,
        showThreadNotification,
        dismissThreadNotification,
        onThreadNotificationActivate: () => () => undefined,
      },
    });
    state.shells.set("one", shell({ id: "thread-a" }));
    state.shells.set("two", shell({ id: "thread-b" }));
    app.start();
    dismissThreadNotification.mockClear();

    state.shells.set("one", shell({ id: "thread-a", hasPendingApprovals: true }));
    firstShow.resolve("shown");
    await firstShow.promise;
    expect(state.badge).toHaveBeenLastCalledWith(1);

    state.shells.set("two", shell({ id: "thread-b", hasPendingUserInput: true }));
    if (pruning === "hidden") {
      app.setHiddenThreadKeys(
        new Set([
          threadKey({
            environmentId: EnvironmentId.make("one"),
            threadId: ThreadId.make("thread-a"),
          }),
        ]),
      );
    } else {
      app.setEnvironmentIds(["two"]);
    }
    expect(displayedThread).toBe("thread-b");
    expect(dismissThreadNotification).not.toHaveBeenCalled();
    expect(state.badge).toHaveBeenLastCalledWith(0);

    secondShow.resolve("shown");
    await secondShow.promise;
    expect(state.badge).toHaveBeenLastCalledWith(1);
    expect(displayedThread).toBe("thread-b");

    app.setHiddenThreadKeys(
      new Set([
        threadKey({
          environmentId: EnvironmentId.make("two"),
          threadId: ThreadId.make("thread-b"),
        }),
      ]),
    );
    expect(displayedThread).toBeNull();
    expect(state.badge).toHaveBeenLastCalledWith(0);
  },
);

it("uses the Windows browser Service Worker with Open thread action, activation messages, focus/prune cleanup, and TypeError action retry", async () => {
  const { registration } = createFakeSwRegistration("activated");
  const mockBanner = { close: vi.fn() };
  registration.getNotifications.mockImplementation(async () => [mockBanner]);
  const sw = createFakeServiceWorkerContainer({
    register: vi.fn(async () => registration),
  });

  await using app = setup({
    platform: "Win32",
    isSecureContext: true,
    serviceWorker: sw.container,
  });
  state.shells.set(
    "one",
    shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
  );
  state.shells.set("two", shell({ id: "thread-c", title: "Gamma" }));
  app.start();

  await vi.advanceTimersByTimeAsync(0);
  expect(sw.register).toHaveBeenCalledWith(WINDOWS_THREAD_NOTIFICATION_SW_PATH, { scope: "/" });

  state.shells.set(
    "one",
    shell(
      {
        id: "thread-a",
        title: "Alpha",
        latestTurn: { turnId: "t1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
      },
      { id: "thread-b", title: "Beta" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(registration.showNotification).toHaveBeenCalledTimes(1);
  expect(TestNotification.sent).toEqual([]);
  expect(registration.showNotification).toHaveBeenLastCalledWith("Thread completed", {
    body: "Alpha",
    tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    silent: true,
    renotify: true,
    requireInteraction: true,
    actions: [{ action: "open-thread", title: "Open thread" }],
    data: {
      environmentId: "one",
      threadId: "thread-a",
      url: "/one/thread-a",
    },
  });
  expect(state.badge).toHaveBeenLastCalledWith(1);

  // Second alert replaces atomically via shared tag without closing the previous notification first.
  state.shells.set(
    "one",
    shell(
      {
        id: "thread-a",
        title: "Alpha",
        latestTurn: { turnId: "t1", state: "completed", completedAt: "2026-09-13T07:01:00.000Z" },
      },
      { id: "thread-b", title: "Beta", hasPendingApprovals: true, pendingRequestId: "r1" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(2);
  expect(mockBanner.close).not.toHaveBeenCalled();

  // Invalid SW messages are ignored; valid activation navigates and clears the badge and SW banner.
  sw.container.dispatchEvent(new MessageEvent("message", { data: { type: "other" } }));
  expect(state.navigate).not.toHaveBeenCalled();

  sw.container.dispatchEvent(
    new MessageEvent("message", {
      data: {
        type: WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE,
        environmentId: "one",
        threadId: "thread-b",
      },
    }),
  );
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-b") },
  });
  expect(state.badge).toHaveBeenLastCalledWith(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(mockBanner.close).toHaveBeenCalledTimes(1);

  // Focus and visible+focused visibilitychange close the SW banner without navigating.
  state.navigate.mockClear();
  mockBanner.close.mockClear();
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(mockBanner.close).toHaveBeenCalledTimes(1);

  mockBanner.close.mockClear();
  visibility = "visible";
  focused = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(mockBanner.close).toHaveBeenCalledTimes(1);
  expect(state.navigate).not.toHaveBeenCalled();

  // TypeError on actions retries without actions and remembers not to pass actions next time.
  focused = false;
  registration.showNotification.mockClear();
  registration.showNotification.mockRejectedValueOnce(new TypeError("actions unsupported"));
  state.shells.set(
    "two",
    shell({ id: "thread-c", title: "Gamma", hasPendingUserInput: true, pendingRequestId: "r2" }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenLastCalledWith(1);
  expect(registration.showNotification).toHaveBeenCalledTimes(2);
  expect(registration.showNotification).toHaveBeenLastCalledWith("Input needed", {
    body: "Gamma",
    tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    silent: true,
    renotify: true,
    requireInteraction: true,
    data: {
      environmentId: "two",
      threadId: "thread-c",
      url: "/two/thread-c",
    },
  });

  registration.showNotification.mockClear();
  state.badge.mockClear();
  state.shells.set(
    "two",
    shell({ id: "thread-c", title: "Gamma", hasPendingUserInput: true, pendingRequestId: "r3" }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(state.badge).toHaveBeenCalledWith(1);
  expect(registration.showNotification).toHaveBeenCalledTimes(1);
  expect(registration.showNotification).toHaveBeenLastCalledWith("Input needed", {
    body: "Gamma",
    tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    silent: true,
    renotify: true,
    requireInteraction: true,
    data: {
      environmentId: "two",
      threadId: "thread-c",
      url: "/two/thread-c",
    },
  });

  // Removing the environment closes the SW banner.
  mockBanner.close.mockClear();
  app.setEnvironmentIds(["one"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(mockBanner.close).toHaveBeenCalledTimes(1);
});

it("falls back to single-tag Notification with identity-guarded close when Windows browser lacks SW or secure context", async () => {
  await using app = setup({
    platform: "Win32",
    isSecureContext: false,
    hasServiceWorker: false,
  });
  state.shells.set(
    "one",
    shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
  );
  app.start();

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta" },
    ),
  );
  expect(TestNotification.sent).toHaveLength(1);
  const first = TestNotification.sent[0]!;
  expect(first.options).toEqual({
    body: "Alpha",
    tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    silent: true,
    renotify: true,
    requireInteraction: true,
  });

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  expect(TestNotification.sent).toHaveLength(2);
  const second = TestNotification.sent[1]!;
  expect(first.close).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(2);

  // Stale close from the replaced notification must not clear the active second banner.
  first.dispatchEvent(new Event("close"));
  window.dispatchEvent(new Event("focus"));
  expect(second.close).toHaveBeenCalledTimes(1);
  expect(first.close).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // Closing the active notification via × dismisses it without navigating or double-closing on focus.
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r3" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  expect(TestNotification.sent).toHaveLength(3);
  const third = TestNotification.sent[2]!;
  third.dispatchEvent(new Event("close"));
  window.dispatchEvent(new Event("focus"));
  expect(state.navigate).not.toHaveBeenCalled();
  expect(third.close).not.toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);

  // A new notification's click navigates and clears the badge.
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r4" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  expect(TestNotification.sent).toHaveLength(4);
  const fourth = TestNotification.sent[3]!;
  fourth.dispatchEvent(new Event("click"));
  expect(fourth.close).toHaveBeenCalledTimes(1);
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("thread-a") },
  });
});

it("awaits first-time SW activation before presenting and closes any prior fallback Notification when transitioning to SW", async () => {
  // Part 1: Alert A arrives while SW is still installing -> awaits activation and uses SW with Open thread.
  {
    const { registration, worker } = createFakeSwRegistration("installing");
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });
    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    state.shells.set(
      "one",
      shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
    );
    app.start();

    state.shells.set(
      "one",
      shell(
        { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
        { id: "thread-b", title: "Beta" },
      ),
    );
    expect(TestNotification.sent).toEqual([]);
    expect(registration.showNotification).not.toHaveBeenCalled();

    registration.installing = null;
    registration.active = worker;
    worker.setState("activated");

    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(TestNotification.sent).toEqual([]);
    expect(registration.showNotification).toHaveBeenLastCalledWith(
      "Approval needed",
      expect.objectContaining({
        tag: WINDOWS_THREAD_NOTIFICATION_TAG,
        actions: [{ action: "open-thread", title: "Open thread" }],
      }),
    );

    state.shells.set(
      "one",
      shell(
        { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
        { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(2);
    expect(TestNotification.sent).toEqual([]);
  }

  // Part 2: Alert A fell back to new Notification on SW registration failure; Alert B recovers SW and closes Alert A first.
  {
    const { registration } = createFakeSwRegistration("activated");
    const register = vi
      .fn()
      .mockRejectedValueOnce(new Error("initial register failed"))
      .mockRejectedValueOnce(new Error("alert A register failed"))
      .mockResolvedValueOnce(registration);
    const sw = createFakeServiceWorkerContainer({ register });
    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    state.shells.set(
      "one",
      shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
    );
    app.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(register).toHaveBeenCalledTimes(1);

    state.shells.set(
      "one",
      shell(
        { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
        { id: "thread-b", title: "Beta" },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(TestNotification.sent).toHaveLength(1);
    const fallbackNotification = TestNotification.sent[0]!;

    state.shells.set(
      "one",
      shell(
        { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
        { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(fallbackNotification.close).toHaveBeenCalledTimes(1);
    expect(TestNotification.sent).toHaveLength(1);
  }
});

it.each(["hidden", "removed"] as const)(
  "clears a late notification after focus and a %s replacement",
  async (replacement) => {
    const { registration } = createFakeSwRegistration("activated");
    const pendingShow = createDeferred<void>();
    const banner = { close: vi.fn() };
    registration.showNotification.mockReturnValueOnce(pendingShow.promise);
    registration.getNotifications.mockResolvedValueOnce([]).mockResolvedValueOnce([banner]);
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });
    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    app.start();
    await vi.advanceTimersByTimeAsync(0);

    state.shells.set("one", shell({ hasPendingApprovals: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);

    focused = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(banner.close).not.toHaveBeenCalled();

    focused = false;
    state.shells.set("two", shell({ hasPendingUserInput: true }));
    if (replacement === "hidden") {
      app.setHiddenThreadKeys(
        new Set([
          threadKey({
            environmentId: EnvironmentId.make("two"),
            threadId: ThreadId.make("thread"),
          }),
        ]),
      );
    } else {
      app.setEnvironmentIds(["one"]);
    }
    await vi.advanceTimersByTimeAsync(0);

    pendingShow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(banner.close).toHaveBeenCalledTimes(1);
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it.each(["earlier first", "later first"] as const)(
  "clears a late banner when cleanup results are ready %s",
  async (resolutionOrder) => {
    const { registration } = createFakeSwRegistration("activated");
    const pendingShow = createDeferred<void>();
    const firstCleanup =
      createDeferred<ReadonlyArray<{ readonly close: ReturnType<typeof vi.fn> }>>();
    const secondCleanup =
      createDeferred<ReadonlyArray<{ readonly close: ReturnType<typeof vi.fn> }>>();
    const banner = { close: vi.fn() };
    registration.showNotification.mockReturnValueOnce(pendingShow.promise);
    registration.getNotifications
      .mockReturnValueOnce(firstCleanup.promise)
      .mockReturnValueOnce(secondCleanup.promise);
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });
    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    app.start();
    await vi.advanceTimersByTimeAsync(0);

    state.shells.set("one", shell({ hasPendingApprovals: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);

    focused = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);

    pendingShow.resolve();
    await vi.advanceTimersByTimeAsync(0);

    if (resolutionOrder === "earlier first") {
      firstCleanup.resolve([]);
      await vi.advanceTimersByTimeAsync(0);
      secondCleanup.resolve([banner]);
    } else {
      secondCleanup.resolve([banner]);
      await vi.advanceTimersByTimeAsync(0);
      firstCleanup.resolve([]);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(banner.close).toHaveBeenCalledTimes(1);
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it.each(
  (["before lookup", "during lookup"] as const).flatMap((cleanupAt) =>
    (["shown", "hidden", "removed"] as const).map((replacement) => ({
      cleanupAt,
      replacement,
    })),
  ),
)(
  "finishes deferred SW cleanup $cleanupAt when the replacement is $replacement",
  async ({ cleanupAt, replacement }) => {
    const { registration } = createFakeSwRegistration("activated");
    const delayedNotifications =
      createDeferred<ReadonlyArray<{ readonly close: ReturnType<typeof vi.fn> }>>();
    let displayedBanner: string | null = null;
    registration.showNotification.mockImplementation(
      async (_title: string, options: NotificationOptions) => {
        displayedBanner = options.body ?? null;
      },
    );
    const mockBanner = {
      close: vi.fn(() => {
        displayedBanner = null;
      }),
    };
    registration.getNotifications.mockReturnValue(delayedNotifications.promise);
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });

    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    state.shells.set("one", shell({ id: "thread-a", title: "Alpha" }));
    state.shells.set("two", shell({ id: "thread-b", title: "Beta" }));
    app.start();
    await vi.advanceTimersByTimeAsync(0);

    state.shells.set(
      "one",
      shell({ id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(state.badge).toHaveBeenLastCalledWith(1);
    expect(displayedBanner).toBe("Alpha");

    app.setEnvironmentIds(["two"]);
    if (cleanupAt === "during lookup") {
      await vi.advanceTimersByTimeAsync(0);
      expect(registration.getNotifications).toHaveBeenCalledTimes(1);
    } else {
      expect(registration.getNotifications).not.toHaveBeenCalled();
    }

    state.shells.set(
      "two",
      shell({ id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" }),
    );
    if (replacement === "hidden") {
      app.setHiddenThreadKeys(
        new Set([
          threadKey({
            environmentId: EnvironmentId.make("two"),
            threadId: ThreadId.make("thread-b"),
          }),
        ]),
      );
    } else if (replacement === "removed") {
      app.setEnvironmentIds([]);
    }
    await vi.advanceTimersByTimeAsync(0);

    delayedNotifications.resolve([mockBanner]);
    await vi.advanceTimersByTimeAsync(0);
    expect(displayedBanner).toBe(replacement === "shown" ? "Beta" : null);
    expect(registration.showNotification).toHaveBeenCalledTimes(replacement === "shown" ? 2 : 1);
    expect(state.badge).toHaveBeenLastCalledWith(replacement === "shown" ? 1 : 0);
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it("re-registers a Windows browser SW and preserves Open thread when the cached registration loses its active worker", async () => {
  const first = createFakeSwRegistration("activated");
  const second = createFakeSwRegistration("activated");
  const third = createFakeSwRegistration("activated");
  const register = vi
    .fn()
    .mockResolvedValueOnce(first.registration)
    .mockResolvedValueOnce(second.registration)
    .mockResolvedValueOnce(third.registration);
  const sw = createFakeServiceWorkerContainer({ register });

  await using app = setup({
    platform: "Win32",
    isSecureContext: true,
    serviceWorker: sw.container,
  });
  state.shells.set(
    "one",
    shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
  );
  app.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(register).toHaveBeenCalledTimes(1);

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(first.registration.showNotification).toHaveBeenCalledTimes(1);
  expect(first.registration.showNotification).toHaveBeenLastCalledWith(
    "Approval needed",
    expect.objectContaining({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
      actions: [{ action: "open-thread", title: "Open thread" }],
    }),
  );

  // Cached registration loses its active worker before the next alert.
  first.registration.active = null;
  first.registration.showNotification.mockRejectedValue(new TypeError("No active service worker"));

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(second.registration.showNotification).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledTimes(2);
  expect(TestNotification.sent).toEqual([]);
  expect(second.registration.showNotification).toHaveBeenLastCalledWith(
    "Input needed",
    expect.objectContaining({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
      actions: [{ action: "open-thread", title: "Open thread" }],
    }),
  );

  // Mid-flight worker loss clears the dead cached registration before falling back, so the next alert re-registers.
  second.registration.showNotification.mockImplementation(async () => {
    second.registration.active = null;
    throw new TypeError("No active service worker");
  });
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r3" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(TestNotification.sent).toHaveLength(1);
  const fallback = TestNotification.sent[0]!;
  expect(second.registration.getNotifications).not.toHaveBeenCalled();

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r3" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r4" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(third.registration.showNotification).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledTimes(3);
  expect(fallback.close).toHaveBeenCalledTimes(1);
  expect(third.registration.showNotification).toHaveBeenLastCalledWith(
    "Input needed",
    expect.objectContaining({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
      actions: [{ action: "open-thread", title: "Open thread" }],
    }),
  );
});

it("keeps Open thread enabled on recovery after a transient SW TypeError where retrying without actions also fails", async () => {
  const { registration } = createFakeSwRegistration("activated");
  const sw = createFakeServiceWorkerContainer({
    register: vi.fn(async () => registration),
  });

  await using app = setup({
    platform: "Win32",
    isSecureContext: true,
    serviceWorker: sw.container,
  });
  state.shells.set(
    "one",
    shell({ id: "thread-a", title: "Alpha" }, { id: "thread-b", title: "Beta" }),
  );
  app.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(sw.register).toHaveBeenCalledTimes(1);

  // Both show(true) and show(false) fail with TypeError -> falls back without disabling actions.
  registration.showNotification
    .mockRejectedValueOnce(new TypeError("transient permission race"))
    .mockRejectedValueOnce(new TypeError("transient permission race"));

  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(TestNotification.sent).toHaveLength(1);
  const fallback = TestNotification.sent[0]!;
  expect(registration.showNotification).toHaveBeenCalledTimes(2);

  // Subsequent alert recovers on SW with Open thread still enabled and closes the fallback banner.
  registration.showNotification.mockClear();
  state.shells.set(
    "one",
    shell(
      { id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" },
      { id: "thread-b", title: "Beta", hasPendingUserInput: true, pendingRequestId: "r2" },
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(registration.showNotification).toHaveBeenCalledTimes(1);
  expect(fallback.close).toHaveBeenCalledTimes(1);
  expect(registration.showNotification).toHaveBeenLastCalledWith(
    "Input needed",
    expect.objectContaining({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
      actions: [{ action: "open-thread", title: "Open thread" }],
    }),
  );
});

it("clears lingering Windows browser SW notifications on focused startup without disturbing unfocused startup or a newer alert", async () => {
  // Part 1: Starting already visible and focused clears an existing persistent SW notification once registration resolves.
  {
    const { registration } = createFakeSwRegistration("activated");
    const lingeringBanner = { close: vi.fn() };
    registration.getNotifications.mockImplementation(async () => [lingeringBanner]);
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });

    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    focused = true;
    visibility = "visible";
    app.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(registration.getNotifications).toHaveBeenCalledWith({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    });
    expect(lingeringBanner.close).toHaveBeenCalledTimes(1);
    expect(state.navigate).not.toHaveBeenCalled();
  }

  // Part 2: Starting unfocused keeps an existing persistent SW notification until focus arrives.
  {
    const { registration } = createFakeSwRegistration("activated");
    const lingeringBanner = { close: vi.fn() };
    registration.getNotifications.mockImplementation(async () => [lingeringBanner]);
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(async () => registration),
    });

    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    focused = false;
    visibility = "visible";
    app.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(sw.register).toHaveBeenCalledTimes(1);
    expect(registration.getNotifications).not.toHaveBeenCalled();
    expect(lingeringBanner.close).not.toHaveBeenCalled();

    focused = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.getNotifications).toHaveBeenCalledWith({
      tag: WINDOWS_THREAD_NOTIFICATION_TAG,
    });
    expect(lingeringBanner.close).toHaveBeenCalledTimes(1);
    expect(state.navigate).not.toHaveBeenCalled();
  }

  // Part 3: Starting focused while SW registration is pending, then blurring and receiving Alert A before registration resolves, must not close Alert A.
  {
    const { registration } = createFakeSwRegistration("activated");
    let displayedBanner: string | null = "lingering";
    const lingeringBanner = {
      close: vi.fn(() => {
        displayedBanner = null;
      }),
    };
    registration.showNotification.mockImplementation(async () => {
      displayedBanner = "Alpha";
    });
    registration.getNotifications.mockImplementation(async () => [lingeringBanner]);
    const registerDeferred = createDeferred<FakeSwRegistration>();
    const sw = createFakeServiceWorkerContainer({
      register: vi.fn(() => registerDeferred.promise),
    });

    await using app = setup({
      platform: "Win32",
      isSecureContext: true,
      serviceWorker: sw.container,
    });
    state.shells.set("one", shell({ id: "thread-a", title: "Alpha" }));
    focused = true;
    visibility = "visible";
    app.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(sw.register).toHaveBeenCalledTimes(1);

    focused = false;
    state.shells.set(
      "one",
      shell({ id: "thread-a", title: "Alpha", hasPendingApprovals: true, pendingRequestId: "r1" }),
    );
    expect(registration.showNotification).not.toHaveBeenCalled();

    registerDeferred.resolve(registration);
    await vi.advanceTimersByTimeAsync(0);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(state.badge).toHaveBeenLastCalledWith(1);
    expect(registration.showNotification).toHaveBeenLastCalledWith(
      "Approval needed",
      expect.objectContaining({
        body: "Alpha",
        tag: WINDOWS_THREAD_NOTIFICATION_TAG,
        actions: [{ action: "open-thread", title: "Open thread" }],
      }),
    );
    expect(displayedBanner).toBe("Alpha");
  }
});
