import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPreviewBridge, DesktopPreviewOpenLinkEvent } from "@t3tools/contracts/ipc";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
  forwardPort: vi.fn<DesktopPreviewBridge["forwardPort"]>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  openUrlInPreview: vi.fn(),
  readEnvironmentScope: vi.fn<() => boolean>(),
  presentationsAtom: null as unknown as import("effect/reactivity/Atom").Writable<
    Map<EnvironmentId, unknown>
  >,
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => mocks.readEnvironmentScope(),
}));

vi.mock(import("~/state/presentation"), async (original) => {
  const actual = await original();
  const Atom = await import("effect/reactivity/Atom");
  mocks.presentationsAtom = Atom.make(new Map<EnvironmentId, unknown>());
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: mocks.presentationsAtom as never,
    },
  };
});

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  const localApi = () => ({
    ...actual.ensureLocalApi(),
    persistence: mocks as never,
    shell: {
      openExternal: mocks.openExternal,
      openSystemSettings: vi.fn(async () => undefined),
    },
  });
  return {
    ...actual,
    ensureLocalApi: localApi,
    readLocalApi: localApi,
  };
});

vi.mock(import("./openFileInPreview"), async (original) => ({
  ...(await original()),
  openUrlInPreview: mocks.openUrlInPreview,
}));

// The Electron desktop bridge; a browser has none.
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    createTab: mocks.createTab,
    closeTab: mocks.closeTab,
    registerWebview: mocks.registerWebview,
    getPreviewConfig: mocks.getPreviewConfig,
    onStateChange: () => () => {},
  } as never,
}));

vi.mock(import("~/components/preview/usePreviewBridge"), async (original) => ({
  ...(await original()),
  usePreviewBridge: () => undefined,
}));

import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "~/hooks/useSettings";
import {
  applyPreviewDesktopState,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "~/previewStateStore";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { ElectronBrowserHost, startElectronBrowserHost } from "./ElectronBrowserHost";
import { previewRuntimeTabId } from "./previewRuntimeTabId";

const threadRef = scopeThreadRef(
  EnvironmentId.make("host-webview-order"),
  ThreadId.make("thread-webview-order"),
);

const snapshot = (tabId: string, updatedAt: string): PreviewSessionSnapshot => ({
  threadId: threadRef.threadId,
  tabId,
  navStatus: { _tag: "Success", url: `https://example.com/${tabId}`, title: tabId },
  canGoBack: false,
  canGoForward: false,
  updatedAt,
});

function setup(): Disposable {
  __resetClientSettingsPersistenceForTests();
  mocks.getClientSettings.mockReset().mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  mocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  mocks.createTab.mockReset().mockResolvedValue(undefined);
  mocks.closeTab.mockReset().mockResolvedValue(undefined);
  mocks.registerWebview.mockReset().mockResolvedValue(undefined);
  mocks.getPreviewConfig.mockReset().mockResolvedValue({
    partition: "persist:t3-preview-default",
    webPreferences: "contextIsolation=yes",
    preloadUrl: null,
  });
  mocks.forwardPort.mockReset().mockImplementation(async (environmentId, remotePort) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  }));
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  mocks.openUrlInPreview.mockReset().mockResolvedValue(undefined);
  mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
  appAtomRegistry.set(mocks.presentationsAtom, new Map());
  return {
    [Symbol.dispose]() {
      appAtomRegistry.set(mocks.presentationsAtom, new Map());
      resetPreviewStateForTests();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

async function renderHost() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ElectronBrowserHost />
      </AppAtomRegistryProvider>,
    ),
  );
  // Unmounting releases each tab on a close timer; run it now so it never fires in a later test.
  stack.defer(async () => {
    using _timers = fakeTimers();
    await screen.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(() => ensureClientSettingsHydrated());
  const environment = stack.move();
  return { container: screen.container, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}

function installOpenLinkBridge(): {
  readonly emitOpenLink: (event: DesktopPreviewOpenLinkEvent) => void;
  [Symbol.dispose](): void;
} {
  let onOpenLink: ((event: DesktopPreviewOpenLinkEvent) => void) | undefined;
  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    ...previousBridge,
    preview: {
      setAnnotationTheme: vi.fn(async () => undefined),
      onPointerEvent: () => () => {},
      onOpenLink: (listener: (event: DesktopPreviewOpenLinkEvent) => void) => {
        onOpenLink = listener;
        return () => {
          onOpenLink = undefined;
        };
      },
      onTunnelAccessRequest: () => () => {},
      forwardPort: mocks.forwardPort,
    },
  } as never;
  const stop = startElectronBrowserHost();
  expect(onOpenLink).toBeDefined();
  return {
    emitOpenLink(event) {
      onOpenLink!(event);
    },
    [Symbol.dispose]() {
      stop();
      if (previousBridge === undefined) delete window.desktopBridge;
      else window.desktopBridge = previousBridge;
    },
  };
}

describe("ElectronBrowserHost", () => {
  it("never moves a tab's webview when the server reorders tabs by last update", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        snapshot("tab_7", "2026-01-01T00:00:01.000Z"),
        snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webviews = () => [...host.querySelectorAll("webview")];
    const before = webviews();
    expect(before.map((node) => node.getAttribute("data-preview-server-tab")).toSorted()).toEqual([
      "tab_7",
      "tab_8",
    ]);

    // Electron destroys a webview's guest when its element leaves the DOM, so a reorder that
    // detaches and re-inserts the element blanks the tab.
    const detached: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) detached.push(...record.removedNodes);
    });
    observer.observe(host, { childList: true, subtree: true });

    await act(async () => {
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          snapshot("tab_8", "2026-01-01T00:00:02.000Z"),
          snapshot("tab_7", "2026-01-01T00:00:03.000Z"),
        ],
        serverEpoch: "server-a",
        revision: 2,
      });
    });
    observer.takeRecords().forEach((record) => detached.push(...record.removedNodes));
    observer.disconnect();

    expect(detached).toEqual([]);
    const after = webviews();
    expect(after).toHaveLength(2);
    expect(after.every((node, index) => node.isSameNode(before[index]!))).toBe(true);
  });

  it("opens off-origin preview links in the system browser when browserLinkTarget is system", async () => {
    using _state = setup();
    mocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      browserLinkTarget: "system",
    });
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_1", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_1");
    using bridge = installOpenLinkBridge();

    // Off-origin link honors browserLinkTarget: "system".
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "https://github.com/pingdotgg/t3code/pull/1",
      background: false,
    });
    await vi.waitFor(() => {
      expect(mocks.openExternal).toHaveBeenCalledWith("https://github.com/pingdotgg/t3code/pull/1");
    });
    expect(mocks.openUrlInPreview).not.toHaveBeenCalled();

    // Same-origin link still opens in a new preview tab.
    mocks.openExternal.mockClear();
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "https://example.com/other-page",
      background: false,
    });
    await vi.waitFor(() => {
      expect(mocks.openUrlInPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          threadRef,
          url: "https://example.com/other-page",
          background: false,
        }),
      );
    });
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // Agent-controlled tab keeps off-origin links in preview.
    mocks.openUrlInPreview.mockClear();
    applyPreviewDesktopState(threadRef, "tab_1", {
      hasWebContents: true,
      navStatus: { _tag: "Success", url: "https://example.com/tab_1", title: "tab_1" },
      canGoBack: false,
      canGoForward: false,
      loading: false,
      zoomFactor: 1,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "agent",
      viewerSize: null,
      favicon: null,
    });
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "https://github.com/pingdotgg/t3code/pull/2",
      background: true,
    });
    await vi.waitFor(() => {
      expect(mocks.openUrlInPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          threadRef,
          url: "https://github.com/pingdotgg/t3code/pull/2",
          background: true,
        }),
      );
    });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("opens off-origin preview links in a preview tab when browserLinkTarget is app", async () => {
    using _state = setup();
    mocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      browserLinkTarget: "app",
    });
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_1", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_1");
    using bridge = installOpenLinkBridge();

    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "https://github.com/pingdotgg/t3code/pull/1",
      background: false,
    });
    await vi.waitFor(() => {
      expect(mocks.openUrlInPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          threadRef,
          url: "https://github.com/pingdotgg/t3code/pull/1",
          background: false,
        }),
      );
    });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("forwards remote loopback links before opening externally and falls back to preview when unavailable or openExternal fails", async () => {
    using _state = setup();
    mocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      browserLinkTarget: "system",
    });
    appAtomRegistry.set(
      mocks.presentationsAtom,
      new Map([
        [
          threadRef.environmentId,
          {
            connection: { phase: "connected" },
            entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
            serverConfig: { settings: { enablePreviewTunnel: true } },
          },
        ],
      ]),
    );
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        {
          ...snapshot("tab_1", "2026-01-01T00:00:01.000Z"),
          navStatus: { _tag: "Success", url: "http://localhost:3000/", title: "App" },
        },
      ],
      serverEpoch: "server-a",
      revision: 1,
    });
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_1");
    using bridge = installOpenLinkBridge();

    // Remote loopback link opens through a desktop port forward, never the raw remote port.
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "http://localhost:4000/login",
      background: false,
    });
    await vi.waitFor(() => {
      expect(mocks.forwardPort).toHaveBeenCalledWith(threadRef.environmentId, 4000);
      expect(mocks.openExternal).toHaveBeenCalledWith("http://localhost:45000/login");
    });
    expect(mocks.openUrlInPreview).not.toHaveBeenCalled();

    // Without forwarding permission, remote loopback falls back to preview instead of hitting local port 4000.
    mocks.forwardPort.mockClear();
    mocks.openExternal.mockClear();
    mocks.readEnvironmentScope.mockReturnValue(false);
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "http://localhost:4000/login",
      background: false,
    });
    await vi.waitFor(() => {
      expect(mocks.openUrlInPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          threadRef,
          url: "http://localhost:4000/login",
          background: false,
        }),
      );
    });
    expect(mocks.forwardPort).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // If the OS rejects openExternal, fall back to preview instead of dropping the link.
    mocks.openUrlInPreview.mockClear();
    mocks.openExternal.mockRejectedValueOnce(new Error("Unable to open link."));
    bridge.emitOpenLink({
      tabId: runtimeTabId,
      url: "https://github.com/pingdotgg/t3code/pull/1",
      background: true,
    });
    await vi.waitFor(() => {
      expect(mocks.openExternal).toHaveBeenCalledWith("https://github.com/pingdotgg/t3code/pull/1");
      expect(mocks.openUrlInPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          threadRef,
          url: "https://github.com/pingdotgg/t3code/pull/1",
          background: true,
        }),
      );
    });
  });
});
