import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useClosedViewStore } from "../../closedViewStore";
import {
  BRYANT_PUBKEY,
  createSidebarTestRegistry,
  makeTestLocalBot,
  makeTestStatus,
  makeTestThreadShell,
  ME_PUBKEY,
  TEST_ENV_ID,
} from "../sidebar/sidebarTestFixtures";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
import { activateSidebarMode, useSidebarModeStore } from "../../sidebarModeStore";
import {
  configureSplitViewPersistence,
  migrateV1SplitViewStorage,
  resetSplitViewStoreForTests,
  useSplitViewStore,
} from "../../splitViewStore";
import { WorkspaceSplitHost } from "./WorkspaceSplitHost";
import { paneTargetKey, type PaneTarget } from "./paneTargets";

// Keep PaneContentRenderer lightweight in host-level integration tests via renderPaneBody,
// while rendering real sidebar rows, real context menu fallback, and interactive pane inputs.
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
        unreadCount: 2,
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

function setup(pingSearch = false) {
  localStorage.clear();
  sessionStorage.clear();
  useClosedViewStore.setState({ entries: [] });
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  resetSplitViewStoreForTests();
  return createSidebarTestRegistry({
    status: makeTestStatus("admin", { complianceOfficer: true }),
    overview: makeOverview(),
    pingFeatures: { search: pingSearch },
    threads: [
      makeTestThreadShell(1, "Fix auth bug"),
      makeTestThreadShell(2, "Refactor router"),
      makeTestThreadShell(3, "Add split view"),
    ],
    localBots: [makeTestLocalBot(1, "Ops Bot")],
    botsEnabled: true,
  });
}

function renderTestPaneBody(target: PaneTarget) {
  switch (target.kind) {
    case "thread":
      return (
        <div data-testid={`pane-body-${paneTargetKey(target)}`}>
          <p>Thread: {target.threadId}</p>
          <input aria-label={`Composer ${target.threadId}`} />
        </div>
      );
    case "draft":
      return <div data-testid={`pane-body-${paneTargetKey(target)}`}>Draft: {target.draftId}</div>;
    case "messaging-chat":
      return (
        <div data-testid={`pane-body-${paneTargetKey(target)}`}>
          Messaging: {target.conversationKey}
        </div>
      );
    case "messaging-manage":
      return <div data-testid={`pane-body-${paneTargetKey(target)}`}>Manage: {target.tab}</div>;
    case "bot-hub":
      return <div data-testid={`pane-body-${paneTargetKey(target)}`}>Bot Hub: {target.botId}</div>;
    case "bot-computer":
      return (
        <div data-testid={`pane-body-${paneTargetKey(target)}`}>Bot Computer: {target.botId}</div>
      );
    case "bot-new":
      return <div data-testid="pane-body-bot-new">Bot Wizard</div>;
    case "bot-org":
      return <div data-testid={`pane-body-${paneTargetKey(target)}`}>Org Bots</div>;
    case "settings":
      return (
        <div data-testid={`pane-body-${paneTargetKey(target)}`}>Settings: {target.section}</div>
      );
    case "utility":
      return <div data-testid={`pane-body-${paneTargetKey(target)}`}>Utility: {target.page}</div>;
  }
}

describe("WorkspaceSplitHost (Stream S2)", () => {
  it("opens a single quick switcher on the Ping chat pane and jumps to a channel", async () => {
    using env = setup(true);
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/ping/chat?c=g%3Ageneral" },
    );
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:general`))
      .toBeVisible();
    const dialog = page.getByRole("dialog", { name: "Ping quick switcher" });
    const terminal = document.createElement("input");
    terminal.dataset.terminalOwner = "drawer";
    screen.container.append(terminal);
    terminal.focus();
    await userEvent.keyboard("{ControlOrMeta>}{Alt>}k{/Alt}{/ControlOrMeta}");
    await expect.element(dialog).not.toBeInTheDocument();
    terminal.remove();
    await userEvent.keyboard("{ControlOrMeta>}{Alt>}k{/Alt}{/ControlOrMeta}");
    await expect.element(dialog).toBeVisible();
    await userEvent.keyboard("enginering{Enter}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
  });

  it("opens one search dialog that takes the typing with two chats side by side", async () => {
    using env = setup(true);
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <WorkspaceSplitHost
            renderPaneBody={() => <TeamRelayChat environmentId={TEST_ENV_ID} />}
          />
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/ping/chat?c=g%3Ageneral" },
    );
    await expect
      .poll(() => screen.container.querySelectorAll("[data-workspace-pane]").length)
      .toBe(1);
    useSplitViewStore.getState().openBeside({
      kind: "messaging-chat",
      environmentId: TEST_ENV_ID,
      conversationKey: "g:engineering",
    });
    await expect
      .poll(() => screen.container.querySelectorAll("[data-workspace-pane]").length)
      .toBe(2);
    await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
    const box = page.getByRole("combobox", { name: "Search messages" });
    await expect.element(box).toBeVisible();
    await userEvent.keyboard("deploy");
    await expect.element(box).toHaveValue("in:#engineering deploy");
  });

  it("opens Messaging, Bot Hub, Bot Computer, Manage, and Settings beside a Code thread via Alt+Click, middle-click, and context menu, and deduplicates", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1600, 900);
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

    // Switch sidebar to Messaging (without changing main workspace) and Alt+Click #engineering
    activateSidebarMode("messaging");
    const engRow = screen.getByRole("link", { name: /engineering/ });
    await userEvent.click(engRow, { modifiers: ["Alt"] });

    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columns).toHaveLength(2);

    // Alt+Clicking #engineering again deduplicates (focuses existing pane, still 2 columns)
    const firstPaneId = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    const secondPaneId = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    useSplitViewStore.getState().focusPane(firstPaneId);
    await userEvent.click(engRow, { modifiers: ["Alt"] });
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().focusedPaneId).toBe(secondPaneId);

    // Context menu "Open in split view" on Manage -> People (uses real HTML context menu fallback)
    const peopleRow = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="manage:people"]',
    )!;
    peopleRow.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 80 }),
    );
    const openBesideItem = page.getByRole("menuitem", { name: "Open in split view" });
    await expect.element(openBesideItem).toBeVisible();
    await userEvent.click(openBesideItem);
    await expect
      .element(screen.getByTestId(`pane-body-messaging-manage:${TEST_ENV_ID}:people`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columns).toHaveLength(3);

    // Switch sidebar to Bots and middle-click Ops Bot to open 4th pane (Bot Hub)
    activateSidebarMode("bots");
    const readBotRow = () =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="bot:${TEST_ENV_ID}:bot-1"]`);
    await expect.poll(readBotRow).not.toBeNull();
    const botRow = readBotRow()!;
    botRow.dispatchEvent(
      new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }),
    );
    await expect
      .element(screen.getByTestId(`pane-body-bot-hub:local:${TEST_ENV_ID}:bot-1`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columns).toHaveLength(4);

    // Open Settings and Bot Computer by replacing/opening in panes
    useSplitViewStore.getState().navigateFocused({ kind: "settings", section: "general" });
    await expect.element(screen.getByTestId("pane-body-settings:general")).toBeVisible();

    useSplitViewStore.getState().navigateFocused({
      kind: "bot-computer",
      botId: BotId.make("trusphere-bot-1"),
    });
    await expect
      .element(screen.getByTestId("pane-body-bot-computer:trusphere-bot-1"))
      .toBeVisible();
  });

  it("maintains independent per-pane back/forward history and bidirectional router sync", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
      </RegistryContext>,
      { router: thread1Path },
    );
    const router = screen.router!;

    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    // Open Messaging beside Code thread
    useSplitViewStore.getState().openBeside({
      kind: "messaging-chat",
      environmentId: TEST_ENV_ID,
      conversationKey: "g:engineering",
    });
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
    await expect.poll(() => router.state.location.pathname).toBe("/ping/chat");

    // Navigate Pane 2 to #general (pushing onto Pane 2's history only)
    const pane1Id = useSplitViewStore.getState().columns[0]!.panes[0]!.id;
    const pane2Id = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    useSplitViewStore.getState().navigatePane(pane2Id, {
      kind: "messaging-chat",
      environmentId: TEST_ENV_ID,
      conversationKey: "g:general",
    });
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:general`))
      .toBeVisible();

    // Go back inside Pane 2 via pane header Back button -> returns to #engineering while Pane 1 stays on thread-1
    const pane2Section = screen.container.querySelector<HTMLElement>(
      `[data-workspace-pane="${pane2Id}"]`,
    )!;
    const backBtn = pane2Section.querySelector<HTMLButtonElement>(
      'button[aria-label="Pane back"]',
    )!;
    await userEvent.click(backBtn);
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:engineering`))
      .toBeVisible();
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    // Go forward inside Pane 2
    const forwardBtn = pane2Section.querySelector<HTMLButtonElement>(
      'button[aria-label="Pane forward"]',
    )!;
    await userEvent.click(forwardBtn);
    await expect
      .element(screen.getByTestId(`pane-body-messaging-chat:${TEST_ENV_ID}:g:general`))
      .toBeVisible();

    // Clicking inside Pane 1 focuses it and syncs router URL back to thread-1
    const pane1Input = screen.getByRole("textbox", { name: "Composer thread-1" });
    await userEvent.click(pane1Input);
    expect(useSplitViewStore.getState().focusedPaneId).toBe(pane1Id);
    await expect.poll(() => router.state.location.pathname).toBe(thread1Path);
  });

  it("leaves Settings open when the page under it is not a pane", async () => {
    using env = setup();
    useSplitViewStore.getState().syncFromRoute({
      kind: "thread",
      environmentId: TEST_ENV_ID,
      threadId: ThreadId.make("thread-1"),
    });
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
      </RegistryContext>,
      { router: "/settings/general" },
    );
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();
    expect(screen.router!.state.location.pathname).toBe("/settings/general");
  });

  it("supports vertical stacking, keyboard/pointer divider resize, maximize/restore, and close + closedViewStore restore", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const thread1Path = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <WorkspaceSplitHost renderPaneBody={renderTestPaneBody} />
      </RegistryContext>,
      { router: thread1Path },
    );

    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();

    // Build 3-pane asymmetric layout: Col 0 = thread-1, Col 1 = #engineering stacked over Ops Bot
    useSplitViewStore.getState().openBeside(
      {
        kind: "messaging-chat",
        environmentId: TEST_ENV_ID,
        conversationKey: "g:engineering",
      },
      { position: "right" },
    );
    const col1TopId = useSplitViewStore.getState().columns[1]!.panes[0]!.id;
    useSplitViewStore.getState().openBeside(
      {
        kind: "bot-hub",
        scope: "local",
        environmentId: TEST_ENV_ID,
        botId: BotId.make("bot-1"),
      },
      { anchorPaneId: col1TopId, position: "bottom" },
    );
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().columns[1]!.panes).toHaveLength(2);
    await expect
      .element(screen.getByTestId(`pane-body-bot-hub:local:${TEST_ENV_ID}:bot-1`))
      .toBeVisible();

    // Resize vertical column divider via keyboard ArrowRight
    const verticalDivider = screen.container.querySelector<HTMLElement>(
      '[data-split-pane-divider][aria-orientation="vertical"]',
    )!;
    expect(verticalDivider).not.toBeNull();
    verticalDivider.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(useSplitViewStore.getState().columnRatios[0]).toBeGreaterThan(0.5);

    // Resize horizontal row divider via keyboard ArrowDown
    const horizontalDivider = screen.container.querySelector<HTMLElement>(
      '[data-split-pane-divider][aria-orientation="horizontal"]',
    )!;
    expect(horizontalDivider).not.toBeNull();
    horizontalDivider.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(useSplitViewStore.getState().columns[1]!.rowRatios[0]).toBeGreaterThan(0.5);

    // Maximize focused pane (bot-1) -> sibling panes unmount cleanly
    const botPaneId = useSplitViewStore.getState().focusedPaneId;
    const savedColRatios = [...useSplitViewStore.getState().columnRatios];
    useSplitViewStore.getState().toggleMaximize(botPaneId);
    await expect
      .element(screen.getByTestId(`pane-body-bot-hub:local:${TEST_ENV_ID}:bot-1`))
      .toBeVisible();
    expect(
      screen.container.querySelector(`[data-testid="pane-body-thread:${TEST_ENV_ID}:thread-1"]`),
    ).toBeNull();

    // Restore brings back all 3 panes with exact prior ratios
    useSplitViewStore.getState().toggleMaximize(botPaneId);
    await expect
      .element(screen.getByTestId(`pane-body-thread:${TEST_ENV_ID}:thread-1`))
      .toBeVisible();
    expect(useSplitViewStore.getState().columnRatios).toEqual(savedColRatios);

    // Closing bot-1 records it in closedViewStore and transfers focus to sibling in same column
    useSplitViewStore.getState().closePane(botPaneId);
    expect(useSplitViewStore.getState().focusedPaneId).toBe(col1TopId);
    const closedEntry = useClosedViewStore
      .getState()
      .entries.find((entry) => entry.kind === "split-pane");
    expect(closedEntry).toBeDefined();

    // Restoring from closedViewStore brings bot-1 back
    if (closedEntry?.kind === "split-pane") {
      useSplitViewStore.getState().restoreClosedPane(closedEntry);
    }
    await expect
      .element(screen.getByTestId(`pane-body-bot-hub:local:${TEST_ENV_ID}:bot-1`))
      .toBeVisible();
  });

  it("migrates v1 splitViewStore to v2 and isolates persistence per window and per environment", () => {
    using _env = setup();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const tMain = ThreadId.make("t-main");
    const tSide = ThreadId.make("t-side");

    // Seed legacy v1 payload
    localStorage.setItem(
      "t3code:split-view:v1",
      JSON.stringify({
        state: {
          paneKeys: [scopedThreadKey({ environmentId: envA, threadId: tSide })],
          ratios: [0.6, 0.4],
        },
        version: 1,
      }),
    );

    const migrated = migrateV1SplitViewStorage({
      environmentScopeKey: "env:env-a",
      windowSlotId: "main",
      primaryTarget: { kind: "thread", environmentId: envA, threadId: tMain },
    });
    expect(migrated).toBe(true);
    // Legacy key is preserved for rollback
    expect(localStorage.getItem("t3code:split-view:v1")).not.toBeNull();

    configureSplitViewPersistence({ environmentScopeKey: "env:env-a", windowSlotId: "main" });
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
    expect(useSplitViewStore.getState().columnRatios).toEqual([0.6, 0.4]);

    // Switching to another window slot isolates layout
    configureSplitViewPersistence({ environmentScopeKey: "env:env-a", windowSlotId: "win-2" });
    expect(useSplitViewStore.getState().columns).toHaveLength(0);
    useSplitViewStore.getState().navigateFocused({
      kind: "thread",
      environmentId: envB,
      threadId: ThreadId.make("t-win2"),
    });

    // Switching back to main window restores its 2-column layout
    configureSplitViewPersistence({ environmentScopeKey: "env:env-a", windowSlotId: "main" });
    expect(useSplitViewStore.getState().columns).toHaveLength(2);
  });
});
