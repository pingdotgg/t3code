import { describe, expect, it } from "vite-plus/test";

import {
  activeWriteWindows,
  applyMention,
  channelPeople,
  channelTimeline,
  cursorBefore,
  dmTitle,
  mentionAt,
  mentionCandidates,
  mentionedPubkeys,
  mergeConversation,
  nextReadCursor,
  operationIdFor,
  otherPeople,
  parseConversationKey,
  pendingRequests,
  replyCountOf,
  splitMentions,
  threadOf,
  unreadOf,
} from "./teamRelayChat.logic";

const ALICE = "a".repeat(64);
const message = (id: string, createdAt: number, content = id) => ({
  id,
  author: ALICE,
  createdAt,
  content,
  edited: false,
  attachments: [],
});

describe("parseConversationKey", () => {
  it("reads group and confidential keys and refuses anything else", () => {
    expect(parseConversationKey("g:general")).toEqual({ _tag: "group", groupId: "general" });
    expect(parseConversationKey(`c:${ALICE}`)).toEqual({ _tag: "confidential", peer: ALICE });
    expect(parseConversationKey("c:nope")).toBeNull();
    expect(parseConversationKey("g:Bad Name")).toBeNull();
    expect(parseConversationKey(undefined)).toBeNull();
  });
});

describe("mergeConversation", () => {
  it("orders pages and live messages by time, takes live edits and marks deletions removed", () => {
    const older = { messages: [message("m1", 1)], activity: [], hasMore: false };
    const newest = { messages: [message("m2", 2), message("m3", 3)], activity: [], hasMore: true };
    const live = {
      messages: [{ ...message("m2", 2, "edited"), edited: true }, message("m4", 4)],
      deleted: new Set(["m3"]),
      activity: [],
      pings: {},
    };
    const items = mergeConversation([newest, older], live);
    expect(items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(items[1]).toMatchObject({
      message: { content: "edited", edited: true },
      removed: false,
    });
    expect(items[2]).toMatchObject({ removed: true });
  });

  it("keeps the host's heartbeats out of the timeline", () => {
    const run = {
      id: "r1",
      author: ALICE,
      createdAt: 1,
      activity: { _tag: "run" as const, runId: "run-1", status: "running" },
    };
    const beat = {
      id: "h1",
      author: ALICE,
      createdAt: 2,
      activity: { _tag: "host" as const, status: "online" as const, until: 900 },
    };
    const page = { messages: [], activity: [run, beat], hasMore: false };
    const live = { messages: [], deleted: new Set<string>(), activity: [beat], pings: {} };
    expect(mergeConversation([page], live).map((item) => item.id)).toEqual(["r1"]);
  });

  it("keeps only requests whose newest state is pending", () => {
    const request = (id: string, createdAt: number, status: "pending" | "resolved") => ({
      id,
      author: ALICE,
      createdAt,
      activity: { _tag: "request" as const, requestId: "r1", kind: "approval", status },
    });
    const pending = mergeConversation(
      [{ messages: [], activity: [request("e1", 1, "pending")], hasMore: false }],
      null,
    );
    expect(pendingRequests(pending).map((r) => r.requestId)).toEqual(["r1"]);
    const resolved = mergeConversation(
      [
        {
          messages: [],
          activity: [request("e1", 1, "pending"), request("e2", 2, "resolved")],
          hasMore: false,
        },
      ],
      null,
    );
    expect(pendingRequests(resolved)).toEqual([]);
  });
});

describe("people with several keys", () => {
  const BOB = "b".repeat(64);
  const overview = {
    me: ALICE,
    people: [
      { pubkey: ALICE, displayName: "Alice" },
      { pubkey: "c".repeat(64), displayName: "Alice", sameAs: ALICE },
      { pubkey: BOB, displayName: "Bob" },
      { pubkey: "d".repeat(64), displayName: "Bob", sameAs: BOB },
    ],
  };

  it("lists each other person once and none of my own keys", () => {
    expect(otherPeople(overview)).toEqual([{ pubkey: BOB, displayName: "Bob" }]);
  });

  it("titles a DM by the other people", () => {
    expect(dmTitle({ members: [ALICE, BOB] }, overview)).toBe("Bob");
  });
});

describe("threads", () => {
  const items = mergeConversation(
    [
      {
        messages: [
          message("root", 1),
          { ...message("r1", 2), rootId: "root" },
          { ...message("r2", 3), rootId: "root", alsoToChannel: true },
          message("other", 4),
        ],
        activity: [],
        hasMore: false,
      },
    ],
    null,
  );

  it("keeps thread-only replies out of the channel", () => {
    expect(channelTimeline(items).map((item) => item.id)).toEqual(["root", "r2", "other"]);
  });

  it("collects a thread's root and replies in order", () => {
    const thread = threadOf(items, "root");
    expect(thread.root?.id).toBe("root");
    expect(thread.replies.map((item) => item.id)).toEqual(["r1", "r2"]);
  });

  it("counts replies from the server or from what loaded, whichever is more", () => {
    expect(replyCountOf(items, { id: "root" })).toBe(2);
    expect(replyCountOf(items, { id: "root", replyCount: 7 })).toBe(7);
  });
});

describe("mentions", () => {
  const BOB = "b".repeat(64);
  const BOT = "e".repeat(64);
  const overview = {
    me: ALICE,
    people: [
      { pubkey: ALICE, displayName: "Alice" },
      { pubkey: BOB, displayName: "Bob" },
      { pubkey: BOT, displayName: "Bobby Bot", bot: true as const },
    ],
  };

  it("finds the @word before the caret but not inside an email address", () => {
    expect(mentionAt("hi @bo", 6)).toEqual({ start: 3, query: "bo" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("mail a@bo", 9)).toBeNull();
    expect(mentionAt("hi @bo there", 12)).toBeNull();
  });

  it("ranks channel members and prefix matches first and never offers me", () => {
    expect(mentionCandidates("bo", overview, [BOT]).map((p) => p.displayName)).toEqual([
      "Bobby Bot",
      "Bob",
    ]);
    expect(mentionCandidates("ali", overview, [])).toEqual([]);
  });

  it("inserts the name and keeps only mentions still in the text", () => {
    expect(applyMention("hi @bo!", 3, 6, "Bob")).toEqual({ text: "hi @Bob !", caret: 8 });
    const picked = [
      { pubkey: BOB, displayName: "Bob" },
      { pubkey: BOT, displayName: "Bobby Bot" },
    ];
    expect(mentionedPubkeys("ping @Bobby Bot", picked, overview)).toEqual([BOT]);
    expect(mentionedPubkeys("ping @Bob", picked, overview)).toEqual([BOB]);
    expect(mentionedPubkeys("ping", picked, overview)).toEqual([]);
  });

  it("resolves typed bot mentions without waking an ambiguous name, an email or a prefix", () => {
    expect(mentionedPubkeys("@bobby bot, help", [], overview)).toEqual([BOT]);
    expect(mentionedPubkeys("user@Bobby Bot @Bobby Bots @Bob", [], overview)).toEqual([]);
    const duplicate = { pubkey: BOB, displayName: "Bobby Bot" };
    const ambiguous = { ...overview, people: [duplicate, overview.people[2]!] };
    expect(mentionedPubkeys("@Bobby Bot", [], ambiguous)).toEqual([]);
    expect(mentionedPubkeys("@Bobby Bot", [duplicate], ambiguous)).toEqual([BOB]);
  });

  it("keeps personal and inactive bots out of channel invites and mentions", () => {
    const restricted = {
      ...overview,
      people: [{ ...overview.people[2]!, botCanJoinChannels: false }],
    };
    expect(otherPeople(restricted)).toHaveLength(1);
    expect(channelPeople(restricted)).toEqual([]);
    expect(mentionCandidates("bo", restricted, [])).toEqual([]);
    expect(mentionedPubkeys("@Bobby Bot", [], restricted)).toEqual([]);
  });

  it("splits text around mentioned names, longest name first", () => {
    expect(splitMentions("hey @Bobby Bot and @Bob", [BOB, BOT], overview.people)).toEqual([
      { text: "hey ", mention: false, start: 0 },
      { text: "@Bobby Bot", mention: true, start: 4 },
      { text: " and ", mention: false, start: 14 },
      { text: "@Bob", mention: true, start: 19 },
    ]);
    expect(splitMentions("plain", undefined, overview.people)).toEqual([
      { text: "plain", mention: false, start: 0 },
    ]);
  });

  it("marks a mention of the reader as self", () => {
    expect(splitMentions("@Bob and @Bobby Bot", [BOB, BOT], overview.people, BOB)).toEqual([
      { text: "@Bob", mention: true, start: 0, self: true },
      { text: " and ", mention: false, start: 4 },
      { text: "@Bobby Bot", mention: true, start: 9 },
    ]);
  });
});

describe("unread and read cursors", () => {
  const items = mergeConversation(
    [{ messages: [message("m1", 1), message("m2", 2)], activity: [], hasMore: false }],
    null,
  );

  it("prefers the server's counts and falls back to a ping dot", () => {
    const channel = { lastActivityAt: 5, unreadCount: 3, mentionCount: 1 };
    expect(unreadOf(channel, 9, false)).toEqual({ count: 3, mentions: 1, dot: false });
    expect(unreadOf({ lastActivityAt: 5 }, 9, false)).toEqual({ count: 0, mentions: 0, dot: true });
    expect(unreadOf({ lastActivityAt: 5 }, 4, false).dot).toBe(false);
    expect(unreadOf(channel, 9, true)).toEqual({ count: 0, mentions: 0, dot: false });
  });

  it("moves the cursor only forward to the newest message", () => {
    expect(nextReadCursor(items, undefined)).toEqual({ eventId: "m2", at: 2 });
    expect(nextReadCursor(items, { eventId: "m1", at: 1 })).toEqual({ eventId: "m2", at: 2 });
    expect(nextReadCursor(items, { eventId: "m2", at: 2 })).toBeNull();
    expect(nextReadCursor(items, { eventId: "later", at: 9 })).toBeNull();
  });

  it("marks unread from a message by pointing the cursor just before it", () => {
    expect(cursorBefore(items, "m2")).toEqual({ eventId: "m1", at: 1 });
    expect(cursorBefore(items, "m1")).toBeNull();
  });
});

describe("operationIdFor", () => {
  it("reuses the id while the same send is retried", () => {
    const first = operationIdFor(null, "hello", () => "id-1-aaaa");
    expect(operationIdFor(first, "hello", () => "id-2-bbbb")).toBe(first);
    expect(operationIdFor(first, "changed", () => "id-2-bbbb").id).toBe("id-2-bbbb");
  });
});

describe("activeWriteWindows", () => {
  const BOB = "b".repeat(64);
  const notice = (id: string, at: number, window: Record<string, unknown>) => ({
    kind: "message" as const,
    id,
    removed: false,
    message: {
      ...message(id, at),
      writeWindow: { groupId: "t3-bot", holders: [ALICE], ...window } as never,
    },
  });

  it("shows my open windows until they end or run out, and never someone else's", () => {
    const opened = notice("m1", 1, { grantId: "w1", expiresAt: 4_000 });
    const bobs = notice("m2", 2, { grantId: "w2", expiresAt: 4_000, holders: [BOB] });
    expect(activeWriteWindows([opened, bobs], ALICE, 1_000)).toEqual([
      { groupId: "t3-bot", grantId: "w1", expiresAt: 4_000 },
    ]);
    expect(activeWriteWindows([opened], ALICE, 4_000)).toEqual([]);
    const ended = notice("m3", 3, { grantId: "w1", ended: true });
    expect(activeWriteWindows([opened, ended], ALICE, 1_000)).toEqual([]);
  });
});
