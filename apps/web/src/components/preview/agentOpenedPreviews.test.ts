import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import {
  __testing as previewStateTesting,
  applyPreviewServerEvent,
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  cancelPreviewSessionClose,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import { hostRightPanel, useRightPanelStore } from "../../rightPanelStore";
import {
  applyDeviceSnapshot,
  dockFloatingPreviewInPanel,
  floatPanelSurfaceOnClose,
  followPreviewSessions,
  panelBrowserTabId,
  resetDeviceSessionBaselinesForTests,
  revealServerTabs,
  shouldWatchEnvironmentDevices,
  startAgentOpenedPreviews,
  startEnvironmentDeviceWatches,
} from "./agentOpenedPreviews";
import { showPreviewPopup } from "./showPreviewPopup";

vi.mock("../../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => true,
}));

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const threadKey = scopedThreadKey(ref);

const device = {
  hostId: "local",
  id: "pixel",
  platform: "android",
  name: "Pixel 8",
  version: "15",
  booted: true,
  physical: false,
} as const;

const session = {
  threadId: ref.threadId,
  hostId: "local",
  deviceId: "pixel",
  platform: "android",
  openedAt: "2026-01-01T00:00:00.000Z",
} as const;

const deviceState = (input: {
  readonly sessions?: ReadonlyArray<
    Omit<typeof session, "openedAt"> & { readonly openedAt: string }
  >;
  readonly devices?: ReadonlyArray<typeof device>;
}) =>
  ({
    hosts: [],
    hostStatus: "ready",
    hostStatuses: {},
    devices: input.devices ?? [device],
    sessions: input.sessions ?? [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 0,
  }) as unknown as DeviceServiceState;

const floating = { sheetLayout: false, autoShowFloatingPreview: true };

function setup() {
  resetPreviewStateForTests();
  resetDeviceSessionBaselinesForTests();
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
}

const miniPlayerSource = () => usePreviewMiniPlayerStore.getState().byThreadKey[threadKey]?.source;

describe("applyDeviceSnapshot", () => {
  it("treats the first snapshot as a baseline and floats sessions that start later", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [] }), floating);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });
  });

  it("closes a floating device when its session ends, even before a baseline", () => {
    setup();
    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device" });

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [] }), floating);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("opens a device for a thread that had no sessions when the baseline was taken", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, { ...session, threadId: otherRef.threadId }] }),
      floating,
    );
    expect(miniPlayerSource()).toBeUndefined();
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)]?.source,
    ).toMatchObject({ kind: "device", deviceId: "pixel" });
  });
});

describe("floatPanelSurfaceOnClose", () => {
  const browser = browserMiniPlayerSource("tab_panel");
  const previewState = {
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    sessions: {
      tab_panel: {
        threadId: "thread-1",
        tabId: "tab_panel",
        navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  } satisfies ThreadPreviewState;

  it.each([
    { name: "floats a browser", source: browser, autoShow: true, before: null, after: browser },
    {
      name: "floats no browser with Auto-show off",
      source: browser,
      autoShow: false,
      before: null,
      after: undefined,
    },
  ])("$name", ({ source, autoShow, before, after }) => {
    setup();
    if (before) usePreviewMiniPlayerStore.getState().open(ref, before);
    floatPanelSurfaceOnClose(ref, source, {
      autoShowFloatingPreview: autoShow,
      previewState,
      deviceState: deviceState({ sessions: [session] }),
    });
    expect(miniPlayerSource()).toEqual(after);
  });
});

describe("dockFloatingPreviewInPanel", () => {
  it("ends the float when the reopened panel shows that browser, and keeps other floats", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_panel");
    useRightPanelStore.getState().close(ref);
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_panel"));
    dockFloatingPreviewInPanel(ref);
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_panel"));

    useRightPanelStore.getState().toggleVisibility(ref);
    dockFloatingPreviewInPanel(ref);
    expect(miniPlayerSource()).toBeUndefined();

    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_other"));
    dockFloatingPreviewInPanel(ref);
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_other"));
  });
});

describe("revealServerTabs", () => {
  const tab = (tabId: string, force?: boolean): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal: true,
    ...(force === undefined ? {} : { revealRequest: { id: "r1", force } }),
  });
  const floatingTabId = () => {
    const source = miniPlayerSource();
    return source?.kind === "browser" ? source.tabId : null;
  };

  it("floats revealed tabs, and only forced ones when floating previews are off", () => {
    setup();
    revealServerTabs(ref, [tab("tab_plain")], { autoShowFloatingPreview: false });
    expect(floatingTabId()).toBeNull();
    revealServerTabs(ref, [tab("tab_forced", true)], { autoShowFloatingPreview: false });
    expect(floatingTabId()).toBe("tab_forced");
  });

  it("floats a revealed tab that is only in the closed panel", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    useRightPanelStore.getState().close(ref);
    revealServerTabs(ref, [tab("tab_a", false)], { autoShowFloatingPreview: true });
    expect(floatingTabId()).toBe("tab_a");
  });

  it("ends the float of a tab a forced reveal docks in the panel", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    useRightPanelStore.getState().openBrowser(ref, "tab_b");
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    revealServerTabs(ref, [tab("tab_a", true)], { autoShowFloatingPreview: true });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      "browser:tab_a",
    );
    expect(floatingTabId()).toBeNull();
  });

  it("shows a side chat's revealed tab in the parent panel that hosts the side chat", () => {
    setup();
    const sideChatRef = scopeThreadRef(ref.environmentId, ThreadId.make("side-chat-1"));
    const stopHosting = hostRightPanel(sideChatRef, ref);
    try {
      useRightPanelStore.getState().openThread(ref, sideChatRef.threadId);
      revealServerTabs(sideChatRef, [{ ...tab("tab_side", true), threadId: "side-chat-1" }], {
        autoShowFloatingPreview: true,
      });
      const hostPanel = useRightPanelStore.getState().byThreadKey[threadKey];
      const inHostPanel =
        hostPanel?.isOpen === true &&
        hostPanel.surfaces.some(
          (surface) => surface.kind === "preview" && surface.resourceId === "tab_side",
        );
      expect(inHostPanel || floatingTabId() === "tab_side").toBe(true);
    } finally {
      stopHosting();
    }
  });
});

describe("followPreviewSessions", () => {
  const snapshot = (tabId: string, reveal = true): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId,
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal,
  });
  const previewState = (sessions: ReadonlyArray<PreviewSessionSnapshot>, listLoaded = true) => ({
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    listLoaded,
    sessions: Object.fromEntries(sessions.map((entry) => [entry.tabId, entry])),
  });
  const browserTabs = () =>
    useRightPanelStore
      .getState()
      .byThreadKey[threadKey]?.surfaces.filter((surface) => surface.kind === "preview")
      .map((surface) => surface.id) ?? [];

  it("adds visible sessions as tabs and drops tabs whose session ended", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_gone");
    followPreviewSessions(ref, previewState([snapshot("tab_a"), snapshot("tab_hidden", false)]));
    expect(browserTabs()).toEqual(["browser:tab_a"]);
  });

  it("waits for the first server list before treating missing sessions as closed", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    followPreviewSessions(ref, previewState([], false));
    expect(browserTabs()).toEqual(["browser:tab_a"]);
    expect(miniPlayerSource()).toMatchObject({ kind: "browser", tabId: "tab_a" });

    followPreviewSessions(ref, previewState([]));
    expect(browserTabs()).toEqual([]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("ends the float of a tab the open panel falls back to when its tab closes", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_b");
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_b"));
    followPreviewSessions(ref, previewState([snapshot("tab_b")]));
    expect(browserTabs()).toEqual(["browser:tab_b"]);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("ends a side chat's float over its host chat when the side chat's tab closes", () => {
    setup();
    const sideChatRef = scopeThreadRef(ref.environmentId, ThreadId.make("side-chat-1"));
    const stopHosting = hostRightPanel(sideChatRef, ref);
    try {
      usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_own"));
      followPreviewSessions(sideChatRef, previewState([]));
      expect(miniPlayerSource()).toMatchObject({ tabId: "tab_own" });

      usePreviewMiniPlayerStore
        .getState()
        .open(ref, browserMiniPlayerSource("tab_side", sideChatRef.threadId));
      followPreviewSessions(sideChatRef, previewState([snapshot("tab_side")]));
      expect(miniPlayerSource()).toMatchObject({ tabId: "tab_side" });
      followPreviewSessions(sideChatRef, previewState([]));
      expect(miniPlayerSource()).toBeUndefined();
    } finally {
      stopHosting();
    }
  });

  it("opens the person's tab from the shortcut while an agent's hidden tab is active", () => {
    const tabs = [snapshot("tab_a"), snapshot("tab_b"), snapshot("tab_agent", false)];
    const pick = (
      activeTabId: string,
      panelTabId: string | null,
      sessions = tabs,
      closing: string[] = [],
    ) =>
      panelBrowserTabId(
        { ...previewState(sessions), activeTabId, closingTabIds: new Set(closing) },
        panelTabId,
      );
    expect(pick("tab_agent", "tab_a")).toBe("tab_a");
    expect(pick("tab_agent", null)).toBe("tab_b");
    expect(pick("tab_agent", null, tabs, ["tab_b"])).toBe("tab_a");
    expect(pick("tab_agent", null, [snapshot("tab_agent", false)])).toBeNull();
    expect(pick("tab_a", "tab_b")).toBe("tab_a");
  });
});

describe("startAgentOpenedPreviews", () => {
  const serverEpoch = "server-a";
  const serverTab = (overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId: "tab_a",
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "server",
    reveal: true,
    ...overrides,
  });
  const following = () => {
    setup();
    return { [Symbol.dispose]: startAgentOpenedPreviews() };
  };
  const navigated = (revision: number, snapshot: PreviewSessionSnapshot) =>
    applyPreviewServerEvent(ref, {
      type: "navigated",
      threadId: "thread-1",
      tabId: snapshot.tabId,
      createdAt: snapshot.updatedAt,
      snapshot,
      serverEpoch,
      revision,
    });
  const floatingTabId = () => {
    const source = miniPlayerSource();
    return source?.kind === "browser" ? source.tabId : null;
  };
  const browserTabs = (threadKeyToRead = threadKey) =>
    useRightPanelStore
      .getState()
      .byThreadKey[threadKeyToRead]?.surfaces.filter((surface) => surface.kind === "preview")
      .map((surface) => surface.id);

  it("treats the first list as a baseline and floats tabs opened later", () => {
    using _following = following();
    reconcilePreviewServerSessions(ref, {
      sessions: [serverTab({ tabId: "tab_restored" })],
      serverEpoch,
      revision: 1,
    });
    expect(floatingTabId()).toBeNull();
    expect(browserTabs()).toEqual(["browser:tab_restored"]);

    const opened = serverTab({ tabId: "tab_agent" });
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      snapshot: opened,
      serverEpoch,
      revision: 2,
    });
    expect(floatingTabId()).toBe("tab_agent");
  });

  const opened = (revision: number, snapshot: PreviewSessionSnapshot) =>
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: snapshot.threadId,
      tabId: snapshot.tabId,
      createdAt: snapshot.updatedAt,
      snapshot,
      serverEpoch,
      revision,
    });

  it.each([
    ["panel", "opened"],
    ["panel", "onPopup"],
    ["floating", "opened"],
    ["floating", "onPopup"],
  ] as const)(
    "selects a person's %s popup for the shortcut when %s arrives first",
    (from, first) => {
      using _following = following();
      const tab = serverTab();
      reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });
      const popup = serverTab({ tabId: "tab_b", openerTabId: tab.tabId, reveal: undefined });
      if (first === "opened") opened(2, popup);
      showPreviewPopup(ref, popup.tabId, from);
      if (first === "onPopup") opened(2, popup);
      const state = readThreadPreviewState(ref);
      expect(state.activeTabId).toBe(popup.tabId);
      expect(panelBrowserTabId(state, null)).toBe(popup.tabId);
      if (from === "floating") expect(floatingTabId()).toBe(popup.tabId);
      else
        expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
          "browser:tab_b",
        );
    },
  );

  it("keeps the opener selected and only lists unclaimed background links in the panel", () => {
    using _following = following();
    const tab = serverTab();
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });
    useRightPanelStore.getState().openBrowser(ref, tab.tabId);
    for (const [revision, reveal] of [
      [2, false],
      [3, undefined],
    ] as const) {
      const snapshot = serverTab({ tabId: `tab_${revision}`, openerTabId: tab.tabId, reveal });
      opened(revision, snapshot);
      expect(readThreadPreviewState(ref).activeTabId).toBe(tab.tabId);
      expect(floatingTabId()).toBeNull();
    }
    expect(browserTabs()).toEqual(["browser:tab_a", "browser:tab_3"]);
  });

  it("reveals an existing tab only for a new reveal request", () => {
    using _following = following();
    const tab = serverTab({ revealRequest: { id: "r1", force: false } });
    const other = serverTab({ tabId: "tab_b", updatedAt: "2026-01-01T00:00:01.000Z" });
    reconcilePreviewServerSessions(ref, { sessions: [tab, other], serverEpoch, revision: 1 });

    navigated(2, { ...tab, updatedAt: "2026-01-01T00:00:01.000Z" });
    expect(floatingTabId()).toBeNull();

    useRightPanelStore.getState().openBrowser(ref, other.tabId);
    expect(readThreadPreviewState(ref).activeTabId).toBe("tab_b");
    navigated(3, {
      ...tab,
      revealRequest: { id: "r2", force: true },
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      "browser:tab_a",
    );
    expect(readThreadPreviewState(ref).activeTabId).toBe("tab_a");
  });

  it("makes the tab the panel falls back to the active preview when the server closes its tab", () => {
    using _following = following();
    // Tab B was touched last, so the latest-tab fallback differs from the panel's first tab.
    const tabA = serverTab({ tabId: "tab_a", updatedAt: "2026-01-01T00:00:00.000Z" });
    const tabB = serverTab({ tabId: "tab_b", updatedAt: "2026-01-01T00:00:02.000Z" });
    const tabC = serverTab({ tabId: "tab_c", updatedAt: "2026-01-01T00:00:01.000Z" });
    reconcilePreviewServerSessions(ref, { sessions: [tabA, tabB, tabC], serverEpoch, revision: 1 });
    useRightPanelStore.getState().openBrowser(ref, tabC.tabId);
    setActivePreviewTab(ref, tabC.tabId);

    applyPreviewServerEvent(ref, {
      type: "closed",
      threadId: "thread-1",
      tabId: tabC.tabId,
      createdAt: "2026-01-01T00:00:03.000Z",
      serverEpoch,
      revision: 2,
    });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      "browser:tab_a",
    );
    expect(readThreadPreviewState(ref).activeTabId).toBe("tab_a");
  });

  it("never reveals tabs this client opened, desktop tabs, or a tab whose close failed", () => {
    using _following = following();
    const tab = serverTab({ tabId: "tab_closing" });
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });
    applyPreviewServerSnapshot(ref, serverTab({ tabId: "tab_own", reveal: undefined }));
    applyPreviewServerSnapshot(ref, { ...serverTab({ tabId: "tab_desktop" }), runtime: "desktop" });
    beginPreviewSessionClose(ref, tab.tabId);
    cancelPreviewSessionClose(ref, tab, tab.tabId);
    expect(floatingTabId()).toBeNull();
  });

  it("follows background threads and closes the floating browser when its session ends", () => {
    using _following = following();
    const other = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-2"));
    reconcilePreviewServerSessions(other, {
      sessions: [serverTab({ threadId: "thread-2", tabId: "tab_b" })],
      serverEpoch,
      revision: 1,
    });
    expect(browserTabs(scopedThreadKey(other))).toEqual(["browser:tab_b"]);

    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 1 });
    const opened = serverTab();
    applyPreviewServerEvent(ref, {
      type: "opened",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      snapshot: opened,
      serverEpoch,
      revision: 2,
    });
    expect(floatingTabId()).toBe("tab_a");
    applyPreviewServerEvent(ref, {
      type: "closed",
      threadId: "thread-1",
      tabId: opened.tabId,
      createdAt: opened.updatedAt,
      serverEpoch,
      revision: 3,
    });
    expect(floatingTabId()).toBeNull();
  });

  describe("a popup tab that closes itself", () => {
    // Tab A was touched last, so falling back to the latest or first tab lands on A, not the opener.
    const tabA = serverTab({ tabId: "tab_a", updatedAt: "2026-01-01T00:00:02.000Z" });
    const tabB = serverTab({ tabId: "tab_b", updatedAt: "2026-01-01T00:00:00.000Z" });
    const popupWithOpener = {
      ...serverTab({ tabId: "tab_popup", updatedAt: "2026-01-01T00:00:01.000Z" }),
      openerTabId: "tab_b",
    };
    const popup: PreviewSessionSnapshot = popupWithOpener;
    const popupClosed = () =>
      applyPreviewServerEvent(ref, {
        type: "closed",
        threadId: "thread-1",
        tabId: popup.tabId,
        createdAt: "2026-01-01T00:00:03.000Z",
        serverEpoch,
        revision: 2,
      });

    it("returns the right panel and the active preview to its opener tab", () => {
      using _following = following();
      reconcilePreviewServerSessions(ref, {
        sessions: [tabA, tabB, popup],
        serverEpoch,
        revision: 1,
      });
      useRightPanelStore.getState().openBrowser(ref, popup.tabId);
      expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
        "browser:tab_popup",
      );

      popupClosed();
      expect(browserTabs()).toEqual(["browser:tab_a", "browser:tab_b"]);
      expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
        "browser:tab_b",
      );
      expect(readThreadPreviewState(ref).activeTabId).toBe("tab_b");
    });

    it("keeps the floating preview open on its opener tab", () => {
      using _following = following();
      reconcilePreviewServerSessions(ref, {
        sessions: [tabA, tabB, popup],
        serverEpoch,
        revision: 1,
      });
      usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource(popup.tabId));

      popupClosed();
      expect(floatingTabId()).toBe("tab_b");
    });

    it("floats nothing when the open panel already shows its opener tab", () => {
      using _following = following();
      reconcilePreviewServerSessions(ref, {
        sessions: [tabA, tabB, popup],
        serverEpoch,
        revision: 1,
      });
      useRightPanelStore.getState().openBrowser(ref, tabB.tabId);
      usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource(popup.tabId));

      popupClosed();
      expect(floatingTabId()).toBeNull();
    });
  });
});

describe("startEnvironmentDeviceWatches", () => {
  const configWithDeviceSettings = (input: {
    readonly enableDeviceSupport: boolean;
    readonly enableAgentDeviceAccess: boolean;
  }) =>
    ({
      settings: input,
    }) as unknown as ServerConfig;

  it("watches an environment only when agent device access is enabled or a device is floating", () => {
    expect(shouldWatchEnvironmentDevices(undefined, false)).toBe(false);
    expect(
      shouldWatchEnvironmentDevices(
        configWithDeviceSettings({ enableDeviceSupport: false, enableAgentDeviceAccess: true }),
        false,
      ),
    ).toBe(false);
    expect(
      shouldWatchEnvironmentDevices(
        configWithDeviceSettings({ enableDeviceSupport: true, enableAgentDeviceAccess: false }),
        false,
      ),
    ).toBe(false);
    expect(
      shouldWatchEnvironmentDevices(
        configWithDeviceSettings({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        false,
      ),
    ).toBe(true);
    expect(shouldWatchEnvironmentDevices(undefined, true)).toBe(true);
  });

  it("stays quiet when device access is off and starts/stops dynamically with settings and floating devices", () => {
    setup();
    const registry = AtomRegistry.make();
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
      ref.environmentId,
    ]).pipe(Atom.keepAlive);
    const serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: false,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    ).pipe(Atom.keepAlive);

    const active = new Set<EnvironmentId>();
    const watchEnvironment = vi.fn((environmentId: EnvironmentId) => {
      active.add(environmentId);
      return () => {
        active.delete(environmentId);
      };
    });

    const stop = startEnvironmentDeviceWatches({
      registry,
      connectedEnvironmentIdsAtom,
      serverConfigsAtom,
      watchEnvironment,
    });

    expect(watchEnvironment).not.toHaveBeenCalled();
    expect([...active]).toEqual([]);

    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    );
    expect(watchEnvironment).not.toHaveBeenCalled();

    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    expect(watchEnvironment).toHaveBeenCalledTimes(1);
    expect([...active]).toEqual([ref.environmentId]);

    usePreviewMiniPlayerStore.getState().close(ref);
    expect([...active]).toEqual([]);

    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
          }),
        ],
      ]),
    );
    expect(watchEnvironment).toHaveBeenCalledTimes(2);
    expect([...active]).toEqual([ref.environmentId]);

    registry.set(connectedEnvironmentIdsAtom, []);
    expect([...active]).toEqual([]);

    stop();
    registry.dispose();
  });

  it("clears the baseline when demand ends but preserves it across transient disconnects", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    const otherSession = { ...session, threadId: otherRef.threadId };
    const registry = AtomRegistry.make();
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
      ref.environmentId,
    ]).pipe(Atom.keepAlive);
    const serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    ).pipe(Atom.keepAlive);
    const stop = startEnvironmentDeviceWatches({
      registry,
      connectedEnvironmentIdsAtom,
      serverConfigsAtom,
      watchEnvironment: () => () => {},
    });

    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);

    usePreviewMiniPlayerStore.getState().close(ref);
    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)],
    ).toBeUndefined();

    usePreviewMiniPlayerStore.getState().close(ref);
    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
          }),
        ],
      ]),
    );
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);

    registry.set(connectedEnvironmentIdsAtom, []);
    registry.set(connectedEnvironmentIdsAtom, [ref.environmentId]);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)]?.source,
    ).toMatchObject({ kind: "device", deviceId: "pixel" });

    stop();
    registry.dispose();
  });

  it("clears the baseline when demand ends while disconnected, while keeping it if demand stays active", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    const otherSession = { ...session, threadId: otherRef.threadId };
    const floatingSource = {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    } as const;
    const registry = AtomRegistry.make();
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
      ref.environmentId,
    ]).pipe(Atom.keepAlive);
    const serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    ).pipe(Atom.keepAlive);
    const stop = startEnvironmentDeviceWatches({
      registry,
      connectedEnvironmentIdsAtom,
      serverConfigsAtom,
      watchEnvironment: () => () => {},
    });

    // Establish a baseline while connected via floating device demand.
    usePreviewMiniPlayerStore.getState().open(ref, floatingSource);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);

    // Disconnect while floating, then close the floating device while still disconnected.
    registry.set(connectedEnvironmentIdsAtom, []);
    usePreviewMiniPlayerStore.getState().close(ref);

    // Reconnect and float again: the first snapshot must form a fresh baseline, not diff stale sessions.
    registry.set(connectedEnvironmentIdsAtom, [ref.environmentId]);
    usePreviewMiniPlayerStore.getState().open(ref, floatingSource);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)],
    ).toBeUndefined();

    // Contrast: disconnect and reconnect while floating demand remains active keeps the baseline.
    const thirdRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-3"));
    const thirdSession = { ...session, threadId: thirdRef.threadId };
    registry.set(connectedEnvironmentIdsAtom, []);
    registry.set(connectedEnvironmentIdsAtom, [ref.environmentId]);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session, otherSession, thirdSession] }),
      floating,
    );
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(thirdRef)]?.source,
    ).toMatchObject({ kind: "device", deviceId: "pixel" });

    stop();
    registry.dispose();
  });

  it("keeps one tracked watch and cleans up cleanly when watchEnvironment re-enters synchronously", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    const otherSession = { ...session, threadId: otherRef.threadId };
    const registry = AtomRegistry.make();
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
      ref.environmentId,
    ]).pipe(Atom.keepAlive);
    const serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
          }),
        ],
      ]),
    ).pipe(Atom.keepAlive);

    let activeWatches = 0;
    let nextSnapshot: DeviceServiceState = deviceState({ sessions: [session] });
    const watchEnvironment = vi.fn((environmentId: EnvironmentId) => {
      activeWatches += 1;
      let stopped = false;
      // Mirrors `appAtomRegistry.subscribe(..., { immediate: true })` firing before returning.
      applyDeviceSnapshot(environmentId, nextSnapshot, floating);
      return () => {
        if (stopped) return;
        stopped = true;
        activeWatches -= 1;
      };
    });

    const stop = startEnvironmentDeviceWatches({
      registry,
      connectedEnvironmentIdsAtom,
      serverConfigsAtom,
      watchEnvironment,
    });
    expect(watchEnvironment).toHaveBeenCalledTimes(1);
    expect(activeWatches).toBe(1);

    // Reconnect with a new session in the immediate snapshot: opening the mini-player notifies
    // the store synchronously before watchEnvironment returns.
    registry.set(connectedEnvironmentIdsAtom, []);
    expect(activeWatches).toBe(0);
    nextSnapshot = deviceState({ sessions: [session, otherSession] });
    registry.set(connectedEnvironmentIdsAtom, [ref.environmentId]);
    expect(watchEnvironment).toHaveBeenCalledTimes(2);
    expect(activeWatches).toBe(1);
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)]?.source,
    ).toMatchObject({ kind: "device", deviceId: "pixel" });

    // Ending all demand stops the single tracked watch with no orphan subscription left behind.
    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    );
    usePreviewMiniPlayerStore.getState().close(otherRef);
    expect(activeWatches).toBe(0);

    // If the immediate snapshot ends floating demand synchronously before watchEnvironment returns,
    // the newly created watch is stopped immediately too.
    nextSnapshot = deviceState({ sessions: [] });
    usePreviewMiniPlayerStore.getState().open(ref, {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    });
    expect(watchEnvironment).toHaveBeenCalledTimes(3);
    expect(miniPlayerSource()).toBeUndefined();
    expect(activeWatches).toBe(0);

    stop();
    registry.dispose();
  });

  it("keeps the baseline cleared when a snapshot closes the last floating device", () => {
    setup();
    const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
    const otherSession = { ...session, threadId: otherRef.threadId };
    const floatingSource = {
      kind: "device",
      hostId: "local",
      deviceId: "pixel",
      platform: "android",
      name: "Pixel 8",
    } as const;
    const registry = AtomRegistry.make();
    const connectedEnvironmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
      ref.environmentId,
    ]).pipe(Atom.keepAlive);
    const serverConfigsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: false,
          }),
        ],
      ]),
    ).pipe(Atom.keepAlive);

    const active = new Set<EnvironmentId>();
    const watchEnvironment = vi.fn((environmentId: EnvironmentId) => {
      active.add(environmentId);
      return () => {
        active.delete(environmentId);
      };
    });

    const stop = startEnvironmentDeviceWatches({
      registry,
      connectedEnvironmentIdsAtom,
      serverConfigsAtom,
      watchEnvironment,
    });

    usePreviewMiniPlayerStore.getState().open(ref, floatingSource);
    expect([...active]).toEqual([ref.environmentId]);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);

    // Ending the last floating session synchronously stops the watch and clears the baseline.
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [] }), floating);
    expect(miniPlayerSource()).toBeUndefined();
    expect([...active]).toEqual([]);

    // Restart watching after a new session was created while inactive: the first snapshot
    // must establish a fresh baseline instead of diffing against a recreated stale entry.
    registry.set(
      serverConfigsAtom,
      new Map([
        [
          ref.environmentId,
          configWithDeviceSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
          }),
        ],
      ]),
    );
    expect([...active]).toEqual([ref.environmentId]);
    expect(watchEnvironment).toHaveBeenCalledTimes(2);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [otherSession] }), floating);
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(otherRef)],
    ).toBeUndefined();

    // Subsequent sessions after the fresh baseline still reveal normally.
    const thirdRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-3"));
    const thirdSession = { ...session, threadId: thirdRef.threadId };
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [otherSession, thirdSession] }),
      floating,
    );
    expect(
      usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(thirdRef)]?.source,
    ).toMatchObject({ kind: "device", deviceId: "pixel" });

    stop();
    registry.dispose();
  });
});
