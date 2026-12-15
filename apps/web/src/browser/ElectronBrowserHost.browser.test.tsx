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
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";

const mocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
  createTab: vi.fn<DesktopPreviewBridge["createTab"]>(),
  closeTab: vi.fn<DesktopPreviewBridge["closeTab"]>(),
  registerWebview: vi.fn<DesktopPreviewBridge["registerWebview"]>(),
  getPreviewConfig: vi.fn<DesktopPreviewBridge["getPreviewConfig"]>(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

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
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "~/previewStateStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { acquireBrowserSurface } from "./browserSurfaceStore";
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

  it("focuses an active webview before dismissing popups on guest pointer-down, while skipping thumb and agent presses", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_focus", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using screen = await renderHost();

    const host = screen.container.querySelector("[data-electron-browser-host]")!;
    const webview = host.querySelector<HTMLElement & { getWebContentsId?: () => number }>(
      'webview[data-preview-server-tab="tab_focus"]',
    )!;
    // Browsers do not implement Electron's <webview> custom element focusability natively.
    webview.tabIndex = -1;
    webview.getWebContentsId = () => 99;

    const trigger = document.createElement("button");
    trigger.textContent = "Menu trigger";
    document.body.append(trigger);

    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_focus");
    const lease = acquireBrowserSurface(runtimeTabId);

    const sendGuestPointerDown = (button?: number) => {
      const event = new Event("ipc-message") as Event & { channel: string; args: unknown[] };
      event.channel = "preview:pointer-down";
      event.args = button === undefined ? [] : [{ button }];
      webview.dispatchEvent(event);
    };

    try {
      // Hidden webviews must not steal focus.
      trigger.focus();
      sendGuestPointerDown(0);
      expect(document.activeElement).toBe(trigger);

      await act(async () => {
        lease.present({ x: 400, y: 0, width: 500, height: 600 }, true);
      });

      // Thumb buttons dismiss popups without taking focus.
      trigger.focus();
      sendGuestPointerDown(3);
      expect(document.activeElement).toBe(trigger);

      // In-flight agent CDP presses must not steal focus back from the host.
      (globalThis as { __t3PreviewFocus?: { presses: number[] } }).__t3PreviewFocus = {
        presses: [99],
      };
      trigger.focus();
      sendGuestPointerDown(0);
      expect(document.activeElement).toBe(trigger);
      delete (globalThis as { __t3PreviewFocus?: unknown }).__t3PreviewFocus;

      // Primary human press focuses the webview BEFORE the replayed pointerdown reaches host listeners.
      let activeDuringPointerDown: Element | null = null;
      const onPointerDown = () => {
        activeDuringPointerDown = document.activeElement;
      };
      document.addEventListener("pointerdown", onPointerDown);
      try {
        trigger.focus();
        sendGuestPointerDown(0);
      } finally {
        document.removeEventListener("pointerdown", onPointerDown);
      }
      expect(activeDuringPointerDown).toBe(webview);
      expect(document.activeElement).toBe(webview);
    } finally {
      lease.release();
      trigger.remove();
    }
  });

  it("keeps focus on an active webview instead of returning focus to a dismissed Base UI menu trigger", async () => {
    using _state = setup();
    reconcilePreviewServerSessions(threadRef, {
      sessions: [snapshot("tab_menu", "2026-01-01T00:00:01.000Z")],
      serverEpoch: "server-a",
      revision: 1,
    });
    await using stack = new AsyncDisposableStack();
    const screen = stack.use(
      await render(
        <AppAtomRegistryProvider>
          <Menu>
            <MenuTrigger>Open preview menu</MenuTrigger>
            <MenuPopup>
              <MenuItem>Reload</MenuItem>
            </MenuPopup>
          </Menu>
          <ElectronBrowserHost />
        </AppAtomRegistryProvider>,
      ),
    );
    stack.defer(async () => {
      using _timers = fakeTimers();
      await screen.unmount();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(() => ensureClientSettingsHydrated());

    const webview = screen.container.querySelector<HTMLElement>(
      'webview[data-preview-server-tab="tab_menu"]',
    )!;
    webview.tabIndex = -1;

    const runtimeTabId = previewRuntimeTabId(threadRef, "server-a", "tab_menu");
    const lease = acquireBrowserSurface(runtimeTabId);
    try {
      await act(async () => {
        lease.present({ x: 400, y: 0, width: 500, height: 600 }, true);
      });

      await page.getByRole("button", { name: "Open preview menu" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Reload" })).toBeVisible();

      // Simulate Electron delivering pointerdown inside the guest without first moving host DOM focus.
      await act(async () => {
        const event = new Event("ipc-message") as Event & { channel: string; args: unknown[] };
        event.channel = "preview:pointer-down";
        event.args = [{ button: 0 }];
        webview.dispatchEvent(event);
      });

      await expect.element(page.getByRole("menuitem", { name: "Reload" })).not.toBeInTheDocument();
      // Base UI FloatingFocusManager schedules returnFocus in a microtask; flush before asserting.
      await Promise.resolve();
      expect(document.activeElement).toBe(webview);
    } finally {
      lease.release();
    }
  });
});
