import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { Bot, FileDiff, Files, Globe2, MessagesSquare, TerminalSquare } from "lucide-react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { getWorkspaceFocusRequestVersion, startWorkspaceFocus } from "../../lib/workspaceFocus";
import { ChatCanvasContext } from "./ChatCanvasContext";
import {
  CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
  CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY,
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  type PanelShortcutAction,
  PanelShortcutsFloatingDock,
  type PanelShortcutId,
} from "./PanelLayoutControls";

function baseProps(overrides: Partial<PanelLayoutControlsProps> = {}): PanelLayoutControlsProps {
  return {
    terminalAvailable: true,
    terminalOpen: false,
    terminalShortcutLabel: null,
    threadPanelOpen: false,
    threadPanelPresentation: "inline",
    threadPanelShortcutLabel: null,
    rightPanelAvailable: true,
    rightPanelOpen: false,
    rightPanelShortcutLabel: null,
    onToggleTerminal: vi.fn(),
    onToggleThreadPanel: vi.fn(),
    onToggleRightPanel: vi.fn(),
    ...overrides,
  };
}

const shortcutIcons: Record<PanelShortcutId, ReactNode> = {
  browser: <Globe2 className="size-4" />,
  terminal: <TerminalSquare className="size-4" />,
  files: <Files className="size-4" />,
  diff: <FileDiff className="size-4" />,
  "pull-request": <Files className="size-4" />,
  "linked-items": <Files className="size-4" />,
  device: <Files className="size-4" />,
  subagents: <Bot className="size-4" />,
  "side-chat": <MessagesSquare className="size-4" />,
};

function shortcutsFixture(
  entries: {
    id: PanelShortcutId;
    label: string;
    shortcut?: string;
    available?: boolean;
    onClick?: () => void;
  }[],
): NonNullable<PanelLayoutControlsProps["shortcuts"]> {
  return entries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    icon: shortcutIcons[entry.id],
    shortcut: entry.shortcut ?? "B",
    available: entry.available ?? true,
    onClick: entry.onClick ?? vi.fn(),
  }));
}

function defaultShortcuts(overrides: { onClick?: (name: string) => void } = {}) {
  const click = (name: string) => () => overrides.onClick?.(name);
  return shortcutsFixture([
    { id: "browser", label: "Browser", shortcut: "B", onClick: click("browser") },
    { id: "terminal", label: "Terminal", shortcut: "T", onClick: click("terminal") },
    { id: "files", label: "Files", shortcut: "F", onClick: click("files") },
    { id: "diff", label: "Diff", shortcut: "D", onClick: click("diff") },
    { id: "subagents", label: "Subagents", shortcut: "A", onClick: click("subagents") },
    { id: "side-chat", label: "Side chat", shortcut: "S", onClick: click("sides") },
  ]);
}

/** A chat column container so the floating dock and compact header fallback answer its container queries. */
function chatColumnContainer(width: string, height = "24rem"): HTMLDivElement {
  const container = document.createElement("div");
  container.className = "@container/chat-column relative";
  Object.assign(container.style, { width, height });
  return container;
}

function readPinnedShortcuts(): unknown {
  const raw = localStorage.getItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

function readAutoHideDock(): unknown {
  const raw = localStorage.getItem(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

/** English labels plus a clean pinned list, restored when the test disposes. */
function prepareTest(): Disposable {
  const previousSettings = getClientSettings();
  const previousPinned = localStorage.getItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
  const previousAutoHide = localStorage.getItem(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  localStorage.removeItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
  localStorage.removeItem(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(previousSettings);
      if (previousPinned === null)
        localStorage.removeItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
      else localStorage.setItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY, previousPinned);
      if (previousAutoHide === null) localStorage.removeItem(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY);
      else localStorage.setItem(CHAT_PANEL_DOCK_AUTO_HIDE_STORAGE_KEY, previousAutoHide);
    },
  };
}

describe("panel shortcuts floating dock and header controls", () => {
  it("pins browser, terminal and side chat as one-click tools by default", async () => {
    using _prepare = prepareTest();
    const clicked: string[] = [];
    const shortcuts = defaultShortcuts({ onClick: (name) => clicked.push(name) });
    await using screen = await render(<PanelShortcutsFloatingDock shortcuts={shortcuts} />, {
      container: chatColumnContainer("40rem"),
    });

    await expect.element(screen.getByRole("button", { name: "Browser" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Terminal" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Side chat" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Files" })).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Browser" }).click();
    expect(clicked).toEqual(["browser"]);
  });

  it("lists every tool in the overflow menu and closes it after a tool runs", async () => {
    using _prepare = prepareTest();
    const clicked: string[] = [];
    const shortcuts = defaultShortcuts({ onClick: (name) => clicked.push(name) });
    await using screen = await render(<PanelShortcutsFloatingDock shortcuts={shortcuts} />, {
      container: chatColumnContainer("40rem"),
    });

    const trigger = screen.getByRole("button", { name: "More panel tools" });
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    await trigger.click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    for (const label of ["Browser", "Terminal", "Files", "Diff", "Subagents", "Side chat"]) {
      await expect
        .element(page.getByRole("menuitem", { name: new RegExp(`^${label}`) }))
        .toBeVisible();
    }

    await page.getByRole("menuitem", { name: /^Files/ }).click();
    expect(clicked).toEqual(["files"]);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    await trigger.click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    // The popup takes focus on open, and the single-key handler lives on it.
    await vi.waitFor(() => {
      expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    });
    await userEvent.keyboard("d");
    expect(clicked).toEqual(["files", "diff"]);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  });

  it("ignores a held shortcut key while the menu is open", async () => {
    using _prepare = prepareTest();
    const clicked: string[] = [];
    const shortcuts = defaultShortcuts({ onClick: (name) => clicked.push(name) });
    await using screen = await render(<PanelShortcutsFloatingDock shortcuts={shortcuts} />, {
      container: chatColumnContainer("40rem"),
    });

    await screen.getByRole("button", { name: "More panel tools" }).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    const menu = page.getByRole("menu").element();
    await act(() => {
      menu.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "d",
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(clicked).toEqual([]);
    await expect.element(page.getByRole("menu")).toBeVisible();
  });

  it("pins and unpins tools from the menu and remembers the choice", async () => {
    using _prepare = prepareTest();
    await using screen = await render(
      <PanelShortcutsFloatingDock shortcuts={defaultShortcuts()} />,
      {
        container: chatColumnContainer("40rem"),
      },
    );

    await screen.getByRole("button", { name: "More panel tools" }).click();

    await page.getByRole("button", { name: "Unpin Browser" }).click();
    expect(readPinnedShortcuts()).toEqual(["terminal", "side-chat"]);
    await expect.element(screen.getByRole("button", { name: "Browser" })).not.toBeInTheDocument();
    // The pin button keeps the menu open for another change.
    await expect.element(page.getByRole("menu")).toBeVisible();

    await page.getByRole("button", { name: "Pin Files" }).click();
    expect(readPinnedShortcuts()).toEqual(["terminal", "side-chat", "files"]);
    await expect.element(screen.getByRole("button", { name: "Files" })).toBeVisible();
  });

  it("keeps a pinned tool out of the dock when the session does not offer it", async () => {
    using _prepare = prepareTest();
    localStorage.setItem(
      CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
      JSON.stringify(["browser", "side-chat"]),
    );
    await using screen = await render(
      <PanelShortcutsFloatingDock
        shortcuts={shortcutsFixture([{ id: "browser", label: "Browser", shortcut: "B" }])}
      />,
      { container: chatColumnContainer("40rem") },
    );

    await expect.element(screen.getByRole("button", { name: "Browser" })).toBeVisible();
    expect(readPinnedShortcuts()).toEqual(["browser", "side-chat"]);
  });

  it("keeps the split panel's top bar free of chat shortcuts", async () => {
    using _prepare = prepareTest();
    await using screen = await render(
      <PanelLayoutControls
        {...baseProps()}
        shortcuts={undefined}
        showThreadPanelControl={false}
        showTerminalControl={false}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "More panel tools" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Browser" })).not.toBeInTheDocument();
  });

  it("floats pinned panel tools on the right edge on wide columns and keeps only split controls in the header", async () => {
    using _prepare = prepareTest();
    const clicked: string[] = [];
    const shortcuts = defaultShortcuts({ onClick: (name) => clicked.push(name) }).map((item) =>
      item.id === "browser" ? { ...item, active: true } : item,
    );

    await using screen = await render(
      <div>
        <div className="flex justify-end">
          <PanelLayoutControls
            {...baseProps({ shortcuts, rightPanelOpen: true })}
            showTerminalControl={false}
          />
        </div>
        <PanelShortcutsFloatingDock shortcuts={shortcuts} />
      </div>,
      { container: chatColumnContainer("40rem") },
    );

    const dock = screen.container.querySelector<HTMLElement>("[data-panel-shortcuts-dock]");
    expect(dock).not.toBeNull();
    expect(getComputedStyle(dock!).display).toBe("flex");
    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Toggle thread details panel" }))
      .toBeVisible();

    const browser = screen.getByRole("button", { name: "Browser" });
    await expect.element(browser).toBeVisible();
    await expect.element(browser).toHaveAttribute("aria-pressed", "true");
    await browser.click();
    expect(clicked).toEqual(["browser"]);

    // Compact header overflow stays hidden while the wide floating dock is visible.
    const headerControls = screen.container.querySelector<HTMLElement>(
      "[data-panel-layout-controls]",
    );
    const compactTrigger = headerControls?.querySelector<HTMLElement>(
      'button[aria-label="More panel tools"]',
    );
    expect(compactTrigger).not.toBeNull();
    expect(getComputedStyle(compactTrigger!.parentElement!).display).toBe("none");
  });

  it("marks active pinned shortcuts as pressed and keeps pin icon highlighted only while pinned", async () => {
    using _prepare = prepareTest();
    const shortcuts = defaultShortcuts().map((item) =>
      item.id === "browser" ? { ...item, active: true } : item,
    );
    await using screen = await render(<PanelShortcutsFloatingDock shortcuts={shortcuts} />, {
      container: chatColumnContainer("40rem"),
    });

    await expect
      .element(screen.getByRole("button", { name: "Browser" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "Terminal" }))
      .toHaveAttribute("aria-pressed", "false");

    await screen.getByRole("button", { name: "More panel tools" }).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    const unpinIcon = page
      .getByRole("button", { name: "Unpin Browser" })
      .element()
      .querySelector("svg");
    const pinIcon = page.getByRole("button", { name: "Pin Files" }).element().querySelector("svg");
    expect(unpinIcon?.getAttribute("class")).toContain("text-primary");
    expect(pinIcon?.getAttribute("class")).not.toContain("text-primary");
  });

  it("falls back to the compact header overflow menu when the chat column is narrow", async () => {
    using _prepare = prepareTest();
    const shortcuts = defaultShortcuts();

    await using screen = await render(
      <div>
        <div className="flex justify-end">
          <PanelLayoutControls {...baseProps({ shortcuts })} showTerminalControl={false} />
        </div>
        <PanelShortcutsFloatingDock shortcuts={shortcuts} />
      </div>,
      { container: chatColumnContainer("22rem") },
    );

    const dock = screen.container.querySelector<HTMLElement>("[data-panel-shortcuts-dock]");
    expect(dock).not.toBeNull();
    expect(getComputedStyle(dock!).display).toBe("none");

    const headerControls = screen.container.querySelector<HTMLElement>(
      "[data-panel-layout-controls]",
    );
    const compactTrigger = headerControls?.querySelector<HTMLElement>(
      'button[aria-label="More panel tools"]',
    );
    expect(compactTrigger).not.toBeNull();
    expect(getComputedStyle(compactTrigger!.parentElement!).display).toBe("flex");
  });

  it("tracks late-mounted and resizing inline details cards along the right edge before shifting left", async () => {
    using _prepare = prepareTest();
    const shortcuts = defaultShortcuts();

    function Harness({
      detailsHeight,
      detailsTop = 12,
      activeShortcuts = shortcuts,
    }: {
      readonly detailsHeight: number | null;
      readonly detailsTop?: number;
      readonly activeShortcuts?: readonly PanelShortcutAction[];
    }) {
      const detailsPlacement = {
        x: 608,
        right: 12,
        width: 280,
        y: detailsTop,
        height: 600 - detailsTop - 12,
      } as const;
      const canvasContextValue = {
        container: { width: 900, height: 600 },
        lane: { padding: 48, minChatWidth: 640 },
        layout: {} as never,
        previewKey: null,
        measureDetailsCard: vi.fn(),
        detailsCardTopInset: detailsTop - 12,
        preferredDetailsCard: detailsPlacement,
        detailsCardPlacement: detailsPlacement,
      };
      return (
        <ChatCanvasContext value={canvasContextValue}>
          <div data-chat-canvas className="relative" style={{ width: "900px", height: "600px" }}>
            <PanelShortcutsFloatingDock shortcuts={activeShortcuts} inlineDetailsPanelOpen />
            {detailsHeight !== null ? (
              <aside
                data-thread-details-panel="inline"
                style={{
                  position: "absolute",
                  top: `${detailsTop}px`,
                  right: "12px",
                  width: "280px",
                  height: `${detailsHeight}px`,
                }}
              />
            ) : null}
          </div>
        </ChatCanvasContext>
      );
    }

    await using screen = await render(<Harness detailsHeight={null} activeShortcuts={[]} />, {
      container: chatColumnContainer("900px", "600px"),
    });

    // Populate shortcuts and mount the inline details card after the initial empty render.
    await screen.rerender(<Harness detailsHeight={260} activeShortcuts={shortcuts} />);
    const dock = screen.container.querySelector<HTMLElement>("[data-panel-shortcuts-dock]")!;
    await vi.waitFor(() => {
      expect(Number.parseInt(dock.style.top, 10)).toBeGreaterThanOrEqual(284);
      expect(dock.style.right).toBe("");
    });

    // Shifting detailsPlacement.y down (e.g. opening Cmd+F thread find) pushes the dock down too.
    await screen.rerender(<Harness detailsHeight={260} detailsTop={56} />);
    await vi.waitFor(() => {
      expect(Number.parseInt(dock.style.top, 10)).toBeGreaterThanOrEqual(328);
      expect(dock.style.right).toBe("");
    });

    // Expanding the details card keeps pushing the dock cleanly below it along the right edge.
    await screen.rerender(<Harness detailsHeight={350} detailsTop={12} />);
    await vi.waitFor(() => {
      expect(Number.parseInt(dock.style.top, 10)).toBeGreaterThanOrEqual(374);
      expect(dock.style.right).toBe("");
    });

    // When the details card fills the canvas height, the dock shifts left of the card.
    await screen.rerender(<Harness detailsHeight={540} detailsTop={12} />);
    await vi.waitFor(() => {
      expect(dock.style.top).toBe("");
      expect(dock.style.right).toBe("304px");
    });
  });

  it("stays visible by default, auto-hides when enabled in the menu, and reveals on pointer proximity", async () => {
    using _prepare = prepareTest();
    const shortcuts = defaultShortcuts();
    await using screen = await render(
      <div data-chat-canvas className="relative h-full w-full">
        <div className="messages-timeline-scroll h-full w-full">
          <div data-testid="timeline-content" className="h-24 w-full" />
        </div>
        <PanelShortcutsFloatingDock shortcuts={shortcuts} />
      </div>,
      { container: chatColumnContainer("44rem", "28rem") },
    );

    const canvas = screen.container.querySelector<HTMLElement>("[data-chat-canvas]")!;
    const timelineContent = screen.getByTestId("timeline-content").element();
    const dock = screen.container.querySelector<HTMLElement>("[data-panel-shortcuts-dock]")!;
    expect(dock.dataset.dockVisibility).toBe("always");
    expect(dock.dataset.dockRevealed).toBe("true");
    expect(getComputedStyle(dock).willChange).toBe("transform");
    expect(screen.container.querySelector("[data-panel-shortcuts-handle]")).not.toBeInTheDocument();
    // Always-visible dock leaves a clean visual gap from the timeline content.
    expect(
      dock.getBoundingClientRect().left - timelineContent.getBoundingClientRect().right,
    ).toBeGreaterThanOrEqual(12);

    // Enable auto-hide from the session overflow menu.
    await screen.getByRole("button", { name: "More panel tools" }).click();
    const autoHideToggle = page.getByRole("menuitemcheckbox", { name: "Auto-hide toolbar" });
    await expect.element(autoHideToggle).toHaveAttribute("aria-checked", "false");
    await autoHideToggle.click();
    expect(readAutoHideDock()).toBe(true);
    expect(dock.dataset.dockVisibility).toBe("auto-hide");
    // Keeps the dock open while the menu itself is open.
    expect(dock.dataset.dockRevealed).toBe("true");

    // Closing the menu by clicking outside and moving pointer away hides the dock and shows the edge handle.
    await userEvent.click(timelineContent, { force: true });
    await act(() => {
      dock.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    });
    await vi.waitFor(() => {
      expect(dock.dataset.dockRevealed).toBe("false");
    });
    await expect.element(screen.getByRole("button", { name: "Show panel tools" })).toBeVisible();

    // Approaching the right edge near the dock reveals it again.
    const canvasRect = canvas.getBoundingClientRect();
    const dockRect = dock.getBoundingClientRect();
    const midY = (dockRect.top + dockRect.bottom) / 2;
    await act(() => {
      canvas.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerType: "mouse",
          clientX: canvasRect.right - 20,
          clientY: midY,
          bubbles: true,
        }),
      );
    });
    await vi.waitFor(() => {
      expect(dock.dataset.dockRevealed).toBe("true");
    });

    // Clicking a tool button with the mouse must not pin the dock open after moving away.
    await screen.getByRole("button", { name: "Browser" }).click();
    await userEvent.hover(timelineContent, { position: { x: 40, y: 40 } });
    await vi.waitFor(() => {
      expect(dock.dataset.dockRevealed).toBe("false");
    });

    // Tapping the edge handle (touch/click fallback) reveals the dock until an outside tap.
    const handle = screen.container.querySelector<HTMLButtonElement>(
      "[data-panel-shortcuts-handle]",
    )!;
    await act(() => {
      handle.click();
    });
    await vi.waitFor(() => {
      expect(dock.dataset.dockRevealed).toBe("true");
    });
    await act(() => {
      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }),
      );
    });
    await vi.waitFor(() => {
      expect(dock.dataset.dockRevealed).toBe("false");
    });
  });

  it("keeps wide timelines centered with the composer while clearing the dock in full width", async () => {
    using _prepare = prepareTest();
    const previousChatWidth = document.documentElement.getAttribute("data-chat-width");
    using _restoreChatWidth = {
      [Symbol.dispose]() {
        if (previousChatWidth === null) document.documentElement.removeAttribute("data-chat-width");
        else document.documentElement.setAttribute("data-chat-width", previousChatWidth);
      },
    };
    const shortcuts = defaultShortcuts();
    await using screen = await render(
      <div data-chat-canvas className="relative flex h-full w-full flex-col">
        <div className="messages-timeline-scroll flex-1">
          <div data-testid="timeline-lane" className="chat-content-lane h-24" />
        </div>
        <div className="chat-composer-lane w-full">
          <div data-testid="composer-lane" className="chat-content-lane h-12" />
        </div>
        <PanelShortcutsFloatingDock shortcuts={shortcuts} />
      </div>,
      { container: chatColumnContainer("1200px", "28rem") },
    );

    const timelineLane = screen.getByTestId("timeline-lane").element();
    const composerLane = screen.getByTestId("composer-lane").element();
    const dock = screen.container.querySelector<HTMLElement>("[data-panel-shortcuts-dock]")!;
    // Comfortable width already clears the dock, so timeline and composer stay aligned at full-width center.
    expect(timelineLane.getBoundingClientRect().left).toBeCloseTo(
      composerLane.getBoundingClientRect().left,
      1,
    );
    expect(timelineLane.getBoundingClientRect().right).toBeCloseTo(
      composerLane.getBoundingClientRect().right,
      1,
    );

    // Full width still reserves dock clearance on the timeline's right edge.
    document.documentElement.setAttribute("data-chat-width", "full");
    expect(
      dock.getBoundingClientRect().left - timelineLane.getBoundingClientRect().right,
    ).toBeGreaterThanOrEqual(12);
  });

  it("supports pinning and triggering the subagents shortcut", async () => {
    using _prepare = prepareTest();
    const clicked: string[] = [];
    const shortcuts = defaultShortcuts({ onClick: (name) => clicked.push(name) });
    await using screen = await render(<PanelShortcutsFloatingDock shortcuts={shortcuts} />, {
      container: chatColumnContainer("44rem"),
    });

    await screen.getByRole("button", { name: "More panel tools" }).click();
    await page.getByRole("button", { name: "Pin Subagents" }).click();
    expect(readPinnedShortcuts()).toEqual(["browser", "terminal", "side-chat", "subagents"]);

    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Subagents" }).click();
    expect(clicked).toEqual(["subagents"]);
  });
});

function Workspace() {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <div data-workspace-area="composer">
        <input aria-label="Message main thread" />
      </div>
      <PanelLayoutControls
        showThreadPanelControl={false}
        showTerminalControl={false}
        terminalAvailable={false}
        terminalOpen={false}
        terminalShortcutLabel={null}
        threadPanelOpen={false}
        threadPanelPresentation="inline"
        threadPanelShortcutLabel={null}
        rightPanelAvailable
        rightPanelOpen={open}
        rightPanelShortcutLabel={null}
        onToggleTerminal={() => {}}
        onToggleThreadPanel={() => {}}
        onToggleRightPanel={() => setOpen((value) => !value)}
      />
      {open ? (
        <div data-workspace-area="panel">
          <input aria-label="Message side chat" />
        </div>
      ) : null}
    </div>
  );
}

describe("PanelLayoutControls right panel toggle", () => {
  it("focuses the chat composer when a click closes the panel from inside it", async () => {
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    await using screen = await render(<Workspace />);
    await userEvent.click(screen.getByRole("textbox", { name: "Message side chat" }));

    await userEvent.click(screen.getByRole("button", { name: "Toggle right panel" }));

    await expect
      .element(screen.getByRole("textbox", { name: "Message main thread" }))
      .toHaveFocus();
  });

  it("keeps focus on the toggle when a keyboard close follows a press released off it", async () => {
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    await using screen = await render(<Workspace />);
    const toggle = screen.getByRole("button", { name: "Toggle right panel" });
    await userEvent.click(screen.getByRole("textbox", { name: "Message side chat" }));
    await act(() =>
      toggle.element().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    );
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(toggle).toHaveFocus();

    const focusRequests = getWorkspaceFocusRequestVersion();

    await userEvent.keyboard("{Enter}");

    await expect
      .element(screen.getByRole("textbox", { name: "Message side chat" }))
      .not.toBeInTheDocument();
    expect(getWorkspaceFocusRequestVersion()).toBe(focusRequests);
    await expect.element(toggle).toHaveFocus();
  });
});
