import { pingBotCommands } from "./pingEmoji.ts";
import type { TeamRelayPersonCard } from "@t3tools/contracts/teamRelayPeople";
import type {
  TeamRelayChatChannel,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import {
  channelTimeline,
  completeMention,
  draftMentions,
  markUnreadAction,
  mentionQuery,
  messageAvatars,
  mergeConversation,
  messagingConversationLevel,
  messagingNotificationPreview,
  messagingNotifyReason,
  messagingPushPath,
  messagingSections,
  parseConversationKey,
  pingInbox,
  pingRecipients,
  pushDeviceRegistration,
  reactionToggleAction,
  readCursorAction,
  startsMessageRun,
  threadTimeline,
} from "./teamRelayMessaging.ts";

const key = (char: string) => char.repeat(64);
const ME = key("a");
const ANN = key("b");
const BOT = key("c");

function message(
  id: string,
  createdAt: number,
  extra: Partial<TeamRelayChatMessage> = {},
): TeamRelayChatMessage {
  return {
    id,
    author: ANN,
    createdAt,
    content: `m${createdAt}`,
    edited: false,
    attachments: [],
    ...extra,
  };
}

function channel(extra: Partial<TeamRelayChatChannel> & { groupId: string }): TeamRelayChatChannel {
  return {
    name: extra.groupId,
    kind: "public",
    member: true,
    members: [ME, ANN],
    lastActivityAt: 0,
    ...extra,
  };
}

const overview: TeamRelayChatOverview = {
  me: ME,
  confidentialMode: true,
  channels: [
    channel({ groupId: "general", lastActivityAt: 10, unreadCount: 2, mentionCount: 1 }),
    channel({ groupId: "random", lastActivityAt: 20 }),
    channel({ groupId: "dm1", kind: "dm", lastActivityAt: 5 }),
    channel({ groupId: "shared", kind: "t3_thread", lastActivityAt: 50 }),
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: ANN, displayName: "Ann Lee" },
    { pubkey: BOT, displayName: "Ann", bot: true },
  ],
};

describe("messagingSections", () => {
  it("groups by kind, newest first, names DMs by the other people, and leaves out shared threads and empty sections", () => {
    const sections = messagingSections(overview, { "g:general": 30 });
    expect(sections.map((section) => section.id)).toEqual(["channels", "dms"]);
    expect(sections[0]?.rows.map((row) => row.key)).toEqual(["g:general", "g:random"]);
    expect(sections[0]?.rows[0]).toMatchObject({ unreadCount: 2, mentionCount: 1 });
    expect(sections[1]?.rows[0]?.title).toBe("Ann Lee");
  });
});

it("keeps pinned messages unique, excludes muted unread from totals and searches local previews", () => {
  const data = {
    ...overview,
    channels: [
      ...overview.channels,
      channel({
        groupId: "work",
        lastActivityAt: 40,
        lastMessage: { author: ME, text: "Ann sent the file" },
      }),
    ],
  };
  const inbox = (query: string) =>
    pingInbox(
      data,
      null,
      0,
      { pinnedConversations: ["g:general"], notifyOverrides: { "g:general": "nothing" } },
      query,
      "You",
      "Attachment",
    );
  expect(inbox("").map((s) => [s.id, s.unread, s.rows.map((r) => r.key)])).toEqual([
    ["pinned", 0, ["g:general"]],
    ["dms", 0, ["g:dm1"]],
    ["channels", 0, ["g:work", "g:random"]],
  ]);
  expect(inbox("GENERAL")[0]?.rows[0]).toMatchObject({ badge: "@1", muted: true });
  expect(inbox(" ann ").flatMap((s) => s.rows.map((r) => r.preview))).toEqual([
    "",
    "You: Ann sent the file",
  ]);
});

it("groups recent people once, skips unjoined and archived rooms and keeps bots separate", () => {
  const data = {
    ...overview,
    people: [
      ...overview.people,
      { pubkey: key("d"), displayName: "Bea" },
      { pubkey: key("e"), displayName: "Ann tablet", sameAs: ANN },
      { pubkey: key("f"), displayName: "Sync", bot: true as const, botCanJoinChannels: false },
    ],
    channels: [
      ...overview.channels,
      channel({ groupId: "closed", archived: true }),
      channel({ groupId: "browse", member: false }),
    ],
  };
  const find = (query: string) => pingRecipients(data, null, 0, query);
  expect(find("").map((group) => [group.id, group.rows.map((row) => row.title)])).toEqual([
    ["frequent", ["Ann Lee"]],
    ["people", ["Bea"]],
    ["channels", ["general", "random"]],
    ["bots", ["Ann", "Sync"]],
  ]);
  expect(find(" aNN ").map((group) => group.id)).toEqual(["frequent", "bots"]);
  expect(find("#gen")[0]?.rows[0]?.key).toBe("g:general");
  expect(find("sync")[0]?.rows[0]?.botLabel).toBe("own");
});

describe("conversation timeline", () => {
  const root = message(key("1"), 1, { replyCount: 2 });
  const reply = message(key("2"), 2, { rootId: root.id });
  const echoed = message(key("3"), 3, { rootId: root.id, alsoToChannel: true });
  const items = mergeConversation(
    [{ messages: [root, reply, echoed], activity: [], hasMore: false }],
    {
      messages: [{ ...root, content: "edited", edited: true }],
      deleted: new Set(),
      activity: [],
      pings: {},
    },
  );

  it("keeps thread replies out of the channel unless also sent there, and the live edit wins", () => {
    const shown = channelTimeline(items).flatMap((item) =>
      item.kind === "message" ? [item.message] : [],
    );
    expect(shown.map((entry) => entry.id)).toEqual([root.id, echoed.id]);
    expect(shown[0]?.content).toBe("edited");
  });

  it("shows a thread as its first message and every reply", () => {
    expect(threadTimeline(items, root.id).map((entry) => entry.id)).toEqual([
      root.id,
      reply.id,
      echoed.id,
    ]);
  });

  it("hides a deleted message", () => {
    const hidden = mergeConversation([{ messages: [root, reply], activity: [], hasMore: false }], {
      messages: [],
      deleted: new Set([reply.id]),
      activity: [],
      pings: {},
    });
    expect(hidden.map((item) => item.id)).toEqual([root.id]);
  });
});

describe("reactionToggleAction", () => {
  it("adds a reaction, or takes back this person's own", () => {
    const target = message(key("1"), 1, {
      reactions: [{ emoji: "👍", count: 1, myEventId: key("9") }],
    });
    expect(
      reactionToggleAction({
        groupId: "general",
        message: target,
        emoji: "🎉",
        clientOperationId: "op123456",
      }),
    ).toMatchObject({ _tag: "react", eventId: target.id, author: ANN, emoji: "🎉" });
    expect(
      reactionToggleAction({
        groupId: "general",
        message: target,
        emoji: "👍",
        clientOperationId: "op123456",
      }),
    ).toEqual({
      _tag: "delete",
      groupId: "general",
      eventId: key("9"),
      clientOperationId: "op123456",
    });
  });
});

describe("mentions", () => {
  it("prefers the longest display name and needs a word boundary", () => {
    expect(draftMentions("hi @Ann Lee!", overview)).toEqual([ANN]);
    expect(draftMentions("ask @ann, please", overview)).toEqual([BOT]);
    expect(draftMentions("@Annex", overview)).toEqual([]);
    expect(draftMentions("me@ann.example", overview)).toEqual([]);
    expect(
      draftMentions("@here @channel", {
        me: ME,
        people: [
          { pubkey: BOT, displayName: "Here", bot: true },
          { pubkey: ANN, displayName: "Channel" },
        ],
      }),
    ).toEqual([]);
  });

  it("finds and completes the open @ token", () => {
    expect(mentionQuery("hey @An")).toBe("An");
    expect(mentionQuery("mail me@host")).toBeNull();
    expect(completeMention("hey @An", "Ann Lee")).toBe("hey @Ann Lee ");
  });
});

describe("read state", () => {
  const conversation = { _tag: "group" as const, groupId: "general" };
  const items = mergeConversation(
    [
      {
        messages: [message(key("1"), 1), message(key("2"), 2, { author: ME })],
        activity: [],
        hasMore: false,
      },
    ],
    null,
  );

  it("marks a webhook signed by my own server as read", () => {
    const webhook = message(key("3"), 3, { author: ME, sentByWebhook: true });
    expect(
      readCursorAction({
        conversation,
        items: [{ kind: "message", id: webhook.id, message: webhook }],
        me: ME,
        channel: channel({ groupId: "general" }),
      }),
    ).toMatchObject({ cursor: { eventId: webhook.id, at: 3 } });
  });

  it("moves the cursor forward to the newest message from someone else", () => {
    expect(
      readCursorAction({ conversation, items, me: ME, channel: channel({ groupId: "general" }) }),
    ).toEqual({
      _tag: "setReadCursor",
      conversation,
      cursor: { eventId: key("1"), at: 1 },
    });
    expect(
      readCursorAction({
        conversation,
        items,
        me: ME,
        channel: channel({ groupId: "general", readCursor: { eventId: key("1"), at: 1 } }),
      }),
    ).toBeNull();
  });

  it("leaves a manual unread mark alone", () => {
    expect(
      readCursorAction({
        conversation,
        items,
        me: ME,
        channel: channel({ groupId: "general", manualUnreadAfterEventId: key("1") }),
      }),
    ).toBeNull();
  });

  it("marks unread from a message by moving the cursor before it", () => {
    expect(markUnreadAction({ conversation, items, messageId: key("2") })).toMatchObject({
      cursor: { eventId: key("1"), at: 1 },
    });
    expect(markUnreadAction({ conversation, items, messageId: key("1") })).toMatchObject({
      cursor: null,
    });
  });
});

describe("push", () => {
  it("routes opaque push data to a conversation and rejects anything else", () => {
    expect(parseConversationKey("g:general")).toEqual({ _tag: "group", groupId: "general" });
    expect(
      messagingPushPath({ environmentId: "env-1", conversationKey: "g:general", rootId: key("1") }),
    ).toBe(`/messaging/env-1/g%3Ageneral?thread=${key("1")}`);
    expect(messagingPushPath({ environmentId: "env-1", conversationKey: "x:nope" })).toBeNull();
    expect(messagingPushPath("nope")).toBeNull();
  });

  it("registers new devices with generic previews", () => {
    expect(
      pushDeviceRegistration({
        platform: "apns",
        token: "tok",
        deviceId: "dev",
        relayUrl: "wss://relay",
        pubkey: ME,
        timeZone: "America/Denver",
      }).preferences,
    ).toEqual({
      previewMode: "generic",
      dnd: { enabled: false, start: "22:00", end: "07:00", tz: "America/Denver" },
      keywords: [],
    });
  });
});

describe("messagingNotifyReason", () => {
  const PEER = key("d");
  const MY_OTHER_KEY = key("e");
  const NOW = 1_000;
  const people = [
    { pubkey: ANN, displayName: "Ann" },
    { pubkey: BOT, displayName: "Helper", bot: true as const },
    { pubkey: MY_OTHER_KEY, displayName: "Me (phone)", sameAs: ME },
  ];
  const view = {
    me: ME,
    people,
    channels: [
      channel({ groupId: "general" }),
      channel({ groupId: "ann-dm", kind: "dm" }),
      channel({ groupId: "lurking", member: false }),
      channel({ groupId: "old", archived: true }),
      channel({ groupId: "read", readCursor: { eventId: key("f"), at: NOW } }),
      channel({ groupId: "my-run", kind: "t3_thread", owner: true }),
      channel({ groupId: "their-run", kind: "t3_thread", owner: false }),
    ],
  };
  const reason = (
    conversationKey: string,
    extra: Partial<TeamRelayChatMessage> = {},
    options: {
      inThread?: boolean;
      global?: "off" | "dms-and-mentions" | "all";
      overrides?: Record<string, "all" | "mentions" | "nothing">;
    } = {},
  ) =>
    messagingNotifyReason({
      overview: view,
      key: conversationKey,
      message: message(key("9"), NOW, extra),
      inThread: options.inThread ?? false,
      global: options.global ?? "dms-and-mentions",
      overrides: options.overrides ?? {},
      now: NOW,
    });

  it("notifies for a DM, a confidential DM, a mention, and a reply in a thread I'm in", () => {
    expect(reason("g:ann-dm")).toBe("dm");
    expect(reason(`c:${PEER}`, { author: PEER })).toBe("dm");
    expect(reason("g:general", { mentions: [ME] })).toBe("mention");
    expect(reason("g:general", { rootId: key("7") }, { inThread: true })).toBe("thread_reply");
  });

  it("stays quiet for plain channel messages and threads I'm not in, unless set to all", () => {
    expect(reason("g:general")).toBeNull();
    expect(reason("g:general", { rootId: key("7") })).toBeNull();
    expect(reason("g:general", {}, { overrides: { "g:general": "all" } })).toBe("channel");
    expect(reason("g:general", {}, { global: "all" })).toBe("channel");
    expect(reason("g:general", { mentions: [ANN] }, { global: "dms-and-mentions" })).toBeNull();
  });

  it("never notifies for my own messages, from any of my keys", () => {
    expect(reason("g:general", { author: ME, mentions: [ME] })).toBeNull();
    expect(reason("g:ann-dm", { author: MY_OTHER_KEY })).toBeNull();
    expect(reason(`c:${PEER}`, { author: ME })).toBeNull();
  });

  it("drops a bot echoing my own shared run, but not a bot in someone else's", () => {
    expect(reason("g:my-run", { author: BOT, mentions: [ME] })).toBeNull();
    expect(reason("g:their-run", { author: BOT, mentions: [ME] })).toBe("mention");
  });

  it("skips messages already read on another device, and old backlog", () => {
    expect(reason("g:read", { mentions: [ME] })).toBeNull();
    expect(
      messagingNotifyReason({
        overview: view,
        key: "g:ann-dm",
        message: message(key("9"), NOW - 10 * 60),
        inThread: false,
        global: "all",
        overrides: {},
        now: NOW,
      }),
    ).toBeNull();
  });

  it("skips channels I haven't joined, archived ones and unknown keys", () => {
    expect(reason("g:lurking", { mentions: [ME] })).toBeNull();
    expect(reason("g:old", { mentions: [ME] })).toBeNull();
    expect(reason("g:missing", { mentions: [ME] })).toBeNull();
    expect(reason("nonsense")).toBeNull();
  });

  it("respects muting per conversation and the global off switch", () => {
    expect(reason("g:ann-dm", {}, { overrides: { "g:ann-dm": "nothing" } })).toBeNull();
    expect(
      reason("g:general", { mentions: [ME] }, { overrides: { "g:general": "nothing" } }),
    ).toBeNull();
    expect(reason("g:ann-dm", {}, { overrides: { "g:ann-dm": "mentions" } })).toBeNull();
    expect(reason("g:ann-dm", { mentions: [ME] }, { overrides: { "g:ann-dm": "mentions" } })).toBe(
      "mention",
    );
    expect(reason("g:ann-dm", { mentions: [ME] }, { global: "off" })).toBeNull();
  });

  it("defaults DMs to all and channels to mentions", () => {
    const level = (kind: "dm" | "public" | "confidential", global: "dms-and-mentions" | "all") =>
      messagingConversationLevel({ key: "g:x", kind, global, overrides: {} });
    expect(level("dm", "dms-and-mentions")).toBe("all");
    expect(level("confidential", "dms-and-mentions")).toBe("all");
    expect(level("public", "dms-and-mentions")).toBe("mentions");
    expect(level("public", "all")).toBe("all");
    expect(
      messagingConversationLevel({
        key: "g:x",
        kind: "public",
        global: "all",
        overrides: { "g:x": "nothing" },
      }),
    ).toBe("nothing");
  });
});

describe("messagingNotificationPreview", () => {
  const attachment = (mime: string) => ({ sha256: key("1"), name: "f", mime, size: 1 });
  it("shows the text, flattened and shortened", () => {
    expect(messagingNotificationPreview({ content: " hi\n there ", attachments: [] })).toEqual({
      _tag: "text",
      text: "hi there",
    });
    const long = messagingNotificationPreview({ content: "x".repeat(400), attachments: [] });
    expect(long._tag === "text" && long.text.length).toBe(180);
  });
  it("describes attachments when there is no text", () => {
    const summary = (attachments: ReturnType<typeof attachment>[]) =>
      messagingNotificationPreview({ content: "", attachments });
    expect(summary([attachment("image/png")])).toEqual({ _tag: "attachment", summary: "image" });
    expect(summary([attachment("video/mp4")])).toEqual({ _tag: "attachment", summary: "video" });
    expect(summary([attachment("audio/ogg")])).toEqual({ _tag: "attachment", summary: "audio" });
    expect(summary([attachment("application/pdf")])).toEqual({
      _tag: "attachment",
      summary: "file",
    });
    expect(summary([attachment("image/png"), attachment("image/png")])).toEqual({
      _tag: "attachment",
      summary: "files",
    });
  });
});

function card(pubkey: string, avatarUrl: string | null): TeamRelayPersonCard {
  return {
    pubkey,
    name: "",
    preferredName: null,
    pronouns: null,
    pronunciation: null,
    title: null,
    department: null,
    manager: null,
    timeZone: null,
    avatarUrl,
    email: null,
    workPhone: null,
    mobilePhone: null,
    hireDate: null,
    location: null,
    aboutMe: null,
    links: [],
    directReportsCount: 0,
    status: null,
  };
}

describe("message avatars", () => {
  const PHONE = key("e");
  const BEA = key("d");
  const people = [
    ...overview.people,
    { pubkey: PHONE, displayName: "Ann phone", sameAs: ANN, picture: "https://relay/ann.png" },
    { pubkey: BEA, displayName: "Bea Cruz", picture: "https://relay/bea.png" },
  ];

  it("shows the TruSphere photo first, on every device key, then the relay photo, then initials", () => {
    const avatar = messageAvatars(people, [card(ANN, "https://trusphere/ann.jpg"), card(ME, null)]);
    expect(avatar(PHONE)).toMatchObject({ picture: "https://trusphere/ann.jpg", initials: "AL" });
    expect(avatar(PHONE).color).toBe(avatar(ANN).color);
    expect(avatar(BEA)).toMatchObject({ picture: "https://relay/bea.png", initials: "BC" });
    expect(avatar(ME)).toMatchObject({ picture: undefined, initials: "ME", bot: false });
    expect(avatar(BOT)).toMatchObject({ bot: true });
    expect(messageAvatars(people, undefined)(ANN).picture).toBe("https://relay/ann.png");
  });

  it("puts TruSphere photos on DM rows and recipients", () => {
    const cards = [card(ANN, "https://trusphere/ann.jpg")];
    const prefs = { pinnedConversations: [], notifyOverrides: {} };
    const dm = pingInbox(overview, null, 0, prefs, "", "You", "Attachment", cards).find(
      (section) => section.id === "dms",
    )?.rows[0];
    expect(dm?.avatar.picture).toBe("https://trusphere/ann.jpg");
    const ann = pingRecipients(overview, null, 0, "ann lee", cards)[0]?.rows[0];
    expect(ann?.avatar.picture).toBe("https://trusphere/ann.jpg");
  });
});

describe("startsMessageRun", () => {
  const people = [...overview.people, { pubkey: key("e"), displayName: "Ann phone", sameAs: ANN }];
  it("starts a run on the first message, a new author or a five-minute gap", () => {
    expect(startsMessageRun(undefined, message("1", 100), people)).toBe(true);
    expect(startsMessageRun(message("1", 100), message("2", 400), people)).toBe(false);
    expect(
      startsMessageRun(message("1", 100), message("2", 200, { author: key("e") }), people),
    ).toBe(false);
    expect(startsMessageRun(message("1", 100), message("2", 401), people)).toBe(true);
    expect(startsMessageRun(message("1", 100), message("2", 200, { author: ME }), people)).toBe(
      true,
    );
  });
});

it("offers each bot for a shared name but never replaces a built-in command", () => {
  const commands = ["report", "help", "huddle"].map((name) => ({ name, args: "", help: "Run" }));
  const choices = pingBotCommands(["one", "two"].map((bot) => ({ bot, commands })));
  expect(choices.map((c) => [c.name, c.bot])).toEqual([
    ["report", "one"],
    ["report", "two"],
  ]);
});
