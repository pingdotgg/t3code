import { RegistryContext } from "@effect/atom-react";
import type { PingStateUpdate } from "@t3tools/contracts/pingState";
import type { TeamRelayChatChannel, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useSidebarModeStore } from "../../sidebarModeStore";
import { SidebarProvider } from "../ui/sidebar";
import { MessagingSwitcherBadge } from "./SidebarModeSwitcher";
import { SidebarMessagingNav } from "./SidebarMessagingNav";
import {
  BRYANT_PUBKEY,
  CARLA_PUBKEY,
  createSidebarTestRegistry,
  makeTestStatus,
  type SidebarTestRegistryOptions,
  ME_PUBKEY,
} from "./sidebarTestFixtures";

const channel = (
  groupId: string,
  extra: Partial<TeamRelayChatChannel> = {},
): TeamRelayChatChannel => ({
  groupId,
  name: groupId,
  kind: "public",
  member: true,
  members: [ME_PUBKEY, BRYANT_PUBKEY],
  lastActivityAt: 100,
  ...extra,
});

function makeOverview(): TeamRelayChatOverview {
  return {
    me: ME_PUBKEY,
    confidentialMode: false,
    channels: [
      channel("busy", { unreadCount: 27 }),
      channel("pinged", { unreadCount: 14, mentionCount: 2 }),
      channel("quiet"),
      channel("dm-bryant", { name: "dm", kind: "dm", unreadCount: 3 }),
      channel("dm-group", {
        name: "dm",
        kind: "dm",
        members: [ME_PUBKEY, BRYANT_PUBKEY, CARLA_PUBKEY],
        unreadCount: 1,
      }),
    ],
    confidentialPeers: [],
    people: [
      { pubkey: ME_PUBKEY, displayName: "Me" },
      { pubkey: BRYANT_PUBKEY, displayName: "Bryant Stephens" },
      { pubkey: CARLA_PUBKEY, displayName: "Carla Diaz" },
    ],
  };
}

function setup(options: Partial<SidebarTestRegistryOptions> = {}) {
  localStorage.clear();
  sessionStorage.clear();
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  return createSidebarTestRegistry({
    status: makeTestStatus("member"),
    overview: makeOverview(),
    ...options,
  });
}

const sidebar = (env: ReturnType<typeof setup>) => (
  <RegistryContext value={env.registry}>
    <SidebarProvider>
      <SidebarMessagingNav onNavigate={() => {}} />
    </SidebarProvider>
  </RegistryContext>
);

const row = (name: RegExp) => page.getByRole("link", { name }).element();
const pill = (link: Element) => link.querySelector("[data-count-pill]");

describe("Messaging sidebar unread (Slack's convention)", () => {
  it("bolds unread channels without a count, and counts only mentions and DMs", async () => {
    using env = setup();
    await using _ = await render(sidebar(env), { router: "/ping/chat" });
    await expect.element(page.getByRole("link", { name: /^busy/ })).toBeVisible();

    const busy = row(/^busy/);
    expect(busy.getAttribute("data-unread")).toBe("true");
    expect(pill(busy)).toBeNull();
    expect(busy.textContent).not.toContain("27");

    const pinged = row(/^pinged/);
    expect(pinged.getAttribute("data-unread")).toBe("true");
    expect(pill(pinged)?.textContent).toBe("2");
    expect(pill(pinged)?.getAttribute("aria-label")).toBe("2 mentions");

    const quiet = row(/^quiet/);
    expect(quiet.hasAttribute("data-unread")).toBe(false);
    expect(pill(quiet)).toBeNull();

    const dm = page
      .getByRole("link", { name: /^Bryant Stephens\b/ })
      .first()
      .element();
    expect(pill(dm)?.textContent).toBe("3");
    expect(pill(dm)?.getAttribute("aria-label")).toBe("3 unread");

    const group = row(/^Bryant Stephens, Carla Diaz/);
    expect(pill(group)?.textContent).toBe("1");
  });

  it("shows a muted conversation's mentions and nothing else, and unmutes it everywhere", async () => {
    const mute = (key: string) => ({
      [`mute:${key}`]: { id: `mute:${key}` as const, value: { muted: true }, updatedAt: 1 },
    });
    const updates: PingStateUpdate[] = [];
    using env = setup({
      pingFeatures: { notifications: true },
      pingDocuments: { sidebar: { ...mute("g:busy"), ...mute("g:pinged") }, notifications: {} },
      onPingUpdate: (update) => updates.push(update),
    });
    await using _ = await render(sidebar(env), { router: "/ping/chat" });
    await page.getByRole("button", { name: /^Muted/ }).click();
    await expect.element(page.getByRole("link", { name: /^busy/ })).toBeVisible();
    expect(row(/^busy/).hasAttribute("data-unread")).toBe(false);
    expect(pill(row(/^pinged/))?.getAttribute("aria-label")).toBe("2 mentions");

    await page.getByRole("button", { name: "Options for busy" }).click();
    await page.getByRole("menuitemradio", { name: "All new messages" }).click();
    expect(updates).toEqual([
      { doc: "sidebar", changes: [{ id: "mute:g:busy", value: { muted: false } }] },
    ]);
  });

  it("leaves muted conversations out of the badge on the rail, but for their mentions", async () => {
    const mute = (key: string) => ({
      [`mute:${key}`]: { id: `mute:${key}` as const, value: { muted: true }, updatedAt: 1 },
    });
    const pingDocuments = {
      sidebar: { ...mute("g:busy"), ...mute("g:pinged") },
      notifications: {},
    };
    // 27 + 14 + 3 + 1 unread; muted, only the two mentions of the first 41 are left.
    for (const [notifications, count] of [
      [false, 45],
      [true, 6],
    ] as const) {
      using env = setup({ pingFeatures: { notifications }, pingDocuments });
      await using _ = await render(
        <RegistryContext value={env.registry}>
          <MessagingSwitcherBadge hidden={false} />
        </RegistryContext>,
        { router: "/ping/chat" },
      );
      await expect.element(page.getByLabelText(`${count} unread messages`)).toBeVisible();
    }
  });

  it("pauses notifications, says until when, and resumes", async () => {
    const pausedUntil = Date.UTC(2100, 0, 1);
    const updates: PingStateUpdate[] = [];
    using env = setup({
      pingFeatures: { notifications: true },
      pingDocuments: {
        sidebar: {},
        notifications: {
          pause: { id: "pause", value: { until: pausedUntil }, updatedAt: 1 },
        },
      },
      onPingUpdate: (update) => updates.push(update),
    });
    await using _ = await render(sidebar(env), { router: "/ping/chat" });
    await page.getByRole("button", { name: /^Paused until/ }).click();
    await page.getByRole("menuitem", { name: "For 4 hours" }).click();
    await page.getByRole("button", { name: /^Paused until/ }).click();
    await page.getByRole("menuitem", { name: "Resume notifications" }).click();
    const [sooner, resumed] = updates.flatMap(({ doc, changes }) =>
      doc === "notifications" ? changes.map(({ value }) => value) : [],
    );
    expect(sooner && "until" in sooner && sooner.until).toBeLessThan(pausedUntil);
    expect(resumed).toBeNull();
  });
});
