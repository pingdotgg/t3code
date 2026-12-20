import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { FileDiff, Files, Globe2, MessagesSquare, TerminalSquare } from "lucide-react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { getWorkspaceFocusRequestVersion, startWorkspaceFocus } from "../../lib/workspaceFocus";
import { ChatCanvasContext } from "./ChatCanvasContext";
import {
  CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY,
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

/** English labels plus a clean pinned list, restored when the test disposes. */
function prepareTest(): Disposable {
  const previousSettings = getClientSettings();
  const previousPinned = localStorage.getItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  localStorage.removeItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      __setClientSettingsForTests(previousSettings);
      if (previousPinned === null)
        localStorage.removeItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY);
      else localStorage.setItem(CHAT_HEADER_PINNED_SHORTCUTS_STORAGE_KEY, previousPinned);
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
    for (const label of ["Browser", "Terminal", "Files", "Diff", "Side chat"]) {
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
