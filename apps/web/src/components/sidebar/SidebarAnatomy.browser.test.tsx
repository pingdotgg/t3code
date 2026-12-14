import { RegistryContext } from "@effect/atom-react";
import { ThreadId, type TeamRelayChatOverview } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useSidebarModeStore } from "../../sidebarModeStore";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { CommsLayout } from "../comms/CommsPage";
import { TeamRelayChat } from "../teamRelay/TeamRelayChatPage";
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
});
