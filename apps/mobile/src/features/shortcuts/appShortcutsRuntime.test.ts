import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const quickActionsState = vi.hoisted(() => ({
  initial: null as { id: string; title: string; params?: { href?: string } } | null,
  consumeLaunchIntent: vi.fn<() => boolean>(() => true),
}));

vi.mock("expo-quick-actions", () => ({
  get initial() {
    return quickActionsState.initial;
  },
  addListener: vi.fn(() => ({ remove: vi.fn() })),
  setItems: vi.fn(() => Promise.resolve()),
}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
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
  beforeEach(() => {
    quickActionsState.initial = null;
    quickActionsState.consumeLaunchIntent.mockReset();
    quickActionsState.consumeLaunchIntent.mockReturnValue(true);
  });

  it("navigates to a cold-start thread shortcut once and skips it after reload consumes the intent", () => {
    quickActionsState.initial = {
      id: "thread:/threads/env/settled",
      title: "Settled thread",
      params: { href: "/threads/env/settled" },
    };
    let intentPending = true;
    quickActionsState.consumeLaunchIntent.mockImplementation(() => {
      if (!intentPending) return false;
      intentPending = false;
      return true;
    });

    const navigate = vi.fn();
    const disposeFirst = installAppShortcuts(navigate);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/settled");
    disposeFirst();

    const disposeReload = installAppShortcuts(navigate);
    expect(navigate).toHaveBeenCalledTimes(1);
    disposeReload();
  });
});
