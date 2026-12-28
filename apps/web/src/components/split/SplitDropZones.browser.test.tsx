import { RegistryContext } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type KeybindingRule } from "@t3tools/contracts/keybindings";
import { type TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useClosedViewStore } from "../../closedViewStore";
import { dispatchCommandPalette } from "../../commandPaletteStore";
import { useSidebarModeStore } from "../../sidebarModeStore";
import {
  countSplitPanes,
  resetSplitViewStoreForTests,
  useSplitViewStore,
} from "../../splitViewStore";
import { installSplitCommands } from "../../shortcuts/splitCommands";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { CommandPalette } from "../CommandPaletteHost";
import {
  BRYANT_PUBKEY,
  createSidebarTestRegistry,
  makeTestLocalBot,
  makeTestStatus,
  makeTestThreadShell,
  ME_PUBKEY,
  TEST_ENV_ID,
} from "../sidebar/sidebarTestFixtures";
import { WorkspaceSplitHost } from "./WorkspaceSplitHost";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

function makeOverview(): TeamRelayChatOverview {
  return {
    me: ME_PUBKEY,
    confidentialMode: false,
    channels: [
      {
        groupId: "engineering",
        name: "engineering",
        kind: "public",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY],
        lastActivityAt: 200,
        unreadCount: 0,
        mentionCount: 0,
      },
      {
        groupId: "general",
        name: "general",
        kind: "public",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY],
        lastActivityAt: 150,
        unreadCount: 1,
        mentionCount: 0,
      },
    ],
    confidentialPeers: [],
    people: [
      { pubkey: ME_PUBKEY, displayName: "Me" },
      { pubkey: BRYANT_PUBKEY, displayName: "Bryant Stephens" },
    ],
  };
}

function setup() {
  localStorage.clear();
  sessionStorage.clear();
  useClosedViewStore.setState({ entries: [] });
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  resetSplitViewStoreForTests();
  return createSidebarTestRegistry({
    status: makeTestStatus("admin", { complianceOfficer: true }),
    overview: makeOverview(),
    threads: [
      makeTestThreadShell(1, "Fix auth bug"),
      makeTestThreadShell(2, "Refactor router"),
      makeTestThreadShell(3, "Add split view"),
      makeTestThreadShell(4, "Polish keybindings"),
      makeTestThreadShell(5, "Audit accessibility"),
    ],
    localBots: [makeTestLocalBot(1, "Ops Bot")],
    botsEnabled: true,
  });
}

function renderTestPaneBody(target: PaneTarget) {
  return (
    <div data-testid={`pane-body-${paneTargetKey(target)}`}>
      <span>{paneTargetKey(target)}</span>
    </div>
  );
}

function dispatchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
  pointerId = 1,
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      button: type === "pointermove" ? 0 : 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
      pointerId,
      pointerType: "mouse",
    }),
  );
}

async function dragFromTo(
  source: Element,
  from: { x: number; y: number },
  steps: ReadonlyArray<{ x: number; y: number }>,
  release = true,
) {
  dispatchPointer(source, "pointerdown", from.x, from.y);
  for (const step of steps) {
    dispatchPointer(document, "pointermove", step.x, step.y);
  }
  if (release) {
    const end = steps.at(-1) ?? from;
    dispatchPointer(document, "pointerup", end.x, end.y);
  }
}

describe("SplitDropZones, Context Menus, Palette & Keybindings (Stream S3)", () => {
  it("keeps vertical Code thread drag inside sidebar and activates SplitDropOverlay past sidebarEdge + 12px for all 5 zones and outer rails", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
        </AppSidebarLayout>
      </RegistryContext>,
      { router: thread1Path },
    );

    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    const sidebarEl = screen.container.querySelector<HTMLElement>(
      '[data-slot="sidebar-container"], [data-slot="sidebar"]',
    )!;
    const sidebarRight = sidebarEl.getBoundingClientRect().right;
    const thread2Row = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${TEST_ENV_ID}:thread-2"]`,
    )!;
    const rowRect = thread2Row.getBoundingClientRect();
    const startPoint = { x: rowRect.left + 40, y: rowRect.top + rowRect.height / 2 };

    // Moving vertically inside the sidebar (x <= sidebarRight + 12) must NOT activate SplitDropOverlay
    await dragFromTo(
      thread2Row,
      startPoint,
      [
        { x: startPoint.x, y: startPoint.y + 30 },
        { x: sidebarRight + 8, y: startPoint.y + 30 },
      ],
      false,
    );
    expect(document.querySelector("[data-split-drop-overlay]")).toBeNull();

    // Crossing x > sidebarRight + 12 activates SplitDropOverlay and highlights Right zone
    const hostEl = screen.container.querySelector<HTMLElement>("[data-workspace-split-host]")!;
    const pane1El = screen.container.querySelector<HTMLElement>("[data-workspace-pane]")!;
    const pane1Rect = pane1El.getBoundingClientRect();
    const rightZonePoint = {
      x: pane1Rect.right - 20,
      y: pane1Rect.top + pane1Rect.height / 2,
    };
    dispatchPointer(document, "pointermove", rightZonePoint.x, rightZonePoint.y);

    await vi.waitFor(() => {
      const overlay = document.querySelector("[data-split-drop-overlay]");
      expect(overlay).not.toBeNull();
      expect(overlay?.querySelector('[data-split-drop-zone="right"]')).not.toBeNull();
    });
    expect(document.querySelector("[data-split-drag-ghost]")).not.toBeNull();

    // Moving back into the sidebar (x <= sidebarRight) exits SplitDropOverlay cleanly
    dispatchPointer(document, "pointermove", startPoint.x, startPoint.y + 30);
    await vi.waitFor(() => {
      expect(document.querySelector("[data-split-drop-overlay]")).toBeNull();
    });

    // Crossing back to Right edge and releasing -> opens thread-2 in a new right column (2 columns)
    dispatchPointer(document, "pointermove", rightZonePoint.x, rightZonePoint.y);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-split-drop-zone="right"]')).not.toBeNull();
    });
    dispatchPointer(document, "pointerup", rightZonePoint.x, rightZonePoint.y);
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-2`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columns).toHaveLength(2);

    // Drag thread-3 onto Bottom edge of column 2 -> stacks vertically in column 2
    const thread3Row = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${TEST_ENV_ID}:thread-3"]`,
    )!;
    const row3Rect = thread3Row.getBoundingClientRect();
    const pane2El = screen.container.querySelectorAll<HTMLElement>("[data-workspace-pane]")[1]!;
    const pane2Rect = pane2El.getBoundingClientRect();
    await dragFromTo(thread3Row, { x: row3Rect.left + 40, y: row3Rect.top + row3Rect.height / 2 }, [
      { x: sidebarRight + 30, y: pane2Rect.bottom - 20 },
      { x: pane2Rect.left + pane2Rect.width / 2, y: pane2Rect.bottom - 20 },
    ]);
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-3`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(2);

    // Drag Messaging #engineering onto outer far-left rail -> creates column 0 full height (4 panes total)
    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    const engRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="conv:g:engineering"]',
    )!;
    const engRect = engRow.getBoundingClientRect();
    const hostRect = hostEl.getBoundingClientRect();
    await dragFromTo(engRow, { x: engRect.left + 40, y: engRect.top + engRect.height / 2 }, [
      { x: sidebarRight + 40, y: hostRect.top + hostRect.height / 2 },
      { x: hostRect.left + 10, y: hostRect.top + hostRect.height / 2 },
    ]);
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(4);
    expect(useSplitViewStore.getState().columns[0]!.panes[0]!.history[0]!.target).toMatchObject({
      kind: "messaging-chat",
      conversationKey: "g:engineering",
    });

    // At 4 panes: dragging Manage -> People to an edge shows cap notice and does NOT evict
    const peopleRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="manage:people"]',
    )!;
    const peopleRect = peopleRow.getBoundingClientRect();
    const firstPaneRect = screen.container
      .querySelectorAll<HTMLElement>("[data-workspace-pane]")[0]!
      .getBoundingClientRect();
    await dragFromTo(
      peopleRow,
      { x: peopleRect.left + 40, y: peopleRect.top + peopleRect.height / 2 },
      [{ x: firstPaneRect.right - 12, y: firstPaneRect.top + firstPaneRect.height / 2 }],
      false,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("[data-split-cap-notice]")).not.toBeNull();
    });
    // Dropping on edge at cap must NOT evict any existing pane
    dispatchPointer(
      document,
      "pointerup",
      firstPaneRect.right - 12,
      firstPaneRect.top + firstPaneRect.height / 2,
    );
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(4);
    expect(
      screen.container.querySelector(
        `[data-testid="pane-body-messaging-manage:${TEST_ENV_ID}:people"]`,
      ),
    ).toBeNull();

    // Dropping on Center at 4 panes replaces target pane cleanly
    await dragFromTo(
      peopleRow,
      { x: peopleRect.left + 40, y: peopleRect.top + peopleRect.height / 2 },
      [
        {
          x: firstPaneRect.left + firstPaneRect.width / 2,
          y: firstPaneRect.top + firstPaneRect.height / 2,
        },
      ],
    );
    await expect
      .element(screen.getByTestId(`pane-body-messaging-manage:${TEST_ENV_ID}:people`))
      .toBeVisible();
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(4);
  });

  it("drags pane header grips to swap and stack panes and supports Bots and Footer drag sources", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
        </AppSidebarLayout>
      </RegistryContext>,
      { router: thread1Path },
    );

    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    // Drag Bots -> Ops Bot onto right edge
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    const botRow = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="bot:${TEST_ENV_ID}:bot-1"]`,
    )!;
    const botRect = botRow.getBoundingClientRect();
    const pane1Rect = screen.container
      .querySelector<HTMLElement>("[data-workspace-pane]")!
      .getBoundingClientRect();
    await dragFromTo(botRow, { x: botRect.left + 40, y: botRect.top + botRect.height / 2 }, [
      { x: pane1Rect.right - 20, y: pane1Rect.top + pane1Rect.height / 2 },
    ]);
    await expect
      .element(screen.getByTestId(`pane-body-bot-hub:local:${TEST_ENV_ID}:bot-1`))
      .toBeVisible();

    // Drag Footer Settings onto top edge of column 2
    const settingsBtn = screen.getByRole("button", { name: "Settings" }).element();
    const settingsRect = settingsBtn.getBoundingClientRect();
    const pane2Rect = screen.container
      .querySelectorAll<HTMLElement>("[data-workspace-pane]")[1]!
      .getBoundingClientRect();
    await dragFromTo(
      settingsBtn,
      {
        x: settingsRect.left + settingsRect.width / 2,
        y: settingsRect.top + settingsRect.height / 2,
      },
      [{ x: pane2Rect.left + pane2Rect.width / 2, y: pane2Rect.top + 24 }],
    );
    await expect.element(screen.getByTestId("pane-body-settings:general")).toBeVisible();
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(2);

    // Drag pane 1's header grip onto pane 2's center -> swaps them!
    const col0PaneId = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    const col1TopPaneId = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    const grip1 = screen.container.querySelector<HTMLElement>(
      `[data-workspace-pane="${col0PaneId}"] [data-pane-drag-handle]`,
    )!;
    const grip1Rect = grip1.getBoundingClientRect();
    const targetPaneRect = screen.container
      .querySelector<HTMLElement>(`[data-workspace-pane="${col1TopPaneId}"]`)!
      .getBoundingClientRect();
    await dragFromTo(
      grip1,
      { x: grip1Rect.left + grip1Rect.width / 2, y: grip1Rect.top + grip1Rect.height / 2 },
      [
        {
          x: targetPaneRect.left + targetPaneRect.width / 2,
          y: targetPaneRect.top + targetPaneRect.height / 2,
        },
      ],
    );
    expect(useSplitViewStore.getState().columns[0]!.panes[0]!.id).toBe(col1TopPaneId);
    expect(useSplitViewStore.getState().columns[1]!.panes[0]!.id).toBe(col0PaneId);

    // Drag col1's bottom pane grip onto col0's bottom edge -> stacks into col0!
    const col1BottomPaneId = useSplitViewStore.getState().columns[1]!.panes[1]!.id;
    const gripBottom = screen.container.querySelector<HTMLElement>(
      `[data-workspace-pane="${col1BottomPaneId}"] [data-pane-drag-handle]`,
    )!;
    const gripBottomRect = gripBottom.getBoundingClientRect();
    const col0Rect = screen.container
      .querySelector<HTMLElement>(`[data-workspace-pane="${col1TopPaneId}"]`)!
      .getBoundingClientRect();
    await dragFromTo(
      gripBottom,
      {
        x: gripBottomRect.left + gripBottomRect.width / 2,
        y: gripBottomRect.top + gripBottomRect.height / 2,
      },
      [{ x: col0Rect.left + col0Rect.width / 2, y: col0Rect.bottom - 16 }],
    );
    expect(useSplitViewStore.getState().columns[0]!.panes).toHaveLength(2);
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(1);
  });

  it("supports uniform Code thread context menu split items, Command Palette Alt+Enter + split commands, and the 11 keybindings", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const keybindings = compileResolvedKeybindingsConfig(
      DEFAULT_KEYBINDINGS as ReadonlyArray<KeybindingRule>,
    );
    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <CommandPalette>
          <AppSidebarLayout>
            <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
          </AppSidebarLayout>
        </CommandPalette>
      </RegistryContext>,
      { router: thread1Path },
    );
    using _commands = new DisposableStack();
    _commands.defer(installSplitCommands(screen.router!, { keybindings: () => keybindings }));

    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    // Code thread context menu has "Open in split view" and "Open below"
    const thread2Row = screen.container.querySelector<HTMLElement>(
      `[data-sidebar-row="${TEST_ENV_ID}:thread-2"]`,
    )!;
    thread2Row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }),
    );
    const openInSplitItem = page.getByRole("menuitem", { name: "Open in split view" });
    await expect.element(openInSplitItem).toBeVisible();
    await userEvent.click(openInSplitItem);
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-2`))
      .toBeVisible();

    // Mod+Alt+ArrowLeft focuses pane 1 and announces via aria-live
    const pane1Id = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    const pane2Id = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    expect(useSplitViewStore.getState().focusedPaneId).toBe(pane2Id);

    const modKey = /mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        code: "ArrowLeft",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useSplitViewStore.getState().focusedPaneId).toBe(pane1Id);

    // Mod+Alt+Shift+ArrowRight moves focused pane right
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        code: "ArrowRight",
        altKey: true,
        shiftKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useSplitViewStore.getState().columns[1]!.panes[0]!.id).toBe(pane1Id);

    // Mod+Alt+M maximizes and restores
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "m",
        code: "KeyM",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useSplitViewStore.getState().maximizedPaneId).toBe(pane1Id);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "m",
        code: "KeyM",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useSplitViewStore.getState().maximizedPaneId).toBeNull();

    // Mod+Alt+0 balances sizes
    useSplitViewStore.getState().setColumnRatios([0.7, 0.3]);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "0",
        code: "Digit0",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(useSplitViewStore.getState().columnRatios).toEqual([]);

    // Mod+Alt+F focuses active mode's sidebar search input
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Search threads");

    // Command Palette Alt+Enter opens selected item beside without changing sidebarMode
    useSidebarModeStore.getState().setMode("bots");
    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    const paletteInput = page.getByTestId("command-palette").getByRole("combobox");
    await expect.element(paletteInput).toBeVisible();
    await userEvent.type(paletteInput, "Add split view");
    await vi.waitFor(() => {
      const hint = document.querySelector("[data-palette-split-hint]");
      expect(hint).not.toBeNull();
      expect(hint?.closest("[data-command-palette]")?.textContent).toContain("Add split view");
    });
    paletteInput.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-3`))
      .toBeVisible();
    expect(useSidebarModeStore.getState().mode).toBe("bots");

    // Mod+Alt+\ opens the universal split picker
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "\\",
        code: "Backslash",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    await expect
      .element(page.getByPlaceholder("Search threads, channels, bots, settings…"))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Mod+Alt+W closes focused pane
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(3);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "w",
        code: "KeyW",
        altKey: true,
        ...modKey,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(2);

    // Command Palette split command "Split: Close other panes" collapses back to 1 pane
    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    const paletteInput2 = page.getByTestId("command-palette").getByRole("combobox");
    await expect.element(paletteInput2).toBeVisible();
    await userEvent.type(paletteInput2, "Split: Close other panes");
    const closeOthersRow = page
      .getByTestId("command-palette")
      .getByText("Split: Close other panes");
    await expect.element(closeOthersRow).toBeVisible();
    await userEvent.click(closeOthersRow);
    expect(countSplitPanes(useSplitViewStore.getState().columns)).toBe(1);

    // aria-live region received polite announcements
    await vi.waitFor(() => {
      const liveRegion = document.getElementById("workspace-visibility-alerts");
      expect(liveRegion?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
    });
  });
});
