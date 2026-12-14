import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import {
  __testing as previewStateTesting,
  applyPreviewServerEvent,
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  cancelPreviewSessionClose,
  type DesktopPreviewOverlay,
  readThreadPreviewState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import { hostRightPanel, useRightPanelStore } from "../../rightPanelStore";
import {
  applyDeviceSnapshot,
  floatBrowserSurface,
  floatDeviceSurface,
  floatPanelSurfaceOnClose,
  followPreviewSessions,
  panelBrowserTabId,
  resetDeviceSessionBaselinesForTests,
  revealServerTabs,
  shouldWatchEnvironmentDevices,
  startAgentOpenedPreviews,
  startEnvironmentDeviceWatches,
} from "./agentOpenedPreviews";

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

  it("opens a session once its device summary arrives", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({}), floating);
    applyDeviceSnapshot(
      ref.environmentId,
      deviceState({ sessions: [session], devices: [] }),
      floating,
    );
    expect(miniPlayerSource()).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", name: "Pixel 8" });
  });

  it("opens a panel tab once when floating previews are off, and nothing in sheet layouts", () => {
    setup();
    const panel = { sheetLayout: false, autoShowFloatingPreview: false };
    applyDeviceSnapshot(ref.environmentId, deviceState({}), { ...panel, sheetLayout: true });
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), {
      ...panel,
      sheetLayout: true,
    });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, deviceState({}), panel);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), panel);
    applyDeviceSnapshot(ref.environmentId, deviceState({}), panel);
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), panel);
    const devices = useRightPanelStore
      .getState()
      .byThreadKey[threadKey]?.surfaces.filter((surface) => surface.kind === "device");
    expect(devices).toHaveLength(1);
    expect(miniPlayerSource()).toBeUndefined();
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

  it("opens a session that ended and reopened between two snapshots", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toBeUndefined();

    const reopened = { ...session, openedAt: "2026-01-01T00:05:00.000Z" };
    applyDeviceSnapshot(ref.environmentId, deviceState({ sessions: [reopened] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });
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

describe("floatDeviceSurface", () => {
  const source = {
    kind: "device",
    hostId: "local",
    deviceId: "pixel",
    platform: "android",
    name: "Pixel 8",
  } as const;

  it("floats a device with a live session, or before device state loads", () => {
    setup();
    floatDeviceSurface(ref, source, deviceState({ sessions: [session] }));
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });

    setup();
    floatDeviceSurface(ref, source, null);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });
  });

  it("does not float a device whose session ended", () => {
    setup();
    floatDeviceSurface(ref, source, deviceState({ sessions: [] }));
    expect(miniPlayerSource()).toBeUndefined();
  });
});

describe("floatBrowserSurface", () => {
  const tab = (navStatus: PreviewSessionSnapshot["navStatus"]): PreviewSessionSnapshot => ({
    threadId: "thread-1",
    tabId: "tab_a",
    navStatus,
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const state = (
    snapshot: PreviewSessionSnapshot,
    desktopNavStatus?: PreviewSessionSnapshot["navStatus"],
  ) => ({
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    sessions: { tab_a: snapshot },
    desktopByTabId: desktopNavStatus
      ? { tab_a: { navStatus: desktopNavStatus } as DesktopPreviewOverlay }
      : {},
  });
  const loading = { _tag: "Loading", url: "http://localhost:5173/", title: "" } as const;

  it("floats a navigated tab but not one that never left the empty page", () => {
    setup();
    floatBrowserSurface(ref, "tab_a", state(tab({ _tag: "Idle" })));
    expect(miniPlayerSource()).toBeUndefined();

    floatBrowserSurface(ref, "tab_a", state(tab(loading)));
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_a"));
  });

  it("follows the desktop page when the server snapshot has not caught up", () => {
    setup();
    floatBrowserSurface(ref, "tab_a", state(tab({ _tag: "Idle" }), loading));
    expect(miniPlayerSource()).toEqual(browserMiniPlayerSource("tab_a"));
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
    {
      name: "keeps a float the user opened with Auto-show off",
      source: browser,
      autoShow: false,
      before: browser,
      after: browser,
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

  it("focuses a tab already in the panel instead of floating it when forced", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    const browserSurfaceId = useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId;
    useRightPanelStore.getState().open(ref, "diff");

    revealServerTabs(ref, [tab("tab_a", false)], { autoShowFloatingPreview: true });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).not.toBe(
      browserSurfaceId,
    );
    const userActionRevision = useRightPanelStore.getState().getUserActionRevision(ref);
    revealServerTabs(ref, [tab("tab_a", true)], { autoShowFloatingPreview: true });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      browserSurfaceId,
    );
    expect(floatingTabId()).toBeNull();
    // A user action moves keyboard focus into the panel; an agent reveal must not.
    expect(useRightPanelStore.getState().getUserActionRevision(ref)).toBe(userActionRevision);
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
