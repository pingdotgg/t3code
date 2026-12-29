import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../test/render";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";
import { subscribePreviewAction } from "./preview/previewActionBus";

const navigateHistory = vi.hoisted(() => vi.fn());
const showContextMenu = vi.hoisted(() => vi.fn());
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: showContextMenu } }) as never,
}));

const SIDE_CHAT_TITLE = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
vi.mock(import("../state/threads"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const sideChatShellAtom = EffectAtom.make(() => ({
    title: SIDE_CHAT_TITLE,
    lineage: { sideChat: true },
    runtime: null,
  }));
  const emptyShellAtom = EffectAtom.make(null);
  return {
    ...(await original()),
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { readonly threadId: string }) =>
        ref.threadId === "side-chat-1" ? sideChatShellAtom : emptyShellAtom,
    } as never,
  };
});

const BROWSER_SURFACE: RightPanelSurface = {
  id: "browser:tab-1",
  kind: "preview",
  resourceId: "tab-1",
};
const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function panel(
  activeSurface: RightPanelSurface,
  surfaces: RightPanelSurface[] = [BROWSER_SURFACE, DIFF_SURFACE],
  overrides: Partial<RightPanelTabsProps> = {},
) {
  const noop = () => {};
  const props: RightPanelTabsProps = {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: activeSurface.id,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: (
      <div data-testid="surface-content">
        {/* Stands in for ServerBrowserSurface, whose page canvas handles thumb buttons itself. */}
        <canvas data-testid="page-canvas" onMouseUp={(event) => event.preventDefault()} />
        <InputGroup>
          <InputGroupInput aria-label="Address" />
          <InputGroupAddon data-testid="address-addon" align="inline-end" />
        </InputGroup>
      </div>
    ),
  };
  return <RightPanelTabs {...props} {...overrides} />;
}

// Chromium focuses on an uncancelled mousedown and runs history back/forward on an
// uncancelled button 3/4 mouseup.
function releaseThumbButton(
  target: Element,
  button: 3 | 4,
): { focusMoved: boolean; routerMoved: boolean } {
  const focused = document.activeElement;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(down);
  target.dispatchEvent(up);
  return {
    focusMoved: !down.defaultPrevented || document.activeElement !== focused,
    routerMoved: !up.defaultPrevented,
  };
}

const STAYS_PUT = { focusMoved: false, routerMoved: false };

describe("right panel thumb buttons", () => {
  it("go back and forward in the active browser tab instead of the app router", async () => {
    const actions: string[] = [];
    using _subscription = { [Symbol.dispose]: subscribePreviewAction((a) => actions.push(a)) };
    await using screen = await render(panel(BROWSER_SURFACE));
    const tabStrip = screen.container.querySelector("[data-right-panel-tabbar]")!;
    const content = screen.getByTestId("surface-content").element();

    expect(releaseThumbButton(tabStrip, 3)).toEqual(STAYS_PUT);
    expect(releaseThumbButton(content, 4)).toEqual(STAYS_PUT);
    // The address addon focuses its input on press; a thumb press must leave focus alone.
    expect(releaseThumbButton(screen.getByTestId("address-addon").element(), 3)).toEqual(STAYS_PUT);
    expect(actions).toEqual(["back", "forward", "back"]);

    // The page canvas already went back in the tab; the panel must not go back a second time.
    releaseThumbButton(screen.getByTestId("page-canvas").element(), 3);
    expect(actions).toEqual(["back", "forward", "back"]);
  });
});

async function pressModT() {
  const event = new KeyboardEvent("keydown", {
    key: "t",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    document.body.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

function emptyPanel(overrides: Partial<RightPanelTabsProps>) {
  return panel(DIFF_SURFACE, [], {
    open: true,
    activeSurfaceId: null,
    children: null,
    ...overrides,
  });
}

describe("add surface launcher", () => {
  it("moves DOM focus with the highlighted surface before activating it", async () => {
    const onAddTerminal = vi.fn();
    const onAddFiles = vi.fn();
    await using screen = await render(
      emptyPanel({ browserAvailable: false, onAddTerminal, onAddFiles }),
    );
    const launcher = screen.getByRole("group", { name: "Open a surface" });
    const terminal = launcher.getByRole("button", { name: /^Terminal/ });
    const files = launcher.getByRole("button", { name: /^Files/ });
    screen.container.querySelector<HTMLElement>("[data-workspace-focus-default]")!.focus();
    await userEvent.keyboard("{Tab}{Tab}");
    expect(document.activeElement).toBe(terminal.element());
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(files.element());
    await userEvent.keyboard("{Enter}");
    expect(onAddTerminal).not.toHaveBeenCalled();
    expect(onAddFiles).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(terminal.element());
    await userEvent.keyboard(" ");
    expect(onAddTerminal).toHaveBeenCalledTimes(1);
  });

  it("wraps across available actions and keeps disabled buttons in the Tab order", async () => {
    const onAddFiles = vi.fn();
    await using screen = await render(emptyPanel({ terminalAvailable: false, onAddFiles }));
    const launcher = screen.getByRole("group", { name: "Open a surface" });
    const browser = launcher.getByRole("button", { name: /^Browser/ });
    const files = launcher.getByRole("button", { name: /^Files/ });
    const terminal = launcher.getByRole("button", { name: /^Terminal/ });
    const device = launcher.getByRole("button", { name: /^Device/ });
    screen.container.querySelector<HTMLElement>("[data-workspace-focus-default]")!.focus();
    await userEvent.keyboard("f{ArrowUp}");
    expect(onAddFiles).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(device.element());
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(browser.element());
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(files.element());
    await files.hover();
    await browser.hover();
    expect(files.element()).toHaveClass("bg-accent/60");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(terminal.element());
    expect(terminal.element()).toHaveAttribute("aria-disabled", "true");
    expect(files.element()).not.toHaveClass("bg-accent/60");
    await userEvent.keyboard("{Tab}{Tab}");
    expect(files.element()).not.toHaveClass("bg-accent/60");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(files.element());
    expect(files.element()).toHaveClass("bg-accent/60");
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(browser.element());
  });

  it("leaves arrow navigation, Escape and Enter to the browser profile menu", async () => {
    const onAddBrowserInProfile = vi.fn();
    const onAddBrowser = vi.fn();
    await using screen = await render(emptyPanel({ onAddBrowserInProfile, onAddBrowser }));
    const trigger = screen.getByRole("button", { name: "Open browser in a profile" });
    screen.container.querySelector<HTMLElement>("[data-workspace-focus-default]")!.focus();
    await userEvent.keyboard("{Tab}{Tab}");
    expect(document.activeElement).toBe(trigger.element());
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: "Default" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: "Incognito" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onAddBrowserInProfile).toHaveBeenCalledExactlyOnceWith("incognito");
    expect(onAddBrowser).not.toHaveBeenCalled();
  });

  it("keeps menu focus and surface shortcuts working when Mod+T is pressed again while the Add menu is open", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddFiles = vi.fn();
    await using _screen = await render(
      <RightPanelTabs
        {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
        open
        surfaces={[]}
        activeSurfaceId={null}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        onAddFiles={onAddFiles}
      >
        {null}
      </RightPanelTabs>,
    );

    expect(await pressModT()).toBe(true);
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    expect(await pressModT()).toBe(true);
    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      expect(menu.element().contains(document.activeElement)).toBe(true);
    });

    await userEvent.keyboard("f");
    await vi.waitFor(() => {
      expect(onAddFiles).toHaveBeenCalledTimes(1);
    });
    await expect.element(menu).not.toBeInTheDocument();
  });
});

describe("preview file tab context menu", () => {
  it("offers Keep open on preview file tabs and omits it on kept file tabs", async () => {
    showContextMenu.mockReset();
    const previewFile: RightPanelSurface = {
      id: "file:src/preview.ts",
      kind: "file",
      relativePath: "src/preview.ts",
      revealLine: null,
      revealRequestId: 1,
      tabMode: "preview",
    };
    const keptFile: RightPanelSurface = {
      id: "file:src/kept.ts",
      kind: "file",
      relativePath: "src/kept.ts",
      revealLine: null,
      revealRequestId: 2,
    };
    const onKeepFile = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(previewFile).props as RightPanelTabsProps)}
        surfaces={[previewFile, keptFile]}
        activeSurfaceId={previewFile.id}
        onKeepFile={onKeepFile}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("keep-open");
    await act(async () => {
      screen
        .getByRole("button", { name: "preview.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onKeepFile).toHaveBeenCalledWith("src/preview.ts");
    });
    const previewItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(previewItems).toContainEqual({ id: "keep-open", label: "Keep open" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "kept.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const keptItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(keptItems.some((item) => item.id === "keep-open")).toBe(false);
  });
});

describe("side chat tab", () => {
  it("lays a right-to-left title out right to left in its tooltip", async () => {
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    await using screen = await render(panel(sideChat, [sideChat, DIFF_SURFACE]));
    await screen.getByText(SIDE_CHAT_TITLE, { exact: true }).hover();
    await vi.waitFor(() => {
      expect(page.getByText(SIDE_CHAT_TITLE, { exact: true }).all()).toHaveLength(2);
    });
    const tooltipTitle = page.getByText(SIDE_CHAT_TITLE, { exact: true }).last();
    await expect.element(tooltipTitle).toBeVisible();
    expect(tooltipTitle.element().closest("button")).toBeNull();
    expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
  });
});

// regression: #19079
it("closes the tab even when the pointer moves past the drag threshold", async () => {
  const onCloseSurface = vi.fn();
  const onMoveSurfaces = vi.fn();
  await using screen = await render(
    panel(BROWSER_SURFACE, undefined, { onCloseSurface, onMoveSurfaces }),
  );
  const close = screen.getByRole("button", { name: "Close Diff" }).element();
  const pointer = (type: string, clientX: number) =>
    close.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
      }),
    );
  await act(() => {
    pointer("pointerdown", 100);
    pointer("pointermove", 20);
    pointer("pointerup", 20);
    close.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onCloseSurface).toHaveBeenCalledExactlyOnceWith(DIFF_SURFACE);
});

// regression: #67674
it("activates the tab when a stray move interrupts a press that never left it", async () => {
  const onActivate = vi.fn();
  const onMoveSurfaces = vi.fn();
  await using screen = await render(
    panel(BROWSER_SURFACE, undefined, { onActivate, onMoveSurfaces }),
  );
  const tab = screen.getByRole("button", { name: "Diff", exact: true }).element();
  const { x, y } = tab.getBoundingClientRect();
  const pointer = (type: string, clientX: number, clientY: number) =>
    tab.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
        clientY,
      }),
    );
  // macOS fullscreen on a secondary display reports one move offset by that display's position.
  await act(() => pointer("pointerdown", x + 5, y + 5));
  await act(() => pointer("pointermove", x + 245, y + 905));
  await act(() => {
    pointer("pointerup", x + 5, y + 5);
    tab.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onActivate).toHaveBeenCalledOnce();
});

it("reorders the tab when the final move already reports the button released", async () => {
  const onMoveSurfaces = vi.fn();
  await using screen = await render(panel(BROWSER_SURFACE, undefined, { onMoveSurfaces }));
  const tab = screen.getByRole("button", { name: "Diff", exact: true }).element();
  const target = screen.getByRole("button", { name: "Browser", exact: true }).element();
  const { x, y } = tab.getBoundingClientRect();
  const end = target.getBoundingClientRect().x;
  const pointer = (type: string, clientX: number, buttons: number) =>
    act(() => {
      tab.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerType: "mouse",
          buttons,
          clientX,
          clientY: y + 5,
        }),
      );
    });
  await pointer("pointerdown", x + 5, 1);
  await pointer("pointermove", x - 5, 1);
  await pointer("pointermove", x - 15, 1);
  await pointer("pointermove", end, 1);
  await pointer("pointermove", end, 0);
  await pointer("pointerup", end, 0);
  expect(onMoveSurfaces).toHaveBeenCalledExactlyOnceWith([DIFF_SURFACE.id], BROWSER_SURFACE.id);
});
