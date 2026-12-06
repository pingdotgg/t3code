import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const quickActionsState = vi.hoisted(() => ({
  initial: null as { id: string; title: string; params?: { href?: string } } | null,
  consumeLaunchIntent: vi.fn<() => Promise<boolean>>(async () => true),
  readyQueue: [] as Array<() => void>,
  navigationReady: false,
}));

vi.mock("expo-quick-actions", () => ({
  get initial() {
    return quickActionsState.initial;
  },
  addListener: vi.fn(() => ({ remove: vi.fn() })),
  setItems: vi.fn(() => Promise.resolve()),
}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    if (quickActionsState.navigationReady) {
      callback();
      return;
    }
    quickActionsState.readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: () => quickActionsState.consumeLaunchIntent(),
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: {} },
}));
vi.mock("../../persistence/imperative", () => ({
  loadRecentThreadShortcuts: vi.fn(() => Promise.resolve([])),
  saveRecentThreadShortcuts: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: vi.fn(),
    set: vi.fn(),
    subscribe: vi.fn(() => vi.fn()),
  },
}));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {} }));
vi.mock("./appShortcuts", async () => {
  const actual = await vi.importActual<typeof import("./appShortcuts")>("./appShortcuts");
  return actual;
});

import type { RecentThreadShortcut } from "../../persistence/imperative";
import { createRecentThreadShortcuts, installAppShortcuts } from "./appShortcutsRuntime";

const thread = (threadId: string, title = threadId): RecentThreadShortcut => ({
  environmentId: "env",
  threadId,
  title,
});

function setup(load: () => Promise<ReadonlyArray<RecentThreadShortcut>>) {
  const save = vi.fn<(list: ReadonlyArray<RecentThreadShortcut>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const publish = vi.fn<(list: ReadonlyArray<RecentThreadShortcut>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  return { save, publish, recents: createRecentThreadShortcuts({ load, save, publish }) };
}

describe("createRecentThreadShortcuts", () => {
  it("waits for the persisted list before recording the open thread", async () => {
    const { save, publish, recents } = setup(() => Promise.resolve([thread("old")]));
    recents.recordActiveThread(thread("new"));
    expect(publish).not.toHaveBeenCalled();
    await recents.loaded;
    await recents.saved();
    expect(publish).toHaveBeenLastCalledWith([thread("new"), thread("old")]);
    expect(save).toHaveBeenLastCalledWith([thread("new"), thread("old")]);
  });
});

describe("installAppShortcuts", () => {
  const flushReady = async () => {
    for (const callback of quickActionsState.readyQueue.splice(0)) callback();
    await Promise.resolve();
    await Promise.resolve();
  };

  beforeEach(() => {
    quickActionsState.initial = null;
    quickActionsState.consumeLaunchIntent.mockReset();
    quickActionsState.consumeLaunchIntent.mockResolvedValue(true);
    quickActionsState.readyQueue.length = 0;
    quickActionsState.navigationReady = false;
  });

  it("defers shortcut consumption until navigation is ready, navigates once, and skips after reload", async () => {
    quickActionsState.initial = {
      id: "thread:/threads/env/settled",
      title: "Settled thread",
      params: { href: "/threads/env/settled" },
    };
    let intentPending = true;
    quickActionsState.consumeLaunchIntent.mockImplementation(async () => {
      if (!intentPending) return false;
      intentPending = false;
      return true;
    });

    const navigate = vi.fn();
    const disposeFirst = installAppShortcuts(navigate);
    expect(quickActionsState.consumeLaunchIntent).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    await flushReady();
    expect(quickActionsState.consumeLaunchIntent).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/settled");
    disposeFirst();

    const disposeReload = installAppShortcuts(navigate);
    await flushReady();
    expect(quickActionsState.consumeLaunchIntent).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledTimes(1);
    disposeReload();
  });

  it("still navigates to a cold-start shortcut when native intent cleanup rejects", async () => {
    quickActionsState.initial = {
      id: "thread:/threads/env/fresh",
      title: "Fresh thread",
      params: { href: "/threads/env/fresh" },
    };
    quickActionsState.navigationReady = true;
    quickActionsState.consumeLaunchIntent.mockRejectedValue(new Error("native bridge failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const navigate = vi.fn();

    try {
      const dispose = installAppShortcuts(navigate);
      await Promise.resolve();
      await Promise.resolve();
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenLastCalledWith("/threads/env/fresh");
      expect(warn).toHaveBeenCalledTimes(1);
      dispose();
    } finally {
      warn.mockRestore();
    }
  });

  it("skips navigation if disposed before readiness or before intent consumption settles", async () => {
    quickActionsState.initial = {
      id: "thread:/threads/env/disposed",
      title: "Disposed thread",
      params: { href: "/threads/env/disposed" },
    };
    const navigate = vi.fn();

    const disposeBeforeReady = installAppShortcuts(navigate);
    disposeBeforeReady();
    await flushReady();
    expect(quickActionsState.consumeLaunchIntent).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    let resolveConsume!: (value: boolean) => void;
    quickActionsState.navigationReady = true;
    quickActionsState.consumeLaunchIntent.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConsume = resolve;
        }),
    );
    const disposeInFlight = installAppShortcuts(navigate);
    disposeInFlight();
    resolveConsume(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });
});
