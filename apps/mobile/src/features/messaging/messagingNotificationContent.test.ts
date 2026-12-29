import type { TeamRelayChatMessage, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import { buildMessagingNotificationContent } from "./messagingNotificationContent";

const overview: TeamRelayChatOverview = {
  me: "a".repeat(64),
  confidentialMode: false,
  people: [
    { pubkey: "a".repeat(64), displayName: "Braden" },
    { pubkey: "b".repeat(64), displayName: "Pat Lee" },
  ],
  channels: [
    {
      groupId: "eng",
      name: "engineering",
      kind: "public",
      member: true,
      members: ["a".repeat(64), "b".repeat(64)],
      lastActivityAt: 1_798_000_000,
    },
    {
      groupId: "dm-pat",
      name: "Pat Lee",
      kind: "dm",
      member: true,
      members: ["a".repeat(64), "b".repeat(64)],
      lastActivityAt: 1_798_000_000,
    },
  ],
  confidentialPeers: [],
};

const baseMessage: TeamRelayChatMessage = {
  id: "c".repeat(64),
  author: "b".repeat(64),
  content: "Hey @Braden, ready for launch?",
  createdAt: 1_798_000_000,
  edited: false,
  attachments: [],
};

const resolve = (value: unknown) => (typeof value === "string" ? value : String(value));

describe("buildMessagingNotificationContent", () => {
  it("includes sender and channel name for channel mentions", () => {
    expect(
      buildMessagingNotificationContent({
        overview,
        conversationKey: "g:eng",
        message: baseMessage,
        resolve,
      }),
    ).toEqual({
      title: "Pat Lee · #engineering",
      body: "Hey @Braden, ready for launch?",
    });
  });

  it("omits channel suffix for direct messages", () => {
    expect(
      buildMessagingNotificationContent({
        overview,
        conversationKey: "g:dm-pat",
        message: baseMessage,
        resolve,
      }),
    ).toEqual({
      title: "Pat Lee",
      body: "Hey @Braden, ready for launch?",
    });
  });

  it("redacts confidential DM text from OS notifications", () => {
    expect(
      buildMessagingNotificationContent({
        overview,
        conversationKey: `c:${"b".repeat(64)}`,
        message: { ...baseMessage, content: "top secret password" },
        resolve: () => "New end-to-end encrypted message",
      }),
    ).toEqual({
      title: "Pat Lee",
      body: "New end-to-end encrypted message",
    });
  });
});
