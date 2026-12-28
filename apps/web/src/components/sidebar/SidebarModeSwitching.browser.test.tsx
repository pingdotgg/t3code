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
import { resetSplitViewStoreForTests, useSplitViewStore } from "../../splitViewStore";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { startMainAppLocationTracking } from "./mainAppLocation";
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
  it("switches only the sidebar list via Mod+Alt+1/2/3, without navigating or losing the composer draft", async () => {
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

    // Keyboard shortcuts Mod+Alt+1 / 2 / 3 switch sidebar mode without navigating
    await userEvent.keyboard("{Control>}{Alt>}2{/Alt}{/Control}");
    expect(useSidebarModeStore.getState().mode).toBe("messaging");
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    // The thread stays open in the workspace, which its rail button marks.
    const agents = screen.getByRole("button", { name: /^Agents/ }).element();
    expect(agents.querySelector("[data-active-workspace-indicator]")).not.toBeNull();
    // Like Agents', the Messaging unread badge hides while its own list is showing.
    const messaging = screen.getByRole("button", { name: /^Ping/ }).element();
    expect(messaging.querySelector("[data-switcher-badge]")).toBeNull();

    await userEvent.keyboard("{Control>}{Alt>}3{/Alt}{/Control}");
    await expect
      .poll(() => messaging.querySelector('[data-switcher-badge="messaging"]')?.textContent)
      .toBe("3");
    expect(useSidebarModeStore.getState().mode).toBe("bots");
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    await userEvent.keyboard("{Control>}{Alt>}1{/Alt}{/Control}");
    expect(useSidebarModeStore.getState().mode).toBe("code");
    expect(router.state.location.pathname).toBe(THREAD_PATH);
    await expect.element(composer).toHaveValue("unsent draft message");
  });

  it("opens each section from the rail, and Agents returns to the last thread after a restart", async () => {
    using env = setup();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    localStorage.setItem("trucode:last-thread-href:v1", THREAD_PATH);

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <main className="flex-1">Main workspace</main>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/bots" },
    );
    const router = screen.router!;
    using tracking = new DisposableStack();
    tracking.defer(startMainAppLocationTracking(router));

    await userEvent.click(screen.getByRole("button", { name: /^Ping/ }));
    await expect.poll(() => router.state.location.pathname).toBe("/messaging/chat");
    expect(useSidebarModeStore.getState().mode).toBe("messaging");

    await userEvent.click(screen.getByRole("button", { name: /^Agents/ }));
    await expect.poll(() => router.state.location.pathname).toBe(THREAD_PATH);
    expect(useSidebarModeStore.getState().mode).toBe("code");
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
    await userEvent.click(screen.getByRole("button", { name: /^Ping/ }));
    const msgSearch = screen.getByRole("searchbox", { name: "Search Ping" });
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
    await userEvent.click(screen.getByRole("button", { name: /^Agents/ }));
    await expect
      .element(screen.getByRole("combobox", { name: "Search threads" }))
      .toHaveValue("auth");
    expect(scrollViewport().scrollTop).toBe(140);

    // Return to Messaging: both search query and scrollTop restore
    await userEvent.click(screen.getByRole("button", { name: /^Ping/ }));
    await expect
      .element(screen.getByRole("searchbox", { name: "Search Ping" }))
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

  it("ignores a stale single split pane on non-pane routes, while keeping real split-view indicators", async () => {
    using env = setup();
    resetSplitViewStoreForTests();
    using _cleanupSplit = {
      [Symbol.dispose]: () => resetSplitViewStoreForTests(),
    };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    // Simulate a stale single-pane entry left over from visiting Bots before a non-pane route.
    useSplitViewStore.getState().syncFromRoute({ kind: "bot-new" });

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <main className="flex-1">Main workspace</main>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/all-threads" },
    );

    const bots = screen.getByRole("button", { name: /^Bots/ }).element();
    expect(bots.getAttribute("data-open-in-workspace")).toBeNull();
    expect(bots.querySelector("[data-active-workspace-indicator]")).toBeNull();

    // Navigating to a real split layout with Agents + Bots marks Bots as open in a pane.
    useSplitViewStore.getState().syncFromRoute({
      kind: "thread",
      environmentId: TEST_ENV_ID,
      threadId: ThreadId.make("thread-1"),
    });
    useSplitViewStore.getState().openBeside({ kind: "bot-new" });
    await screen.router!.navigate({ href: THREAD_PATH });

    await vi.waitFor(() => {
      expect(bots.getAttribute("data-open-in-workspace")).toBe("true");
      expect(bots.querySelector("[data-active-workspace-indicator]")).not.toBeNull();
    });
  });
});
