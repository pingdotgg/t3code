import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
  type ClientSettings,
  type DesktopPreviewBridge,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
  primaryHasDesktopBrowser: true,
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

vi.mock(import("~/state/primaryEnvironment"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryEnvironmentIdAtom: Atom.make(EnvironmentId.make("host-webview-order")),
  };
});

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useEnvironmentHasDesktopBrowser: () => mocks.primaryHasDesktopBrowser,
}));

// Background-tab discovery subscribes to the primary over RPC; these tests seed sessions directly.
vi.mock(import("~/components/preview/usePreviewSession"), async (original) => ({
  ...(await original()),
  useDesktopHostedPreviewSessions: () => {},
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

vi.mock(import("~/localApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    ensureLocalApi: () => ({ ...actual.ensureLocalApi(), persistence: mocks as never }),
  };
});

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
  type DesktopPreviewOverlay,
} from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { acquireBrowserSurface, useBrowserSurfaceStore } from "./browserSurfaceStore";
import { ElectronBrowserHost } from "./ElectronBrowserHost";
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

const overlay: DesktopPreviewOverlay = {
  hasWebContents: true,
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  loading: false,
  zoomFactor: 1,
  pictureInPicture: false,
  colorScheme: "system",
  audioMuted: false,
  audible: false,
  controller: "none",
  viewerSize: null,
  favicon: null,
};

function setup({ primaryHasDesktopBrowser = true } = {}): Disposable {
  mocks.primaryHasDesktopBrowser = primaryHasDesktopBrowser;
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
  return {
    [Symbol.dispose]() {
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

  it("gives a hidden fill tab the host's size back once a streamed viewer stops sizing it", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_9", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();
    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_9");
    const webview = screen.container.querySelector<HTMLElement>(
      'webview[data-preview-server-tab="tab_9"]',
    )!;
    const expectPageSize = async (width: number, height: number) => {
      await expect.element(webview).toHaveAttribute("data-preview-css-width", String(width));
      await expect.element(webview).toHaveAttribute("data-preview-css-height", String(height));
    };
    const contentWidth = () =>
      useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.content?.width;
    // A scroll publishes the current layout at once, as the frame after each render does.
    const publishLayout = () =>
      webview.closest("[data-preview-viewport]")!.dispatchEvent(new Event("scroll"));

    const panel = acquireBrowserSurface(runtimeTabId);
    const panelRect = { x: 0, y: 0, width: 1402, height: 876 };
    await act(() => panel.present(panelRect, true));
    await act(() => publishLayout());
    await vi.waitFor(() => expect(contentWidth()).toBe(1402));
    await act(() => panel.present(panelRect, false));
    await expectPageSize(1402, 876);

    await act(() =>
      applyPreviewDesktopState(threadRef, "tab_9", {
        ...overlay,
        viewerSize: { width: 1200, height: 900 },
      }),
    );
    await expectPageSize(1200, 900);
    await act(() => publishLayout());

    await act(() =>
      applyPreviewDesktopState(threadRef, "tab_9", {
        ...overlay,
        pictureInPicture: true,
        viewerSize: { width: 1200, height: 900 },
      }),
    );
    await expectPageSize(1402, 876);

    await act(() => applyPreviewDesktopState(threadRef, "tab_9", overlay));
    await expectPageSize(1402, 876);
    panel.release();

    // A mounted but hidden mini player fits its thumbnail only while no viewer sizes the tab.
    const miniPlayer = acquireBrowserSurface(runtimeTabId, true);
    await act(() => miniPlayer.present({ x: 0, y: 0, width: 320, height: 200 }, false));
    await act(() =>
      applyPreviewDesktopState(threadRef, "tab_9", {
        ...overlay,
        viewerSize: { width: 1200, height: 900 },
      }),
    );
    await expectPageSize(1200, 900);
    miniPlayer.release();
  });

  // Without the desktop browser channel, a local webview would never reach the primary's server.
  it.each([
    { primaryHasDesktopBrowser: true, headless: false, mounted: ["tab_1"] },
    { primaryHasDesktopBrowser: false, headless: false, mounted: [] },
    { primaryHasDesktopBrowser: true, headless: true, mounted: [] },
  ])(
    "gates native server tabs (channel=$primaryHasDesktopBrowser, headless=$headless)",
    async ({ primaryHasDesktopBrowser, headless, mounted }) => {
      using _state = setup({ primaryHasDesktopBrowser });
      reconcilePreviewServerSessions(threadRef, {
        sessions: [
          { ...snapshot("tab_1", "2026-01-01T00:00:01.000Z"), runtime: "server", headless },
        ],
        serverEpoch: "server-a",
        revision: 1,
      });
      await using screen = await renderHost();

      await vi.waitFor(() => {
        const host = screen.container.querySelector("[data-electron-browser-host]")!;
        expect(
          [...host.querySelectorAll("webview")].map((node) =>
            node.getAttribute("data-preview-server-tab"),
          ),
        ).toEqual(mounted);
      });
    },
  );
});
