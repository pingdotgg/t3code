import { RegistryContext } from "@effect/atom-react";
import type { TeamRelayChatChannel, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useSidebarModeStore } from "../../sidebarModeStore";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarMessagingNav } from "./SidebarMessagingNav";
import {
  BRYANT_PUBKEY,
  CARLA_PUBKEY,
  createSidebarTestRegistry,
  makeTestStatus,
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

function setup() {
  localStorage.clear();
  sessionStorage.clear();
  useSidebarModeStore.setState(useSidebarModeStore.getInitialState(), true);
  return createSidebarTestRegistry({ status: makeTestStatus("member"), overview: makeOverview() });
}

const row = (name: RegExp) => page.getByRole("link", { name }).element();
const pill = (link: Element) => link.querySelector("[data-count-pill]");

describe("Messaging sidebar unread (Slack's convention)", () => {
  it("bolds unread channels without a count, and counts only mentions and DMs", async () => {
    using env = setup();
    await using _ = await render(
      <RegistryContext value={env.registry}>
        <SidebarProvider>
          <SidebarMessagingNav onNavigate={() => {}} />
        </SidebarProvider>
      </RegistryContext>,
      { router: "/messaging/chat" },
    );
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
});
