import type { TeamRelayChatChannel } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import { sharedChannelCount } from "./teamRelayPeoplePicker.logic";

const ME = "a".repeat(64);
const BOB = "b".repeat(64);
const BOB_PHONE = "c".repeat(64);

const channel = (
  groupId: string,
  extra: Partial<TeamRelayChatChannel> = {},
): TeamRelayChatChannel => ({
  groupId,
  name: groupId,
  kind: "public",
  member: true,
  members: [ME, BOB],
  lastActivityAt: 1,
  ...extra,
});

describe("sharedChannelCount", () => {
  it("counts joined, live channels with the person, not DMs or archived ones", () => {
    const overview = {
      people: [
        { pubkey: ME, displayName: "Me" },
        { pubkey: BOB, displayName: "Bob" },
        { pubkey: BOB_PHONE, displayName: "Bob", sameAs: BOB },
      ],
      channels: [
        channel("general"),
        channel("secret", { kind: "private" }),
        channel("old", { archived: true }),
        channel("not-joined", { member: false }),
        channel("dm", { kind: "dm" }),
        channel("without-bob", { members: [ME] }),
      ],
    };
    expect(sharedChannelCount(overview, BOB)).toBe(2);
    expect(sharedChannelCount(overview, BOB_PHONE)).toBe(2);
  });
});
