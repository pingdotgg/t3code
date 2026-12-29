import type { TeamRelayBot } from "@t3tools/contracts/teamRelay";
import { describe, expect, it } from "vite-plus/test";

import { messageableBotPubkeys } from "./botVisibility.ts";

const bot = (overrides: Partial<TeamRelayBot> & { pubkey: string }): TeamRelayBot => ({
  id: overrides.pubkey,
  name: "Bot",
  kind: "personal",
  ownerId: "p-other",
  host: "host",
  registeredAt: "now",
  approvedAt: "now",
  approvedBy: null,
  disabledAt: null,
  disabledBy: null,
  ...overrides,
});

describe("messageableBotPubkeys", () => {
  const list = [
    bot({ pubkey: "mine", ownerId: "p-me" }),
    bot({ pubkey: "mine-off", ownerId: "p-me", disabledAt: "now" }),
    bot({ pubkey: "theirs", ownerId: "p-other" }),
    bot({ pubkey: "team", kind: "team" }),
    bot({ pubkey: "team-pending", kind: "team", approvedAt: null }),
    bot({ pubkey: "team-off", kind: "team", disabledAt: "now" }),
  ];

  it("allows own live bots and live team bots, never someone else's personal bot", () => {
    expect([...messageableBotPubkeys(list, "p-me")].sort()).toEqual(["mine", "team"]);
  });

  it("allows only live team bots when the person is unknown", () => {
    expect([...messageableBotPubkeys(list, undefined)]).toEqual(["team"]);
  });

  it("gives a user with no bots and no access nothing but team bots", () => {
    expect([...messageableBotPubkeys(list, "p-nobody")]).toEqual(["team"]);
  });
});
