import { RegistryContext } from "@effect/atom-react";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useCommandPaletteMount } from "../../commandPaletteStore";
import { installCommandPaletteCommands } from "../../shortcuts/commandPaletteCommands";
import { syncSidebarModeForPath, useSidebarModeStore } from "../../sidebarModeStore";
import { AppSidebarLayout } from "../AppSidebarLayout";
import {
  BRYANT_PUBKEY,
  createSidebarTestRegistry,
  makeTestLocalBot,
  makeTestStatus,
  makeTestThreadShell,
  ME_PUBKEY,
  TEST_ENV_ID,
} from "./sidebarTestFixtures";

const THREAD_PATH = `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}`;

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+alt+1", command: "code.open" },
  { key: "mod+alt+2", command: "teamRelay.open" },
  { key: "mod+alt+3", command: "bots.open" },
]);

function MountedShortcuts() {
  useCommandPaletteMount();
  return null;
}

function makeLargeOverview(): TeamRelayChatOverview {
  return {
    me: ME_PUBKEY,
    confidentialMode: false,
    channels: Array.from({ length: 24 }, (_, index) => ({
      groupId: `chan-${index + 1}`,
      name: index === 0 ? "general" : `channel-${index + 1}`,
      kind: "public" as const,
      member: true,
      members: [ME_PUBKEY, BRYANT_PUBKEY],
      lastActivityAt: 100 - index,
      unreadCount: index === 0 ? 3 : 0,
      mentionCount: index === 0 ? 1 : 0,
    })),
    confidentialPeers: [],
    people: [
      { pubkey: ME_PUBKEY, displayName: "Me" },
      { pubkey: BRYANT_PUBKEY, displayName: "Bob" },
    ],
  };
}

function setup() {
  localStorage.clear();
  sessionStorage.clear();
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  return createSidebarTestRegistry({
    status: makeTestStatus("admin"),
    overview: makeLargeOverview(),
    threads: Array.from({ length: 24 }, (_, index) =>
      makeTestThreadShell(index + 1, `Thread ${index + 1} auth fix`),
    ),
    localBots: Array.from({ length: 16 }, (_, index) =>
      makeTestLocalBot(index + 1, index === 0 ? "Ops Bot" : `Helper Bot ${index + 1}`),
    ),
    botsEnabled: true,
  });
}

describe("SidebarModeSwitching (Stream S1)", () => {
  it("switches Code -> Messaging -> Bots -> Code via clicks and Mod+Alt+1/2/3 without navigating or losing composer draft/focus", async () => {
    using env = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <MountedShortcuts />
          <main className="flex-1 p-4">
            <textarea aria-label="Composer draft" defaultValue="unsent draft message" />
          </main>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: THREAD_PATH },
    );
    const router = screen.router!;
    using commands = new DisposableStack();
    commands.defer(installCommandPaletteCommands(router, { keybindings: () => keybindings }));

    const composer = screen.getByRole("textbox", { name: "Composer draft" });
    await userEvent.click(composer);
    expect(document.activeElement).toBe(composer.element());

    // Click Messaging: router stays on Code thread, composer keeps draft & focus
    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
    expect(router.state.location.pathname).toBe(THREAD_PATH);
    await expect.element(composer).toHaveValue("unsent draft message");
    expect(document.activeElement).toBe(composer.element());

    // Active-workspace indicator appears on Code tab while sidebar shows Messaging
    const codeTab = screen.getByRole("button", { name: /^Code/ }).element();
    expect(codeTab.querySelector("[data-active-workspace-indicator]")).not.toBeNull();
    // Like Code's, the Messaging unread badge hides while its own list is showing
    const messagingTab = screen.getByRole("button", { name: /^Messaging/ }).element();
    expect(messagingTab.querySelector("[data-switcher-badge]")).toBeNull();

    // Click Bots: still does not navigate
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    expect(useSidebarModeStore.getState().mode).toBe("bots");
    expect(router.state.location.pathname).toBe(THREAD_PATH);
    expect(codeTab.querySelector("[data-active-workspace-indicator]")).not.toBeNull();
    // The bar is explained on hover: Code is open in a pane while the sidebar shows Bots.
    await userEvent.hover(screen.getByRole("button", { name: /^Code/ }));
    await expect.element(screen.getByText("Open in a pane")).toBeVisible();
    await userEvent.unhover(screen.getByRole("button", { name: /^Code/ }));
    await expect
      .poll(() => messagingTab.querySelector('[data-switcher-badge="messaging"]')?.textContent)
      .toBe("3");
    // Every tab label fits whole, even beside the Messaging badge.
    const labels = document.querySelectorAll<HTMLElement>(
      '[aria-label="Workspace section"] [data-slot="toggle"] > span:first-child',
    );
    expect(labels).toHaveLength(3);
    for (const label of labels) {
      // Compare with the text's own advance width: scrollWidth also counts glyph overhang, which varies by font.
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect().width;
      expect(label.getBoundingClientRect().width, label.textContent ?? "").toBeGreaterThanOrEqual(
        text - 0.5,
      );
    }

    // Keyboard shortcuts Mod+Alt+1 / 2 / 3 switch sidebar mode without navigating
    await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    await userEvent.keyboard("{Control>}{Alt>}3{/Alt}{/Control}");
    expect(useSidebarModeStore.getState().mode).toBe("bots");
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    await userEvent.keyboard("{Control>}{Alt>}1{/Alt}{/Control}");
    expect(useSidebarModeStore.getState().mode).toBe("code");
    expect(router.state.location.pathname).toBe(THREAD_PATH);
    await expect.element(composer).toHaveValue("unsent draft message");
  });

  it("preserves per-mode scrollTop and search queries across switches", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 500);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: THREAD_PATH },
    );

    const scrollViewport = () =>
      screen.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

    // Code mode: type search query then scroll down the matching list
    const codeSearch = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(codeSearch, "auth");
    scrollViewport().scrollTop = 140;

    // Switch to Messaging: independent search query + scroll
    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    const msgSearch = screen.getByRole("searchbox", { name: "Search messaging" });
    await expect.element(msgSearch).toHaveValue("");
    await userEvent.fill(msgSearch, "channel");
    scrollViewport().scrollTop = 110;

    // Switch to Bots: independent search query + scroll
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    const botsSearch = screen.getByRole("searchbox", { name: "Search bots" });
    await expect.element(botsSearch).toHaveValue("");
    await userEvent.fill(botsSearch, "Helper");
    scrollViewport().scrollTop = 90;

    // Return to Code: both search query and scrollTop restore
    await userEvent.click(screen.getByRole("button", { name: /^Code/ }));
    await expect
      .element(screen.getByRole("combobox", { name: "Search threads" }))
      .toHaveValue("auth");
    expect(scrollViewport().scrollTop).toBe(140);

    // Return to Messaging: both search query and scrollTop restore
    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    await expect
      .element(screen.getByRole("searchbox", { name: "Search messaging" }))
      .toHaveValue("channel");
    expect(scrollViewport().scrollTop).toBe(110);

    // Return to Bots: both search query and scrollTop restore
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    await expect
      .element(screen.getByRole("searchbox", { name: "Search bots" }))
      .toHaveValue("Helper");
    expect(scrollViewport().scrollTop).toBe(90);
  });

  it("syncs sidebarMode on external deep links via syncSidebarModeForPath", () => {
    using _env = setup();
    expect(useSidebarModeStore.getState().mode).toBe("code");
    syncSidebarModeForPath("/messaging/chat");
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
    syncSidebarModeForPath("/bots/local/bot-1");
    expect(useSidebarModeStore.getState().mode).toBe("bots");
    syncSidebarModeForPath(THREAD_PATH);
    expect(useSidebarModeStore.getState().mode).toBe("code");
    // Modal pages keep the current sidebar mode untouched
    syncSidebarModeForPath("/messaging/people");
    syncSidebarModeForPath("/settings/general");
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
  });

  it("opens a collapsed sidebar on Mod+Alt+2 without navigating", async () => {
    using env = setup();
    localStorage.setItem("chat_thread_sidebar_open", "false");
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <MountedShortcuts />
          <main className="flex-1">Main workspace</main>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: THREAD_PATH },
    );
    const router = screen.router!;
    using commands = new DisposableStack();
    commands.defer(installCommandPaletteCommands(router, { keybindings: () => keybindings }));

    const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
    expect(wrapper?.getAttribute("data-sidebar-state")).toBe("collapsed");

    await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
    await vi.waitFor(() => expect(wrapper?.getAttribute("data-sidebar-state")).toBe("expanded"));
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
    expect(router.state.location.pathname).toBe(THREAD_PATH);
  });
});
