import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_MESSAGING_PREFS,
  addMessageReminder,
  formatQuoteReply,
  forwardDestinations,
  messageReference,
  messagingMessageLink,
  parseQuotedReply,
  reminderTargetTimestamp,
  sortRowsWithPinned,
  toggleConversationMute,
  togglePinnedConversation,
  toggleSavedMessage,
} from "./teamRelayMessagingActions.ts";
import type { MessagingConversationRow } from "./teamRelayMessaging.ts";

const ME = "a".repeat(64);
const ALICE = "b".repeat(64);
const BOB = "c".repeat(64);

const OVERVIEW: TeamRelayChatOverview = {
  me: ME,
  confidentialMode: false,
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: ALICE, displayName: "Alice" },
    { pubkey: BOB, displayName: "Bob" },
  ],
  channels: [
    {
      groupId: "eng",
      name: "engineering",
      kind: "public",
      member: true,
      members: [ME, ALICE],
      lastActivityAt: 100,
    },
    {
      groupId: "dm-alice",
      name: "dm",
      kind: "dm",
      member: true,
      members: [ME, ALICE],
      lastActivityAt: 200,
    },
    {
      groupId: "old",
      name: "archived-room",
      kind: "public",
      member: true,
      archived: true,
      members: [ME],
      lastActivityAt: 50,
    },
  ],
  confidentialPeers: [],
};

describe("teamRelayMessagingActions", () => {
  it("formats and parses quote-replies cleanly without nesting old quotes", () => {
    const first = formatQuoteReply("Alice", "Ship it today?", "Yes, right after tests.");
    expect(parseQuotedReply(first)).toEqual({
      author: "Alice",
      excerpt: "Ship it today?",
      body: "Yes, right after tests.",
    });

    const nested = formatQuoteReply("Me", first, "Confirmed!");
    expect(parseQuotedReply(nested)).toEqual({
      author: "Me",
      excerpt: "Yes, right after tests.",
      body: "Confirmed!",
    });
    expect(parseQuotedReply("Just a normal message")).toBeNull();
  });

  it("builds message deep links with optional thread id", () => {
    expect(
      messagingMessageLink({
        environmentId: "env-1",
        conversationKey: "g:eng",
        messageId: "evt123",
      }),
    ).toBe("trucode://messaging/env-1/g%3Aeng?message=evt123");

    expect(
      messagingMessageLink({
        environmentId: "env-1",
        conversationKey: "g:eng",
        messageId: "evt456",
        rootId: "evt123",
      }),
    ).toBe("trucode://messaging/env-1/g%3Aeng?message=evt456&thread=evt123");
  });

  it("lists joinable non-archived conversations and people without an existing 1:1 DM", () => {
    const all = forwardDestinations(OVERVIEW, "");
    expect(all.map((d) => (d._tag === "conversation" ? d.title : d.person.displayName))).toEqual([
      "engineering",
      "Alice",
      "Bob",
    ]);
    const filtered = forwardDestinations(OVERVIEW, "bob");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?._tag).toBe("person");
  });

  it("keeps a confidential message's text out of saved items and reminders", () => {
    const message = {
      id: "e".repeat(64),
      author: ALICE,
      content: "the secret",
      createdAt: 1,
      edited: false,
      attachments: [],
    };
    const reference = (conversationKey: string) =>
      messageReference({ message, conversationKey, overview: OVERVIEW }).excerpt;
    expect(reference(`c:${ALICE}`)).toBe("");
    expect(reference("g:dm-alice")).toBe("the secret");
  });

  it("toggles mute, pin, saved messages, reminders, and pinned ordering", () => {
    const muted = toggleConversationMute(EMPTY_MESSAGING_PREFS, {
      key: "g:eng",
      kind: "public",
      global: "dms-and-mentions",
    });
    expect(muted.notifyOverrides["g:eng"]).toBe("nothing");

    const unmuted = toggleConversationMute(muted, {
      key: "g:eng",
      kind: "public",
      global: "dms-and-mentions",
    });
    expect(unmuted.notifyOverrides["g:eng"]).toBeUndefined();

    const pinned = togglePinnedConversation(EMPTY_MESSAGING_PREFS, "g:eng");
    expect(pinned.pinnedConversations).toEqual(["g:eng"]);
    expect(togglePinnedConversation(pinned, "g:eng").pinnedConversations).toEqual([]);

    const saved = toggleSavedMessage(EMPTY_MESSAGING_PREFS, {
      messageId: "m1",
      conversationKey: "g:eng",
      author: "Alice",
      excerpt: "Check this",
      savedAt: 1000,
    });
    expect(saved.saved).toBe(true);
    expect(saved.prefs.savedMessages).toHaveLength(1);
    expect(toggleSavedMessage(saved.prefs, saved.prefs.savedMessages[0]!).saved).toBe(false);

    const reminded = addMessageReminder(
      EMPTY_MESSAGING_PREFS,
      {
        messageId: "m1",
        conversationKey: "g:eng",
        author: "Alice",
        excerpt: "Check this",
        remindAt: reminderTargetTimestamp("30m", 10_000),
      },
      10_000,
    );
    expect(reminded.reminders[0]?.remindAt).toBe(10_000 + 30 * 60 * 1000);

    const rows: MessagingConversationRow[] = [
      {
        key: "g:a",
        conversation: { _tag: "group", groupId: "a" },
        title: "a",
        kind: "public",
        lastActivityAt: 20,
        unreadCount: 0,
        mentionCount: 0,
        joined: true,
        archived: false,
      },
      {
        key: "g:b",
        conversation: { _tag: "group", groupId: "b" },
        title: "b",
        kind: "public",
        lastActivityAt: 10,
        unreadCount: 0,
        mentionCount: 0,
        joined: true,
        archived: false,
      },
    ];
    expect(sortRowsWithPinned(rows, ["g:b"]).map((r) => r.key)).toEqual(["g:b", "g:a"]);
  });
});
