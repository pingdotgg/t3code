import "../index.css";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type DesktopPopoutBrowserFrameEvent,
  type DesktopPopoutBrowserInputEvent,
  type DesktopPopoutWindowsBridge,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { captureClientSpans } from "../../test/clientSpans";
import { act, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  setOpen: vi.fn<DesktopPopoutWindowsBridge["setOpen"]>(),
  focus: vi.fn<DesktopPopoutWindowsBridge["focus"]>(),
  consumeStartupState: vi.fn<DesktopPopoutWindowsBridge["consumeStartupState"]>(),
  setBrowserStream: vi.fn<DesktopPopoutWindowsBridge["setBrowserStream"]>(),
  sendBrowserInput: vi.fn<DesktopPopoutWindowsBridge["sendBrowserInput"]>(),
  closeDevTools: vi.fn(async () => undefined),
  frameListeners: new Set<(frame: DesktopPopoutBrowserFrameEvent) => void>(),
}));

vi.mock(import("~/env"), () => ({ isElectron: true }));
vi.mock(import("~/components/preview/previewBridge"), async (original) => ({
  ...(await original()),
  previewBridge: {
    openDevTools: async () => undefined,
    closeDevTools: mocks.closeDevTools,
  } as never,
}));
vi.mock(import("./SharedListRightPanelPopout"), async (original) => ({
  ...(await original()),
  SharedListRightPanelPopout: () => {
    throw new Error("Panel render failed");
  },
}));

import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { toggleDesktopTabDevTools } from "~/browser/desktopTabLifetime";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { ConfirmDialogHost } from "~/components/ConfirmDialogHost";
import { terminalThemeFromApp } from "~/components/ThreadTerminalDrawer";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { PortalContainerProvider } from "~/components/ui/portal-container";
import {
  AnchoredToastProvider,
  ToastProvider,
  anchoredToastManager,
  toastManager,
} from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { requestConfirmDialog } from "~/confirmDialog";
import { showContextMenuFallback } from "~/contextMenuFallback";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { getThemeSnapshot, setAppearanceMode } from "~/hooks/useTheme";
import { applyThemeCss } from "~/themeCss";
import {
  isRightPanelOpen,
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { isMacPlatform } from "~/lib/utils";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";

import { selectEffectivePopoutRef, usePopoutStore } from "./popoutStore";
import {
  closeAllPopoutWindowsForTests,
  openPopoutWindow,
  popoutChildWindowsAtom,
  routeTerminalContextToMainWindow,
} from "./popoutWindows";
import { PopoutWindowsHost, resetPopoutStartupConsumedForTests } from "./PopoutWindowsHost";

const THREAD_A = scopeThreadRef(EnvironmentId.make("env-popout"), ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(EnvironmentId.make("env-popout"), ThreadId.make("thread-b"));

function createChildWindowHost(rootId: string, options?: { readonly asyncClose?: boolean }) {
  const frame = document.createElement("iframe");
  frame.style.width = "920px";
  frame.style.height = "720px";
  document.body.append(frame);
  const childWin = frame.contentWindow!;
  const childDoc = frame.contentDocument!;
  childDoc.body.innerHTML = `<div id="${rootId}"></div>`;
  let closed = false;
  Object.defineProperty(childWin, "closed", {
    configurable: true,
    get: () => closed,
  });
  childWin.close = () => {
    if (closed) return;
    closed = true;
    const fire = () => childWin.dispatchEvent(new PageTransitionEvent("pagehide"));
    if (options?.asyncClose) queueMicrotask(fire);
    else fire();
  };
  return {
    frame,
    childWin,
    childDoc,
    [Symbol.dispose]() {
      closed = true;
      frame.remove();
    },
  };
}

function setup(): Disposable {
  mocks.frameListeners.clear();
  mocks.setOpen.mockReset().mockResolvedValue(undefined);
  mocks.focus.mockReset().mockResolvedValue(true);
  mocks.consumeStartupState
    .mockReset()
    .mockResolvedValue({ rightPanel: "none", terminalDrawer: "none" });
  mocks.setBrowserStream.mockReset().mockResolvedValue(undefined);
  mocks.sendBrowserInput.mockReset().mockResolvedValue(undefined);
  resetPopoutStartupConsumedForTests();
  closeAllPopoutWindowsForTests();
  usePopoutStore.getState().resetForTests();

  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    ...(previousBridge ?? ({} as NonNullable<Window["desktopBridge"]>)),
    onMenuAction: () => () => {},
    getClientSettings: async () => null,
    setClientSettings: async () => undefined,
    popoutWindows: {
      consumeStartupState: mocks.consumeStartupState,
      setOpen: mocks.setOpen,
      focus: mocks.focus,
      setBrowserStream: mocks.setBrowserStream,
      sendBrowserInput: mocks.sendBrowserInput,
      onBrowserFrame: (listener) => {
        mocks.frameListeners.add(listener);
        return () => mocks.frameListeners.delete(listener);
      },
    },
  };

  return {
    [Symbol.dispose]() {
      closeAllPopoutWindowsForTests();
      usePopoutStore.getState().resetForTests();
      if (previousBridge) window.desktopBridge = previousBridge;
      else Reflect.deleteProperty(window, "desktopBridge");
    },
  };
}

describe("Desktop pop-out child windows", () => {
  it("copies through the focused pop-out, then through the main window once docked back", async () => {
    using _env = setup();
    using host = createChildWindowHost("right-panel-root");
    using _open = vi.spyOn(window, "open").mockReturnValue(host.childWin);
    openPopoutWindow("right-panel", THREAD_A);

    // Playwright emulates focus everywhere, so model Chromium refusing the unfocused document.
    using childFocus = vi.spyOn(host.childDoc, "hasFocus").mockReturnValue(true);
    using mainWrite = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Document is not focused.", "NotAllowedError"));
    using _mainExec = vi.spyOn(document, "execCommand").mockReturnValue(false);
    using childWrite = vi
      .spyOn(host.childWin.navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);

    await expect(writeTextToClipboard("from pop-out")).resolves.toBe(true);
    expect(childWrite).toHaveBeenCalledExactlyOnceWith("from pop-out");

    mainWrite.mockResolvedValue(undefined);
    childFocus.mockReturnValue(false);
    await expect(writeTextToClipboard("from main")).resolves.toBe(true);
    expect(mainWrite).toHaveBeenLastCalledWith("from main");

    childFocus.mockReturnValue(true);
    closeAllPopoutWindowsForTests();
    await expect(writeTextToClipboard("after docking")).resolves.toBe(true);
    expect(mainWrite).toHaveBeenLastCalledWith("after docking");
    expect(childWrite).toHaveBeenCalledOnce();
  });

  it("portals into a child window, syncs theme, pins context, and differentiates dock-back vs native × close", async () => {
    using _env = setup();
    const previousAppearance = getThemeSnapshot().appearanceMode;
    using _restoreTheme = {
      [Symbol.dispose]: () => setAppearanceMode(previousAppearance),
    };
    setAppearanceMode("dark");

    using rightHost = createChildWindowHost("right-panel-root", { asyncClose: true });
    using openSpy = vi.spyOn(window, "open").mockReturnValue(rightHost.childWin);

    useRightPanelStore.getState().open(THREAD_A, "files");
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <PopoutWindowsHost />
      </AppAtomRegistryProvider>,
    );

    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });
    expect(openSpy).toHaveBeenCalledOnce();
    // The main window's shortcuts see no open panel while it shows elsewhere.
    expect(isRightPanelOpen(THREAD_A)).toBe(false);

    await vi.waitFor(() => {
      expect(rightHost.childDoc.querySelector('[data-popout-window="right-panel"]')).not.toBeNull();
    });
    expect(rightHost.childDoc.documentElement.classList.contains("dark")).toBe(true);

    // Terminal theme reads computed styles from the child document rather than main document.
    const terminalProbe = rightHost.childDoc.createElement("div");
    rightHost.childDoc.body.append(terminalProbe);
    const childTheme = terminalThemeFromApp(terminalProbe);
    expect(childTheme.background.r).toBeLessThan(60);

    // Pinning locks onto THREAD_A when main window moves to THREAD_B.
    const pinButton = rightHost.childDoc.querySelector<HTMLButtonElement>(
      "[data-popout-pin-toggle]",
    )!;
    await act(async () => pinButton.click());
    await act(async () => usePopoutStore.getState().setActiveContext("right-panel", THREAD_B));
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(THREAD_A);

    // Pressing rightPanel.toggle (Ctrl/Cmd+Alt+B) inside child window hands focus back to main window.
    const isMac = isMacPlatform(navigator.platform);
    await act(async () => {
      rightHost.childWin.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "b",
          code: "KeyB",
          ctrlKey: !isMac,
          metaKey: isMac,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(mocks.focus).toHaveBeenCalledWith("main");

    // Dock back closes the child window (even when Electron fires pagehide asynchronously) and keeps inline panel open.
    const dockButton =
      rightHost.childDoc.querySelector<HTMLButtonElement>("[data-popout-dock-back]")!;
    await act(async () => {
      dockButton.click();
      await Promise.resolve();
    });
    expect(appAtomRegistry.get(popoutChildWindowsAtom)["right-panel"]).toBeNull();
    expect(isRightPanelOpen(THREAD_A)).toBe(true);

    // Reopen and close via native OS × (pagehide): collapses inline open flag while retaining tabs.
    using secondHost = createChildWindowHost("right-panel-root");
    openSpy.mockReturnValue(secondHost.childWin);
    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });
    await vi.waitFor(() => {
      expect(
        secondHost.childDoc.querySelector('[data-popout-window="right-panel"]'),
      ).not.toBeNull();
    });
    await toggleDesktopTabDevTools(THREAD_A, "tab-with-devtools");
    await act(async () => secondHost.childWin.close());
    await vi.waitFor(() => expect(mocks.closeDevTools).toHaveBeenCalledWith("tab-with-devtools"));
    const afterClose = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      THREAD_A,
    );
    expect(afterClose.isOpen).toBe(false);
    expect(afterClose.surfaces.map((surface) => surface.kind)).toContain("files");
  });

  it("attaches Base UI portals to the child window body and bridges child BrowserSurfaceSlot + Add to chat", async () => {
    using _env = setup();
    using childHost = createChildWindowHost("right-panel-root");
    const { createPortal } = await import("react-dom");

    await using screen = await render(
      createPortal(
        <PortalContainerProvider value={childHost.childDoc.body}>
          <Menu defaultOpen>
            <MenuTrigger render={<Button variant="outline">Actions</Button>} />
            <MenuPopup>
              <MenuItem>Child Window Action</MenuItem>
            </MenuPopup>
          </Menu>
          <div style={{ width: 400, height: 300 }}>
            <BrowserSurfaceSlot tabId="runtime-tab-1" visible className="h-full w-full" />
          </div>
        </PortalContainerProvider>,
        childHost.childDoc.getElementById("right-panel-root")!,
      ),
    );

    await vi.waitFor(() => {
      expect(childHost.childDoc.body.querySelector('[data-slot="menu-popup"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[data-slot="menu-popup"]')).toBeNull();

    // Child-window BrowserSurfaceSlot marks hostedInChildWindow=true and streams/forwards guest inputs.
    const surfaceState = useBrowserSurfaceStore.getState().byTabId["runtime-tab-1"];
    expect(surfaceState?.hostedInChildWindow).toBe(true);
    expect(useBrowserSurfaceStore.getState().activityByTabId["runtime-tab-1"]).toBe(1);
    expect(mocks.setBrowserStream).toHaveBeenCalledWith("runtime-tab-1", true);

    const canvas = childHost.childDoc.querySelector<HTMLCanvasElement>(
      '[data-popout-browser-canvas="runtime-tab-1"]',
    )!;
    await act(async () => {
      canvas.dispatchEvent(
        new MouseEvent("mousedown", {
          button: 0,
          clientX: 40,
          clientY: 50,
          bubbles: true,
        }),
      );
    });
    expect(mocks.sendBrowserInput).toHaveBeenCalledWith(
      "runtime-tab-1",
      expect.objectContaining({
        type: "mouse",
        action: "mouseDown",
        button: "left",
      } satisfies Partial<DesktopPopoutBrowserInputEvent>),
    );

    // Routing terminal Add to chat from a popped-out window writes to the owning thread draft and focuses main.
    await act(async () => {
      routeTerminalContextToMainWindow(screen.router!, THREAD_A, {
        terminalId: "term-1",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 3,
        text: "npm test",
      });
    });
    const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_A);
    expect(draft?.terminalContexts.some((ctx) => ctx.text === "npm test")).toBe(true);
    expect(mocks.focus).toHaveBeenCalledWith("main");
    expect(scopedThreadKey(THREAD_A)).toContain("thread-a");
  });

  it("traces the error that replaced a pop-out's content", async () => {
    using _env = setup();
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    using captured = captureClientSpans();
    using host = createChildWindowHost("right-panel-root");
    using _open = vi.spyOn(window, "open").mockReturnValue(host.childWin);
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <PopoutWindowsHost />
      </AppAtomRegistryProvider>,
    );

    await act(() => {
      openPopoutWindow("right-panel", PULL_REQUESTS_PANEL_REF);
    });

    await vi.waitFor(() =>
      expect(host.childDoc.body.textContent).toContain("This window could not be displayed"),
    );
    expect(captured.spans).toHaveLength(1);
    expect(captured.spans[0]).toMatchObject({
      name: "web.popoutWindow.render",
      status: {
        exit: {
          cause: {
            reasons: [{ defect: expect.objectContaining({ message: "Panel render failed" }) }],
          },
        },
      },
    });
  });

  it("carries open developer tools into the popped-out right panel, adds new tools there, and preserves them on dock-back", async () => {
    using _env = setup();
    useRightPanelStore.setState({ byThreadKey: {} });
    using rightHost = createChildWindowHost("right-panel-root");
    using _open = vi.spyOn(window, "open").mockReturnValue(rightHost.childWin);

    useRightPanelStore.getState().openTool(THREAD_A, "datastore");
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <PopoutWindowsHost />
      </AppAtomRegistryProvider>,
    );

    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });

    await vi.waitFor(() => {
      expect(rightHost.childDoc.body.textContent).toContain("Data storage");
      expect(rightHost.childDoc.body.textContent).toContain("Binary (1024)");
    });

    const addButton = rightHost.childDoc.querySelector<HTMLButtonElement>(
      'button[aria-label^="Add panel surface"]',
    )!;
    await act(async () => addButton.click());
    await vi.waitFor(() => {
      const items = Array.from(rightHost.childDoc.querySelectorAll('[role="menuitem"]'));
      expect(items.some((item) => item.textContent?.includes("Subnet calculator"))).toBe(true);
    });
    const subnetItem = Array.from(
      rightHost.childDoc.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes("Subnet calculator"))!;
    await act(async () => subnetItem.click());

    await vi.waitFor(() => {
      expect(rightHost.childDoc.body.textContent).toContain("IPv4 / CIDR calculator");
    });

    const dockButton =
      rightHost.childDoc.querySelector<HTMLButtonElement>("[data-popout-dock-back]")!;
    await act(async () => {
      dockButton.click();
      await Promise.resolve();
    });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_A),
    ).toEqual({
      isOpen: true,
      activeSurfaceId: "tool:subnet",
      surfaces: [
        { id: "tool:datastore", kind: "tool", tool: "datastore" },
        { id: "tool:subnet", kind: "tool", tool: "subnet" },
      ],
    });
  });

  it("syncs adopted theme CSS without tearing down styles on title changes, and renders dialogs, menus, and toasts in the pop-out", async () => {
    using _env = setup();
    using _restoreThemeCss = { [Symbol.dispose]: () => applyThemeCss("") };
    using rightHost = createChildWindowHost("right-panel-root");
    using _open = vi.spyOn(window, "open").mockReturnValue(rightHost.childWin);

    applyThemeCss(":root { --popout-custom-token: rgb(12, 34, 56); }");
    useRightPanelStore.getState().open(THREAD_A, "files");
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ToastProvider>
          <AnchoredToastProvider>
            <PopoutWindowsHost />
            <ConfirmDialogHost />
          </AnchoredToastProvider>
        </ToastProvider>
      </AppAtomRegistryProvider>,
    );

    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });
    await vi.waitFor(() => {
      expect(rightHost.childDoc.querySelector('[data-popout-window="right-panel"]')).not.toBeNull();
    });

    // F3: adoptedStyleSheets custom CSS propagates live and <title> mutations do not recreate cloned styles.
    expect(
      rightHost.childWin
        .getComputedStyle(rightHost.childDoc.documentElement)
        .getPropertyValue("--popout-custom-token")
        .trim(),
    ).toBe("rgb(12, 34, 56)");

    const clonedStylesBefore = Array.from(
      rightHost.childDoc.querySelectorAll("[data-popout-style]"),
    );
    const previousTitle = document.title;
    document.title = "Updated Thread Title";
    await Promise.resolve();
    const clonedStylesAfter = Array.from(
      rightHost.childDoc.querySelectorAll("[data-popout-style]"),
    );
    expect(clonedStylesAfter).toEqual(clonedStylesBefore);
    document.title = previousTitle;

    const childWinRealm = rightHost.childWin as Window & typeof globalThis;
    // Activate child window via capture pointerdown (models interaction inside the pop-out).
    rightHost.childDoc.dispatchEvent(
      new childWinRealm.PointerEvent("pointerdown", { bubbles: true }),
    );

    // G1: ConfirmDialogHost renders inside the pop-out window, not main document.
    const confirmPromise = requestConfirmDialog("Close popped-out terminal?")!;
    await vi.waitFor(() => {
      expect(rightHost.childDoc.body.textContent).toContain("Close popped-out terminal?");
    });
    expect(document.body.textContent).not.toContain("Close popped-out terminal?");
    const confirmBtn = Array.from(
      rightHost.childDoc.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent === "Confirm")!;
    await act(async () => confirmBtn.click());
    await expect(confirmPromise).resolves.toBe(true);

    // G2: HTML context menu fallback renders inside the pop-out document.
    const menuPromise = showContextMenuFallback([{ id: "copy", label: "Copy from pop-out" }], {
      x: 20,
      y: 20,
    });
    await vi.waitFor(() => {
      expect(rightHost.childDoc.querySelector('[data-context-menu="true"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
    const menuItem = rightHost.childDoc.querySelector<HTMLButtonElement>(
      '[data-context-menu="true"] button',
    )!;
    await act(async () => {
      menuItem.dispatchEvent(
        new childWinRealm.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      menuItem.click();
    });
    await expect(menuPromise).resolves.toBe("copy");

    // G3: Corner toast and anchored toast render only inside the pop-out window.
    const toastId = toastManager.add({ type: "error", title: "Could not save in pop-out" });
    await vi.waitFor(() => {
      expect(rightHost.childDoc.body.textContent).toContain("Could not save in pop-out");
    });
    expect(document.body.textContent).not.toContain("Could not save in pop-out");
    toastManager.close(toastId);

    const anchor = rightHost.childDoc.createElement("button");
    rightHost.childDoc.body.append(anchor);
    const anchoredId = anchoredToastManager.add({
      type: "info",
      title: "Copied in pop-out",
      positionerProps: { anchor },
    });
    await vi.waitFor(() => {
      expect(rightHost.childDoc.body.textContent).toContain("Copied in pop-out");
    });
    expect(document.body.textContent).not.toContain("Copied in pop-out");
    anchoredToastManager.close(anchoredId);
  });

  it("renders selected surface on closed unpinned threads (B2) and clears pinnedRef on dock-back (B5)", async () => {
    using _env = setup();
    useRightPanelStore.setState({ byThreadKey: {} });
    useRightPanelStore.getState().openTool(THREAD_A, "datastore");
    useRightPanelStore.getState().openTool(THREAD_B, "subnet");
    useRightPanelStore.getState().close(THREAD_B);

    using firstHost = createChildWindowHost("right-panel-root");
    using openSpy = vi.spyOn(window, "open").mockReturnValue(firstHost.childWin);
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <PopoutWindowsHost />
      </AppAtomRegistryProvider>,
    );

    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });
    await vi.waitFor(() => {
      expect(firstHost.childDoc.body.textContent).toContain("Data storage");
    });

    // B2: Switching unpinned pop-out to THREAD_B whose inline panel is closed still renders its selected tool.
    await act(async () => usePopoutStore.getState().setActiveContext("right-panel", THREAD_B));
    await vi.waitFor(() => {
      expect(firstHost.childDoc.body.textContent).toContain("IPv4 / CIDR calculator");
    });

    // B5: Pin on THREAD_B, dock back, then pop out THREAD_A -> must open THREAD_A, not stale pinned THREAD_B.
    const pinBtn = firstHost.childDoc.querySelector<HTMLButtonElement>("[data-popout-pin-toggle]")!;
    await act(async () => pinBtn.click());
    const dockBtn = firstHost.childDoc.querySelector<HTMLButtonElement>("[data-popout-dock-back]")!;
    await act(async () => {
      dockBtn.click();
      await Promise.resolve();
    });

    using secondHost = createChildWindowHost("right-panel-root");
    openSpy.mockReturnValue(secondHost.childWin);
    await act(async () => {
      expect(openPopoutWindow("right-panel", THREAD_A)).toBe(true);
    });
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(THREAD_A);
    await vi.waitFor(() => {
      expect(secondHost.childDoc.body.textContent).toContain("Data storage");
    });
  });

  it("supports IME composition, device toolbar/resize handles, and visibility pause in pop-out browser preview (D2/D3/D5)", async () => {
    using _env = setup();
    using childHost = createChildWindowHost("right-panel-root");
    const { createPortal } = await import("react-dom");

    await using _screen = await render(
      createPortal(
        <PortalContainerProvider value={childHost.childDoc.body}>
          <div style={{ width: 640, height: 500 }}>
            <BrowserSurfaceSlot
              tabId="runtime-tab-ime"
              visible
              className="h-full w-full"
              deviceEmulation={{
                threadRef: THREAD_A,
                tabId: "tab-ime",
                viewport: { _tag: "freeform", width: 390, height: 640 },
                zoomFactor: 1,
              }}
            />
          </div>
        </PortalContainerProvider>,
        childHost.childDoc.getElementById("right-panel-root")!,
      ),
    );

    // D2: Device toolbar and resize handles render inside the child window.
    await vi.waitFor(() => {
      expect(childHost.childDoc.querySelector("[data-browser-device-toolbar]")).not.toBeNull();
    });
    expect(
      childHost.childDoc.querySelector('button[aria-label*="Use arrow keys to resize"]'),
    ).not.toBeNull();

    // D3: Hidden IME textarea receives focus on canvas mousedown and forwards committed CJK text.
    const canvas = childHost.childDoc.querySelector<HTMLCanvasElement>(
      '[data-popout-browser-canvas="runtime-tab-ime"]',
    )!;
    const input = childHost.childDoc.querySelector<HTMLTextAreaElement>(
      '[data-popout-browser-input="runtime-tab-ime"]',
    )!;
    expect(input).not.toBeNull();

    await act(async () => {
      canvas.dispatchEvent(
        new MouseEvent("mousedown", { button: 0, clientX: 20, clientY: 20, bubbles: true }),
      );
    });
    expect(childHost.childDoc.activeElement).toBe(input);

    const childWinRealm = childHost.childWin as Window & typeof globalThis;
    await act(async () => {
      input.dispatchEvent(
        new childWinRealm.CompositionEvent("compositionstart", { bubbles: true }),
      );
      input.value = "\u200b你好世界";
      input.dispatchEvent(
        new childWinRealm.CompositionEvent("compositionend", { data: "你好世界", bubbles: true }),
      );
    });
    expect(mocks.sendBrowserInput).toHaveBeenCalledWith("runtime-tab-ime", {
      type: "paste",
      text: "你好世界",
    });

    // D5: Hiding the child document pauses frame streaming cleanly.
    const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    Object.defineProperty(childHost.childDoc, "hidden", { configurable: true, value: true });
    try {
      await act(async () => {
        childHost.childDoc.dispatchEvent(new childWinRealm.Event("visibilitychange"));
      });
      expect(mocks.setBrowserStream).toHaveBeenCalledWith("runtime-tab-ime", false);
    } finally {
      if (hiddenDesc) Object.defineProperty(childHost.childDoc, "hidden", hiddenDesc);
    }
  });
});
