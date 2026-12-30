import type {
  TeamRelayChatChannel,
  TeamRelayChatHistory,
  TeamRelayChatOverview,
  TeamRelayThreadActivity,
} from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import { resolveUserMessagePresentation } from "../userMessage.ts";
import { isLinkedThreadWorking } from "../linkedThread.ts";
import { mergeConversation } from "./teamRelayMessaging.ts";
import {
  createSharedThreadProjector,
  sharedThreadAccess,
  sharedThreadActionState,
  sharedThreadOlderCursor,
  sharedThreadRows,
} from "./teamRelaySharedThreads.ts";

const ME = "a".repeat(64);
const OWNER = "b".repeat(64);
const channel: TeamRelayChatChannel = {
  groupId: "t3-1",
  name: "Fix the login bug",
  kind: "t3_thread",
  member: true,
  members: [OWNER],
  level: "prompt",
  owner: false,
  hostOnline: true,
  lastActivityAt: 10,
};
const people = [
  { pubkey: ME, displayName: "Alice" },
  { pubkey: OWNER, displayName: "Bob" },
];
const overview = (channels: ReadonlyArray<TeamRelayChatChannel>): TeamRelayChatOverview => ({
  me: ME,
  confidentialMode: false,
  channels,
  confidentialPeers: [],
  people,
});
let nextId = 0;
const activity = (createdAt: number, value: TeamRelayThreadActivity) => ({
  id: `e-${nextId++}`,
  author: OWNER,
  createdAt,
  activity: value,
});
const says = (createdAt: number, messageId: string, role: "user" | "assistant", text: string) =>
  activity(createdAt, { _tag: "message", messageId, role, text, truncated: false });
const comment = (createdAt: number, id: string, content: string) => ({
  id: id.repeat(64),
  author: ME,
  createdAt,
  content,
  edited: false,
  attachments: [],
});
const project = (page: TeamRelayChatHistory, hostOffline = false) =>
  createSharedThreadProjector()({
    channel,
    people,
    items: mergeConversation([page], null),
    hostOffline,
    truncatedNote: "The rest is on the owner's computer.",
  });

describe("sharedThreadRows", () => {
  it("lists what others shared and own threads with comments, not bots' or deleted ones", () => {
    const rows = sharedThreadRows(
      overview([
        channel,
        { ...channel, groupId: "t3-new", lastActivityAt: 5 },
        { ...channel, groupId: "t3-mine", owner: true },
        {
          ...channel,
          groupId: "t3-mine-discussed",
          owner: true,
          members: [ME],
          unreadCount: 2,
          lastActivityAt: 1,
          lastMessage: { author: OWNER, text: "Nice" },
        },
        {
          ...channel,
          groupId: "t3-mine-read",
          owner: true,
          lastActivityAt: 0,
          lastMessage: { author: OWNER, text: "Nice" },
        },
        { ...channel, groupId: "t3-bot", botThread: true },
        { ...channel, groupId: "t3-gone", threadDeleted: true },
        { ...channel, groupId: "eng", kind: "private" },
      ]),
      // Their own agent's messages ping too, but only a comment is news on their own thread.
      { "g:t3-new": 20, "g:t3-mine-read": 0.5 },
    );
    expect(rows.map((row) => [row.groupId, row.sharedBy, row.unread])).toEqual([
      ["t3-new", "Bob", true],
      ["t3-1", "Bob", false],
      ["t3-mine-discussed", null, true],
      ["t3-mine-read", null, false],
    ]);
  });
});

describe("sharedThreadAccess", () => {
  const access = (overrides: Partial<TeamRelayChatChannel>) =>
    sharedThreadAccess({ channel: { ...channel, ...overrides }, pages: [], live: null, now: 100 });

  it("follows the level, and leaves only comments while the owner is away", () => {
    expect(access({ level: "view" })).toMatchObject({ comment: false, prompt: false });
    expect(access({ level: "comment" })).toMatchObject({ comment: true, prompt: false });
    expect(access({})).toMatchObject({ comment: true, prompt: true, interrupt: true });
    expect(access({ hostOnline: false })).toMatchObject({
      hostOffline: true,
      comment: true,
      prompt: false,
      promptWhenOnline: true,
      interrupt: false,
    });
    expect(access({ owner: true })).toMatchObject({ level: "full", comment: true, prompt: false });
    expect(access({ threadDeleted: true })).toMatchObject({ deleted: true, comment: false });
  });
});

describe("createSharedThreadProjector", () => {
  it("reads as one conversation, with a resent message once and comments under their author", () => {
    const projection = project({
      messages: [comment(3, "c", "Nice")],
      activity: [
        says(1, "m-1", "user", "Why?"),
        says(2, "m-2", "assistant", "A stale cookie."),
        says(9, "m-1", "user", "Why?"),
      ],
      hasMore: false,
    });
    const items = projection.visibleTurnItems.map(({ item }) => item);
    expect(
      items.map((item) =>
        item.type === "user_message"
          ? resolveUserMessagePresentation({ ...item, role: "user" })
          : item,
      ),
    ).toMatchObject([
      { text: "Why?", attribution: null },
      { type: "assistant_message", text: "A stale cookie." },
      { text: "Nice", guestName: "Alice", guestComment: true },
    ]);
    expect(projection.thread.title).toBe("Fix the login bug");
  });

  it("is working while its newest run is, unless the owner's computer went away", () => {
    const run = (createdAt: number, status: string) =>
      activity(createdAt, { _tag: "run", runId: "run-1", status });
    const running = { messages: [], activity: [run(1, "running")], hasMore: false };
    const done = { ...running, activity: [run(1, "running"), run(2, "completed")] };
    expect(isLinkedThreadWorking(project(running))).toBe(true);
    expect(isLinkedThreadWorking(project(running, true))).toBe(false);
    expect(isLinkedThreadWorking(project(done))).toBe(false);
  });
});

it("pages back from the oldest message or activity shown", () => {
  const page = {
    messages: [comment(7, "c", "Nice")],
    activity: [says(5, "m-1", "user", "Why?")],
    hasMore: true,
  };
  expect(sharedThreadOlderCursor([page])).toBe(5);
  expect(sharedThreadOlderCursor([page, { ...page, hasMore: false }])).toBeNull();
});

it("follows an action until the owner's copy of The Hub answers it", () => {
  const items = (outcome?: "done" | "refused") =>
    mergeConversation(
      [
        {
          messages: [],
          activity:
            outcome === undefined
              ? []
              : [
                  activity(1, {
                    _tag: "actionResult",
                    actionId: "a-1",
                    outcome,
                    reason: "too old",
                  }),
                ],
          hasMore: false,
        },
      ],
      null,
    );
  expect(sharedThreadActionState(items(), null)).toBeNull();
  expect(sharedThreadActionState(items(), "a-1")).toEqual({ state: "sending" });
  expect(sharedThreadActionState(items("refused"), "a-1")).toEqual({
    state: "refused",
    reason: "too old",
  });
  expect(sharedThreadActionState(items("done"), "a-1")).toBeNull();
});
