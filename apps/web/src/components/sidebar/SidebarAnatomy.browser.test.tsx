import { RegistryContext } from "@effect/atom-react";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useSidebarModeStore } from "../../sidebarModeStore";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { CommsLayout } from "../comms/CommsPage";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../threadSidebarWidth";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarMessagingNav } from "./SidebarMessagingNav";
import {
  BRYANT_PUBKEY,
  CARLA_PUBKEY,
  createSidebarTestRegistry,
  makeTestLocalBot,
  makeTestRelayBot,
  makeTestThreadShell,
  makeTestStatus,
  ME_PUBKEY,
  OPS_BOT_PUBKEY,
  TEST_ENV_ID,
  type SidebarTestRegistryOptions,
} from "./sidebarTestFixtures";

function makeOverview(): TeamRelayChatOverview {
  return {
    me: ME_PUBKEY,
    confidentialMode: false,
    channels: [
      {
        groupId: "general",
        name: "general",
        kind: "public",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY],
        lastActivityAt: 100,
      },
      {
        groupId: "dm-bryant",
        name: "dm",
        kind: "dm",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY],
        lastActivityAt: 90,
      },
      {
        groupId: "dm-bot",
        name: "dm-bot",
        kind: "dm",
        member: true,
        members: [ME_PUBKEY, OPS_BOT_PUBKEY],
        lastActivityAt: 85,
      },
      {
        groupId: "dm-group",
        name: "Design Trio",
        kind: "dm",
        member: true,
        members: [ME_PUBKEY, BRYANT_PUBKEY, CARLA_PUBKEY],
        lastActivityAt: 80,
      },
    ],
    confidentialPeers: [],
    people: [
      { pubkey: ME_PUBKEY, displayName: "Me" },
      { pubkey: BRYANT_PUBKEY, displayName: "Bryant Stephens" },
      { pubkey: CARLA_PUBKEY, displayName: "Carla Diaz" },
      { pubkey: OPS_BOT_PUBKEY, displayName: "Ops Bot", bot: true },
    ],
  };
}

function setup(overrides: SidebarTestRegistryOptions = {}) {
  localStorage.clear();
  sessionStorage.clear();
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  return createSidebarTestRegistry({
    status: makeTestStatus("admin", { complianceOfficer: true }),
    overview: makeOverview(),
    relayBots: [makeTestRelayBot()],
    localBots: [makeTestLocalBot(1, "Local Reviewer")],
    botsEnabled: true,
    ...overrides,
  });
}

describe("SidebarAnatomy (Stream S1)", () => {
  it.each(["neither", "code", "bots"])(
    "counts only unread completions on available Code and Bots rows (unread=%s)",
    async (unread) => {
      const completed = (name: string, seen = false) => {
        const shell = makeTestThreadShell(1, name);
        const id = ThreadId.make(name);
        return {
          ...shell,
          id,
          lineage: { ...shell.lineage, rootThreadId: id },
          latestRunId: RunId.make("run-" + name),
          latestRunCompletedAt: shell.updatedAt,
          lastVisitedAt: seen ? shell.updatedAt : makeTestThreadShell(2, name).updatedAt,
        };
      };
      const current = completed("thread:bot:current", unread !== "bots");
      const settled = completed("old-code");
      using env = setup({
        relayBots: [],
        localBots: [{ ...makeTestLocalBot(1, "Reviewer"), latestThreadId: current.id }],
        threads: [
          current,
          completed("thread:bot:previous"),
          completed("thread:routine:daily"),
          { ...settled, settledOverride: "settled", settledAt: settled.updatedAt },
          completed("current-code", unread !== "code"),
        ],
      });
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      await page.viewport(1280, 800);
      await using _restoreViewport = {
        [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
      };
      useSidebarModeStore.setState({ mode: "messaging" });
      await using screen = await render(
        <RegistryContext value={env.registry}>
          <AppSidebarLayout>
            <div>Workspace</div>
          </AppSidebarLayout>
        </RegistryContext>,
        { router: "/messaging" },
      );
      for (const section of ["code", "bots"]) {
        expect(
          screen.container.querySelector(`[data-switcher-badge="${section}"]`) !== null,
          section,
        ).toBe(section === unread);
      }
    },
  );

  it("keeps Zone 2 switcher and Zone 3 search at identical top/height across Code, Messaging, and Bots (D-01, D-02, D-07)", async () => {
    // Even when signed out (so MessagingSignInPrompt appears), fixed chrome must not jump; signed-out
    // Messaging has nothing to search, so its Zone 3 is gone rather than disabled.
    const thread = makeTestThreadShell(1, "Drafting the weekly report");
    using env = setup({
      threads: [thread],
      localBots: [{ ...makeTestLocalBot(1, "Local Reviewer"), latestThreadId: thread.id }],
      status: {
        url: "wss://relay.example/",
        pubkey: ME_PUBKEY,
        state: "unbound",
        identity: null,
        detail: null,
        permissions: null,
        googleNonces: { bind: "b", stepUp: "s" },
        complianceSession: null,
      },
    });
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}` },
    );

    const switcherBox = () => {
      const switcher = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-zone="switcher"]',
      );
      expect(switcher).not.toBeNull();
      const rect = switcher!.getBoundingClientRect();
      return { switcherTop: Math.round(rect.top), switcherHeight: Math.round(rect.height) };
    };
    const measure = () => {
      const switcher = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-zone="switcher"]',
      );
      const search = screen.container.querySelector<HTMLElement>('[data-sidebar-zone="search"]');
      expect(switcher).not.toBeNull();
      expect(search).not.toBeNull();
      const sRect = switcher!.getBoundingClientRect();
      const qRect = search!.getBoundingClientRect();
      expect(sRect.bottom).toBeLessThanOrEqual(qRect.top + 1);
      return {
        switcherTop: Math.round(sRect.top),
        switcherHeight: Math.round(sRect.height),
        searchTop: Math.round(qRect.top),
        searchHeight: Math.round(qRect.height),
      };
    };

    const codeBox = measure();

    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    await expect.element(screen.getByText("Sign in to see your conversations.")).toBeVisible();
    expect(screen.container.querySelector('[data-sidebar-zone="search"]')).toBeNull();
    const messagingSwitcher = switcherBox();

    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    const botsBox = measure();
    const reviewer = screen.getByRole("link", { name: /Local Reviewer/ }).element();
    expect(reviewer.textContent).toBe("Local ReviewerDrafting the weekly report");
    expect(reviewer.querySelector("[data-bot-avatar]")).not.toBeNull();
    expect(
      reviewer.querySelector("[data-provider-accent-color], img, svg:not([data-bot-avatar] *)"),
    ).toBeNull();

    expect(messagingSwitcher).toEqual({
      switcherTop: codeBox.switcherTop,
      switcherHeight: codeBox.switcherHeight,
    });
    expect(botsBox).toEqual(codeBox);

    // D-10: Sidebar landmark is "Workspace navigation", never hardcoded "Threads"
    const nav = screen.container.querySelector<HTMLElement>("[data-app-sidebar]");
    expect(nav?.getAttribute("aria-label")).toBe("Workspace navigation");
  });

  it("pins Manage in Zone 5 outside ScrollArea above Footer as muted utility rows and hides unauthorized rows (D-03, D-04)", async () => {
    using env = setup({ status: makeTestStatus("admin", { complianceOfficer: true }) });
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/" },
    );

    // Code mode: Zone 5 Manage tray is unmounted (0px)
    expect(screen.container.querySelector('[data-sidebar-zone="manage"]')).toBeNull();
    const searchBox = () => {
      const rect = screen.container
        .querySelector<HTMLElement>('[data-sidebar-zone="search"]')!
        .getBoundingClientRect();
      return { top: Math.round(rect.top), height: Math.round(rect.height) };
    };
    const codeSearch = searchBox();

    // Messaging mode: Manage tray is pinned outside ScrollArea and directly above Footer
    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    // Signed in, Messaging's Zone 3 search sits exactly where Code's does (D-02).
    expect(searchBox()).toEqual(codeSearch);
    const manageTray = screen.container.querySelector<HTMLElement>('[data-sidebar-zone="manage"]');
    const scrollViewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    const footer = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-footer"]');
    expect(manageTray).not.toBeNull();
    expect(scrollViewport).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(scrollViewport!.contains(manageTray!)).toBe(false);
    expect(manageTray!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      scrollViewport!.getBoundingClientRect().bottom - 1,
    );
    expect(manageTray!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      footer!.getBoundingClientRect().top + 1,
    );

    const peopleLink = screen.getByRole("link", { name: "People" });
    const orgLink = screen.getByRole("link", { name: "Org & migration" });
    const complianceLink = screen.getByRole("link", { name: "Compliance" });
    await expect.element(peopleLink).toBeVisible();
    await expect.element(orgLink).toBeVisible();
    await expect.element(complianceLink).toBeVisible();

    // D-04: Manage rows are utility rows: muted, so they never outweigh a read conversation
    const probe = document.createElement("span");
    probe.className = "text-sidebar-muted-foreground";
    screen.container.append(probe);
    const expectedColor = getComputedStyle(probe).color;
    probe.remove();
    expect(getComputedStyle(peopleLink.element()).color).toBe(expectedColor);

    // Bots mode: Admin sees Team bot approvals + Fleet tools pinned above Footer
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    const botsManageTray = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-zone="manage"]',
    );
    expect(botsManageTray).not.toBeNull();
    expect(scrollViewport!.contains(botsManageTray!)).toBe(false);
    await expect.element(screen.getByRole("link", { name: /Team bot approvals/ })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Fleet tools" })).toBeVisible();
  });

  it("omits unauthorized Manage rows from the DOM completely", async () => {
    using env = setup({
      status: makeTestStatus("member", { invites: "none", complianceOfficer: false }),
    });
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/" },
    );

    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    expect(screen.container.querySelector('[data-sidebar-zone="manage"]')).toBeNull();
    expect(screen.getByRole("link", { name: "People" }).elements()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Org & migration" }).elements()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Compliance" }).elements()).toHaveLength(0);

    // In Bots mode, non-admin sees Fleet tools but NOT Team bot approvals
    await userEvent.click(screen.getByRole("button", { name: /^Bots/ }));
    expect(screen.getByRole("link", { name: /Team bot approvals/ }).elements()).toHaveLength(0);
    await expect.element(screen.getByRole("link", { name: "Fleet tools" })).toBeVisible();
  });

  it("shows Invite requests for invite-eligible members without admin rows", async () => {
    using env = setup({
      status: makeTestStatus("member", { invites: "request", complianceOfficer: false }),
    });
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    await using screen = await render(
      <RegistryContext value={env.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: "/" },
    );

    await userEvent.click(screen.getByRole("button", { name: /^Messaging/ }));
    await expect.element(screen.getByRole("link", { name: "Invite requests" })).toBeVisible();
    expect(screen.getByRole("link", { name: "People" }).elements()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Org & migration" }).elements()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Compliance" }).elements()).toHaveLength(0);
  });

  it("renders person avatar + presence dot for 1:1 DM, bot avatar for Bot DM, and a two-face group avatar for Group DM (D-06)", async () => {
    using env = setup();
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <SidebarMessagingNav onNavigate={() => {}} />
        </SidebarProvider>
      </RegistryContext>,
      { router: "/messaging/chat" },
    );

    const bryantRow = screen.getByRole("link", { name: "Bryant Stephens", exact: true }).element();
    expect(bryantRow.querySelector('[data-dm-avatar="person"]')).not.toBeNull();
    expect(bryantRow.querySelector("[data-presence-dot]")).not.toBeNull();

    const botRow = screen.getByRole("link", { name: /Ops Bot/ }).element();
    expect(botRow.querySelector('[data-dm-avatar="bot"]')).not.toBeNull();

    const groupRow = screen.getByRole("link", { name: /Bryant Stephens, Carla Diaz/ }).element();
    expect(groupRow.querySelector('[data-dm-avatar="group"]')).not.toBeNull();
    expect(groupRow.querySelectorAll('[data-dm-avatar="group"] [data-dm-avatar]')).toHaveLength(2);
    expect(groupRow.querySelector("[data-presence-dot]")).toBeNull();
  });

  it("offers New channel and Browse channels from the Channels section's add button", async () => {
    using env = setup();
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <SidebarMessagingNav onNavigate={() => {}} />
        </SidebarProvider>
      </RegistryContext>,
      { router: "/messaging/chat" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Add channels" }));
    await expect.element(page.getByRole("menuitem", { name: "New channel" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Browse channels" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "New message" })).toBeInTheDocument();
  });

  it("renders reduced-motion-safe loading skeletons while Messaging overview loads (D-08)", async () => {
    using env = setup({ overview: null, overviewPending: true });
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <SidebarMessagingNav onNavigate={() => {}} />
        </SidebarProvider>
      </RegistryContext>,
      { router: "/messaging/chat" },
    );

    const skeletons = screen.container.querySelectorAll('[data-slot="skeleton"]');
    expect(skeletons.length).toBeGreaterThanOrEqual(5);
    for (const skeleton of skeletons) {
      expect(skeleton.className).toContain("motion-safe:animate-skeleton");
    }
  });

  it("does not render the empty Messaging header on /messaging/chat (D-05)", async () => {
    using env = setup();
    await using screen = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <CommsLayout />
          <TeamRelayChat environmentId={TEST_ENV_ID} />
        </SidebarProvider>
      </RegistryContext>,
      { router: "/messaging/chat?c=g:general" },
    );

    expect(screen.getByRole("heading", { name: "Messaging", level: 1 }).elements()).toHaveLength(0);
  });

  it("renders equal-width centered mode switcher tabs aligned to the search row inset across sidebar widths and collapsed state", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };

    const overviewWithUnreads: TeamRelayChatOverview = {
      ...makeOverview(),
      channels: makeOverview().channels.map((channel, index) =>
        index === 0 ? { ...channel, unreadCount: 3, mentionCount: 1 } : channel,
      ),
    };

    for (const width of [208, 256, 420]) {
      using env = setup({
        overview: overviewWithUnreads,
        relayBots: [makeTestRelayBot()],
      });
      localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(width));

      await using screen = await render(
        <RegistryContext value={env.registry}>
          <AppSidebarLayout>
            <div className="flex-1">Main workspace</div>
          </AppSidebarLayout>
        </RegistryContext>,
        { router: `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}` },
      );

      const sidebar = screen.container.querySelector<HTMLElement>(
        '[data-slot="sidebar-container"]',
      );
      const toggleGroup = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-zone="switcher"] [data-slot="toggle-group"]',
      );
      const searchZone = screen.container.querySelector<HTMLElement>(
        '[data-sidebar-zone="search"]',
      );
      expect(sidebar).not.toBeNull();
      expect(toggleGroup).not.toBeNull();
      expect(searchZone).not.toBeNull();

      const sidebarRect = sidebar!.getBoundingClientRect();
      const sidebarBorderRight =
        Number.parseFloat(getComputedStyle(sidebar!).borderRightWidth) || 0;
      const toggleRect = toggleGroup!.getBoundingClientRect();
      const searchRect = searchZone!.getBoundingClientRect();
      const searchIcon = searchZone!.querySelector<SVGElement>("svg");
      const lastActionIcon = Array.from(searchZone!.querySelectorAll<HTMLButtonElement>("button"))
        .at(-1)
        ?.querySelector<SVGElement>("svg");
      expect(searchIcon).not.toBeNull();
      expect(lastActionIcon).not.toBeNull();

      const searchIconRect = searchIcon!.getBoundingClientRect();
      const lastActionIconRect = lastActionIcon!.getBoundingClientRect();

      // Switcher sits inset inside the sidebar symmetrically and lines up with the search row's content inset.
      const leftInset = toggleRect.left - sidebarRect.left;
      const rightInset = sidebarRect.right - sidebarBorderRight - toggleRect.right;
      expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1);
      expect(toggleRect.left).toBeGreaterThan(searchRect.left);
      expect(toggleRect.right).toBeLessThan(searchRect.right);
      expect(Math.abs(toggleRect.left - searchIconRect.left)).toBeLessThanOrEqual(2);
      expect(Math.abs(toggleRect.right - lastActionIconRect.right)).toBeLessThanOrEqual(4);

      // No horizontal overflow at any width.
      expect(toggleGroup!.scrollWidth).toBeLessThanOrEqual(toggleGroup!.clientWidth + 1);

      const tabs = Array.from(toggleGroup!.querySelectorAll<HTMLElement>('[data-slot="toggle"]'));
      expect(tabs).toHaveLength(3);
      const firstWidth = tabs[0]!.getBoundingClientRect().width;
      for (const tab of tabs) {
        const tabRect = tab.getBoundingClientRect();
        expect(Math.abs(tabRect.width - firstWidth)).toBeLessThanOrEqual(1);
        expect(tabRect.left).toBeGreaterThanOrEqual(toggleRect.left - 0.5);
        expect(tabRect.right).toBeLessThanOrEqual(toggleRect.right + 0.5);
      }

      // Code label is centered inside its tab.
      const codeTab = tabs[0]!;
      const codeLabel = codeTab.querySelector<HTMLElement>("span")!;
      const codeTabCenter =
        codeTab.getBoundingClientRect().left + codeTab.getBoundingClientRect().width / 2;
      const codeLabelCenter =
        codeLabel.getBoundingClientRect().left + codeLabel.getBoundingClientRect().width / 2;
      expect(Math.abs(codeLabelCenter - codeTabCenter)).toBeLessThanOrEqual(2);

      // Bots attention dot stays inline next to the Bots label, centered as a group rather than pushed to the edge.
      const botsTab = tabs[2]!;
      const botsLabel = botsTab.querySelector<HTMLElement>("span")!;
      const botsDot = botsTab.querySelector<HTMLElement>('[data-switcher-badge="bots"]');
      expect(botsDot).not.toBeNull();
      const botsTabRect = botsTab.getBoundingClientRect();
      const botsLabelRect = botsLabel.getBoundingClientRect();
      const botsDotRect = botsDot!.getBoundingClientRect();
      expect(botsDotRect.left - botsLabelRect.right).toBeGreaterThanOrEqual(0);
      expect(botsDotRect.left - botsLabelRect.right).toBeLessThanOrEqual(8);
      const botsGroupCenter = (botsLabelRect.left + botsDotRect.right) / 2;
      const botsTabCenter = botsTabRect.left + botsTabRect.width / 2;
      expect(Math.abs(botsGroupCenter - botsTabCenter)).toBeLessThanOrEqual(2);
      if (width >= 420) {
        expect(botsTabRect.right - botsDotRect.right).toBeGreaterThan(20);
      }
    }

    // Collapsed sidebar keeps the switcher offscreen without leaking into the viewport.
    using collapsedEnv = setup({
      overview: overviewWithUnreads,
      relayBots: [makeTestRelayBot()],
    });
    localStorage.setItem("chat_thread_sidebar_open", "false");
    await using collapsedScreen = await render(
      <RegistryContext value={collapsedEnv.registry}>
        <AppSidebarLayout>
          <div className="flex-1">Main workspace</div>
        </AppSidebarLayout>
      </RegistryContext>,
      { router: `/${TEST_ENV_ID}/${ThreadId.make("thread-1")}` },
    );
    const collapsedWrapper = collapsedScreen.container.querySelector<HTMLElement>(
      '[data-slot="sidebar-wrapper"]',
    );
    const collapsedSwitcher = collapsedScreen.container.querySelector<HTMLElement>(
      '[data-sidebar-zone="switcher"] [data-slot="toggle-group"]',
    );
    expect(collapsedWrapper?.getAttribute("data-sidebar-state")).toBe("collapsed");
    expect(collapsedSwitcher).not.toBeNull();
    expect(collapsedSwitcher!.getBoundingClientRect().right).toBeLessThanOrEqual(1);
  });
});
