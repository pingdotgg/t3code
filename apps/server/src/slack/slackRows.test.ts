import { SlackChannelId, SlackTeamId, SlackTs, SlackUserId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import type { SlackConversationInfo } from "./SlackDirectory.ts";
import type {
  SlackStoredConversation,
  SlackStoredMessage,
  SlackStoredPerson,
} from "./SlackStore.ts";
import {
  conversationInfoFromStored,
  conversationKindFromId,
  messageFromHistory,
  messageFromStored,
  rowFromHistoryMessage,
  rowFromSearchMessage,
  rowFromStoredMessage,
  storedMessageAuthor,
  storedMessageFromHistory,
  storedMessageFromSearch,
  threadTsFromPermalink,
  tsAfter,
  tsBefore,
  unreadableRow,
} from "./slackRows.ts";

const channelId = SlackChannelId.make("CDEPLOYS");
const teamId = SlackTeamId.make("TTEAM");
const author = { id: SlackUserId.make("UADA"), name: "Ada Park", isBot: false };
const message = { channel_id: channelId, message_ts: "10.000001", content: "Deploy complete" };
const info: SlackConversationInfo = {
  summary: { id: channelId, kind: "channel", name: "deploys" },
  slackLastReadTs: undefined,
  latestTs: undefined,
  unreadCountDisplay: undefined,
  readable: true,
  degraded: false,
};
const rowInput = { teamId, info: undefined, author, seenTs: undefined };

describe("Slack row unread state", () => {
  it.each([
    { label: "absent info and seen marker", rowTs: "10.000001", expected: true },
    {
      label: "seen marker with absent info",
      rowTs: "10.000001",
      seen: "10.000002",
      expected: false,
    },
    {
      label: "zero timestamp with no markers",
      rowTs: "0.000000",
      latest: "0.000000",
      expected: true,
    },
    {
      label: "zero timestamp with a zero Slack marker",
      rowTs: "0.000000",
      lastRead: "0.000000",
      expected: false,
    },
    {
      label: "zero timestamp with a zero seen marker",
      rowTs: "0.000000",
      seen: "0.000000",
      expected: false,
    },
    {
      label: "both markers before the row",
      rowTs: "10.000001",
      latest: "9.999999",
      lastRead: "9.999999",
      seen: "10.000000",
      expected: true,
    },
    {
      label: "Slack marker equal to the row",
      rowTs: "10.000001",
      latest: "9.999999",
      lastRead: "10.000001",
      seen: "9.999999",
      expected: false,
    },
    {
      label: "seen marker equal to the row",
      rowTs: "10.000001",
      latest: "9.999999",
      lastRead: "10.000000",
      seen: "10.000001",
      expected: false,
    },
    {
      label: "Slack marker after the latest",
      rowTs: "9.999999",
      latest: "10.000001",
      lastRead: "10.000002",
      seen: "9.999999",
      expected: false,
    },
    {
      label: "info latest newer than the row and both markers",
      rowTs: "9.999999",
      latest: "10.000002",
      lastRead: "10.000000",
      seen: "10.000001",
      expected: true,
    },
    {
      label: "seen marker equal to the info latest",
      rowTs: "9.999999",
      latest: "10.000002",
      lastRead: "10.000000",
      seen: "10.000002",
      expected: false,
    },
    {
      label: "Slack marker equal to the info latest with no seen marker",
      rowTs: "9.999999",
      latest: "10.000002",
      lastRead: "10.000002",
      expected: false,
    },
    {
      label: "seen marker after the info latest with no Slack marker",
      rowTs: "9.999999",
      latest: "10.000002",
      seen: "10.000003",
      expected: false,
    },
    {
      label: "one microsecond at the largest timestamp",
      rowTs: "999999999999.999998",
      latest: "999999999999.999999",
      lastRead: "999999999999.999998",
      seen: "999999999999.999998",
      expected: true,
    },
  ] as const)("uses the contracts rule for $label", (testCase) => {
    const { rowTs, expected } = testCase;
    const decodeOptional = (value: string | undefined) =>
      value === undefined ? undefined : SlackTs.make(value);
    const conversationInfo =
      "latest" in testCase || "lastRead" in testCase
        ? {
            ...info,
            latestTs: decodeOptional("latest" in testCase ? testCase.latest : undefined),
            slackLastReadTs: decodeOptional("lastRead" in testCase ? testCase.lastRead : undefined),
          }
        : undefined;
    const input = {
      ...rowInput,
      info: conversationInfo,
      seenTs: decodeOptional("seen" in testCase ? testCase.seen : undefined),
    };
    expect(
      rowFromSearchMessage({ ...input, message: { ...message, message_ts: rowTs } }).unread,
    ).toBe(expected);
    expect(rowFromHistoryMessage({ ...input, channelId, message: { ts: rowTs } }).unread).toBe(
      expected,
    );
  });

  const groupInfo: SlackConversationInfo = {
    ...info,
    summary: { id: SlackChannelId.make("GGROUP"), kind: "group-dm", name: null },
  };
  const groupMessage = { channel_id: "GGROUP", message_ts: "10.000001" };

  const countCases: ReadonlyArray<{
    label: string;
    options: { withUnreadCount?: boolean };
    markers: Partial<Pick<SlackConversationInfo, "degraded" | "unreadCountDisplay">>;
    seenTs: string | undefined;
    expected: number | null;
  }> = [
    {
      label: "a known unread count",
      options: { withUnreadCount: true },
      markers: { unreadCountDisplay: 7 },
      seenTs: undefined,
      expected: 7,
    },
    {
      label: "a known count on a read row",
      options: { withUnreadCount: true },
      markers: { unreadCountDisplay: 7 },
      seenTs: "10.000001",
      expected: 0,
    },
    {
      label: "a zero count on an unread row",
      options: { withUnreadCount: true },
      markers: { unreadCountDisplay: 0 },
      seenTs: undefined,
      expected: 0,
    },
    {
      label: "an unknown count on an unread row",
      options: { withUnreadCount: true },
      markers: {},
      seenTs: undefined,
      expected: null,
    },
    {
      label: "an unknown count on a read row",
      options: { withUnreadCount: true },
      markers: {},
      seenTs: "10.000001",
      expected: null,
    },
    {
      label: "a degraded unread row",
      options: { withUnreadCount: true },
      markers: { degraded: true, unreadCountDisplay: 7 },
      seenTs: undefined,
      expected: null,
    },
    {
      label: "a degraded read row",
      options: { withUnreadCount: true },
      markers: { degraded: true, unreadCountDisplay: 7 },
      seenTs: "10.000001",
      expected: null,
    },
    {
      label: "an absent option",
      options: {},
      markers: { unreadCountDisplay: 7 },
      seenTs: undefined,
      expected: null,
    },
    {
      label: "an explicitly disabled option",
      options: { withUnreadCount: false },
      markers: { unreadCountDisplay: 7 },
      seenTs: undefined,
      expected: null,
    },
  ];

  it.each(countCases)(
    "sets the unread count for $label",
    ({ options, markers, seenTs, expected }) => {
      const input = {
        ...rowInput,
        ...options,
        info: { ...groupInfo, ...markers },
        seenTs: seenTs === undefined ? undefined : SlackTs.make(seenTs),
      };
      expect(rowFromSearchMessage({ ...input, message: groupMessage }).unreadCount).toBe(expected);
      expect(
        rowFromHistoryMessage({
          ...input,
          channelId: groupInfo.summary.id,
          message: { ts: groupMessage.message_ts },
        }).unreadCount,
      ).toBe(expected);
    },
  );
});

describe("Slack row fields", () => {
  it("uses the search permalink and its thread timestamp", () => {
    const permalink =
      "https://example.slack.com/archives/CDEPLOYS/p10000001?cid=CDEPLOYS&thread_ts=9%2E999999";
    expect(
      rowFromSearchMessage({
        ...rowInput,
        reason: "thread",
        teamId: undefined,
        message: { ...message, channel_name: "deploys", team_id: "TSEARCH", permalink },
      }),
    ).toStrictEqual({
      key: "CDEPLOYS@10.000001",
      ref: { channelId: "CDEPLOYS", threadTs: "9.999999" },
      conversation: { id: "CDEPLOYS", kind: "channel", name: "deploys", teamId: "TSEARCH" },
      author,
      ts: "10.000001",
      preview: "Deploy complete",
      reason: "thread",
      unread: true,
      unreadCount: null,
      readable: true,
      permalink,
    });
  });

  it("prefers the explicit search thread timestamp and builds a link for an empty permalink", () => {
    expect(
      rowFromSearchMessage({
        ...rowInput,
        message: { ...message, permalink: "", team_id: "invalid" },
        threadTs: SlackTs.make("9.000000"),
      }),
    ).toMatchObject({
      ref: { channelId: "CDEPLOYS", threadTs: "9.000000" },
      permalink: "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-9.000000",
    });
  });

  it("uses a search result's workspace for the fallback link when the connection has no team id", () => {
    expect(
      rowFromSearchMessage({
        ...rowInput,
        teamId: undefined,
        message: { ...message, team_id: "TSEARCH" },
      }).permalink,
    ).toBe("https://app.slack.com/client/TSEARCH/CDEPLOYS");
  });

  it("formats search content as a one-line preview", () => {
    expect(
      rowFromSearchMessage({
        ...rowInput,
        message: {
          ...message,
          content:
            "  Hi <@UADA|Ada Park>\nsee <#CDEPLOYS|deploys> &amp; <https://example.com|the log> ",
        },
      }).preview,
    ).toBe("Hi @Ada Park see #deploys & the log");
  });

  it.each([
    ["the exact limit", "x".repeat(160), "x".repeat(160)],
    ["one character past the limit", "x".repeat(161), `${"x".repeat(159)}…`],
  ])("truncates a history preview at %s", (_label, text, expected) => {
    expect(
      rowFromHistoryMessage({ ...rowInput, channelId, message: { ts: "10.000001", text } }).preview,
    ).toBe(expected);
  });

  it("prefers resolved history text and uses thread and reply metadata", () => {
    expect(
      rowFromHistoryMessage({
        ...rowInput,
        channelId,
        info,
        message: {
          ts: "10.000001",
          thread_ts: "9.999999",
          text: "<@UADA>",
          text_resolved: "Hey <@UADA|Ada Park>\nplease review",
          reply_count: 0,
        },
        reason: "thread",
      }),
    ).toStrictEqual({
      key: "CDEPLOYS@10.000001",
      ref: { channelId: "CDEPLOYS", threadTs: "9.999999" },
      conversation: { id: "CDEPLOYS", kind: "channel", name: "deploys", teamId: "TTEAM" },
      author,
      ts: "10.000001",
      preview: "Hey @Ada Park please review",
      reason: "thread",
      unread: true,
      unreadCount: null,
      readable: true,
      permalink: "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-9.999999",
      replyCount: 0,
    });
  });

  it("uses a history permalink thread when the history message lacks a valid thread timestamp", () => {
    const permalink = "https://example.slack.com/archives/CDEPLOYS/p10000001?thread_ts=9.999999";
    expect(
      rowFromHistoryMessage({
        ...rowInput,
        channelId,
        message: { ts: "10.000001", thread_ts: "invalid" },
        permalink,
      }),
    ).toMatchObject({ ref: { channelId: "CDEPLOYS", threadTs: "9.999999" }, permalink });
  });

  it("keeps an empty resolved history text and uses empty previews for missing content", () => {
    expect(
      rowFromHistoryMessage({
        ...rowInput,
        channelId,
        message: { ts: "10.000001", text_resolved: "", text: "Raw" },
      }).preview,
    ).toBe("");
    expect(
      rowFromHistoryMessage({
        ...rowInput,
        channelId,
        message: { ts: "10.000001" },
      }).preview,
    ).toBe("");
    expect(
      rowFromSearchMessage({
        ...rowInput,
        message: { channel_id: channelId, message_ts: "10.000001" },
      }).preview,
    ).toBe("");
  });

  it("keeps unreadable rows linkable without exposing preview text", () => {
    expect(
      unreadableRow({
        channelId,
        ts: SlackTs.make("10.000001"),
        threadTs: SlackTs.make("9.999999"),
        teamId,
        reason: "mention",
        author,
      }),
    ).toStrictEqual({
      key: "CDEPLOYS@10.000001",
      ref: { channelId: "CDEPLOYS", threadTs: "9.999999" },
      conversation: { id: "CDEPLOYS", kind: "channel", name: null, teamId: "TTEAM" },
      author,
      ts: "10.000001",
      preview: "",
      reason: "mention",
      unread: false,
      unreadCount: null,
      readable: false,
      permalink: "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-9.999999",
    });
    const gone = { ...info, readable: false, unreadCountDisplay: 3 };
    expect(
      rowFromSearchMessage({ ...rowInput, info: gone, message, withUnreadCount: true }),
    ).toMatchObject({ readable: false, unread: false, unreadCount: null });
    expect(
      rowFromHistoryMessage({
        ...rowInput,
        info: gone,
        channelId,
        message: { ts: "10.000001", text: "x" },
        withUnreadCount: true,
      }),
    ).toMatchObject({ readable: false, unread: false, unreadCount: null });
  });

  it.each(["", "-1.000000", "10.1", "1000000000000.000000"])(
    "rejects the invalid required row timestamp %j",
    (ts) => {
      expect(() =>
        rowFromSearchMessage({ ...rowInput, message: { ...message, message_ts: ts } }),
      ).toThrow(Schema.SchemaError);
      expect(() => rowFromHistoryMessage({ ...rowInput, channelId, message: { ts } })).toThrow(
        Schema.SchemaError,
      );
    },
  );

  it("rejects a search hit with an invalid channel id", () => {
    expect(() =>
      rowFromSearchMessage({
        ...rowInput,
        message: { ...message, channel_id: "invalid" },
      }),
    ).toThrow(Schema.SchemaError);
  });
});

describe("Slack reader messages", () => {
  it("retains full mrkdwn, thread metadata, reply count, and attachments", () => {
    const text = `Hey <@UADA|Ada Park>\n<https://example.com|link> ${"x".repeat(160)}`;
    expect(
      messageFromHistory({
        author,
        message: {
          ts: "10.000001",
          thread_ts: "9.999999",
          text: "<@UADA>",
          text_resolved: text,
          reply_count: 2,
          latest_reply: "10.000002",
          files: [{ name: "deploy.txt", permalink: "https://example.slack.com/files/FDEPLOY" }],
        },
      }),
    ).toStrictEqual({
      ts: "10.000001",
      threadTs: "9.999999",
      author,
      text,
      replyCount: 2,
      latestReplyTs: "10.000002",
      files: [{ name: "deploy.txt", permalink: "https://example.slack.com/files/FDEPLOY" }],
    });
  });

  it("falls back to raw text and omits malformed optional timestamps", () => {
    expect(
      messageFromHistory({
        author: null,
        message: {
          ts: "10.000001",
          text: "<https://example.com|link>",
          thread_ts: "",
          latest_reply: "bad",
          files: [{ permalink: "https://example.slack.com/files/FDEPLOY" }, { name: "notes" }],
        },
      }),
    ).toStrictEqual({
      ts: "10.000001",
      author: null,
      text: "<https://example.com|link>",
      files: [
        { name: "", permalink: "https://example.slack.com/files/FDEPLOY" },
        { name: "notes" },
      ],
    });
  });

  it("defaults missing text and files for a minimal response", () => {
    expect(messageFromHistory({ author: null, message: { ts: "0.000000" } })).toStrictEqual({
      ts: "0.000000",
      author: null,
      text: "",
      files: [],
    });
  });
});

describe("Slack row helpers", () => {
  it.each([
    ["DADA", "dm"],
    ["GGROUP", "group-dm"],
    ["CDEPLOYS", "channel"],
  ])("classifies the %s prefix as %s", (id, kind) => {
    expect(conversationKindFromId(SlackChannelId.make(id))).toBe(kind);
  });

  it.each([
    [undefined, undefined],
    ["", undefined],
    ["invalid?thread_ts=1.000000", undefined],
    ["https://example.slack.com/archives/CDEPLOYS", undefined],
    ["https://example.slack.com/?thread_ts=", undefined],
    ["https://example.slack.com/?thread_ts=10.1", undefined],
    ["https://example.slack.com/?thread_ts=-1.000000", undefined],
    ["https://example.slack.com/?thread_ts=0.000000", "0.000000"],
    ["https://example.slack.com/?thread_ts=999999999999.999999", "999999999999.999999"],
    ["https://example.slack.com/?thread_ts=1000000000000.000000", undefined],
  ])("reads the thread timestamp from %j", (permalink, expected) => {
    expect(threadTsFromPermalink(permalink)).toBe(expected);
  });

  it.each([
    ["0.000000", "-0.000001", "0.000001"],
    ["0.000001", "0.000000", "0.000002"],
    ["9.999999", "9.999998", "10.000000"],
    ["10.000000", "9.999999", "10.000001"],
    ["999999999999.999998", "999999999999.999997", "999999999999.999999"],
    ["999999999999.999999", "999999999999.999998", "1000000000000.000000"],
  ])("moves %s exactly one microsecond in either direction", (input, before, after) => {
    const ts = SlackTs.make(input);
    expect(tsBefore(ts)).toBe(before);
    expect(tsAfter(ts)).toBe(after);
  });
});

const photo = "https://avatars.slack-edge.com/ada_72.png";
const person = (overrides: Partial<SlackStoredPerson> & Pick<SlackStoredPerson, "id">) => ({
  name: null,
  displayName: null,
  realName: null,
  avatarUrl: null,
  isBot: false,
  deleted: false,
  updatedAt: 0,
  ...overrides,
});
const people = new Map<string, SlackStoredPerson>([
  ["UADA", person({ id: "UADA", name: "Ada Park", avatarUrl: photo })],
  ["UBEN", person({ id: "UBEN", displayName: " ", realName: "Ben Ortiz" })],
  ["UBOT", person({ id: "UBOT", name: "Deploy Bot", isBot: true })],
]);
const stored = (overrides: Partial<SlackStoredMessage> = {}): SlackStoredMessage => ({
  channelId,
  ts: "10.000001",
  threadTs: null,
  userId: "UADA",
  authorName: null,
  text: "Deploy complete",
  subtype: null,
  files: [],
  reactions: [],
  replyCount: 0,
  replyUserIds: [],
  latestReplyTs: null,
  editedTs: null,
  permalink: null,
  fetchedAt: 5,
  ...overrides,
});
const adaWithPhoto = { ...author, avatarUrl: photo };

describe("Slack stored records", () => {
  it("stores a history message with its bot marker, reactions, replies, edit and files", () => {
    expect(
      storedMessageFromHistory(
        channelId,
        {
          ts: "10.000001",
          thread_ts: "9.000000",
          user: "UBOT",
          bot_id: "BDEPLOY",
          author_name: "Deploy Bot",
          text: "<@UADA>",
          text_resolved: "@Ada Park",
          reply_count: 2,
          reply_users: ["UADA", "UBEN"],
          latest_reply: "10.000003",
          reactions: [
            { name: "tada", count: 2, users: ["UADA"] },
            { name: "eyes", count: 1 },
          ],
          edited: { ts: "10.000002" },
          files: [{ name: "log.txt", permalink: "https://example.slack.com/files/F1" }, {}],
        },
        7,
      ),
    ).toStrictEqual({
      channelId,
      ts: "10.000001",
      threadTs: "9.000000",
      userId: "UBOT",
      authorName: "Deploy Bot",
      text: "@Ada Park",
      subtype: "bot_message",
      files: [{ name: "log.txt", permalink: "https://example.slack.com/files/F1" }, { name: "" }],
      reactions: [
        { name: "tada", count: 2, userIds: ["UADA"] },
        { name: "eyes", count: 1, userIds: [] },
      ],
      replyCount: 2,
      replyUserIds: ["UADA", "UBEN"],
      latestReplyTs: "10.000003",
      editedTs: "10.000002",
      permalink: null,
      fetchedAt: 7,
    });
  });

  it.each([
    { label: "an invalid timestamp", message: { ts: "10.1" }, expected: undefined },
    {
      label: "an empty user and malformed thread timestamp",
      message: { ts: "10.000001", user: "", thread_ts: "bad" },
      expected: { userId: null, threadTs: null, subtype: null, replyCount: 0 },
    },
  ])("stores $label", ({ message, expected }) => {
    const result = storedMessageFromHistory(channelId, message, 0);
    if (expected === undefined) expect(result).toBeUndefined();
    else expect(result).toMatchObject(expected);
  });

  it("stores a search hit with its thread, bot marker and permalink", () => {
    expect(
      storedMessageFromSearch(
        {
          ...message,
          author_user_id: "UBOT",
          author_name: "Deploy Bot",
          is_author_bot: true,
          permalink: "https://example.slack.com/archives/CDEPLOYS/p10000001",
        },
        SlackTs.make("9.000000"),
        3,
      ),
    ).toStrictEqual(
      stored({
        threadTs: "9.000000",
        userId: "UBOT",
        authorName: "Deploy Bot",
        subtype: "bot_message",
        permalink: "https://example.slack.com/archives/CDEPLOYS/p10000001",
        fetchedAt: 3,
      }),
    );
  });

  it.each([
    { label: "a directory person with a photo", message: {}, expected: adaWithPhoto },
    {
      label: "an inline name over the directory's",
      message: { authorName: " Ada (guest) " },
      expected: { ...adaWithPhoto, name: "Ada (guest)" },
    },
    {
      label: "a real name when the display name is blank",
      message: { userId: "UBEN" },
      expected: { id: "UBEN", name: "Ben Ortiz", isBot: false },
    },
    {
      label: "a directory bot",
      message: { userId: "UBOT" },
      expected: { id: "UBOT", name: "Deploy Bot", isBot: true },
    },
    {
      label: "a person missing from the directory",
      message: { userId: "UGHOST" },
      expected: { id: "UGHOST", name: null, isBot: false },
    },
    {
      label: "a bot post with no user",
      message: { userId: null, subtype: "bot_message" },
      expected: { name: null, isBot: true },
    },
    { label: "no author", message: { userId: null }, expected: null },
  ])("shows $label as the author", ({ message: overrides, expected }) => {
    expect(storedMessageAuthor(stored(overrides), people)).toStrictEqual(expected);
  });

  it("returns reactions marked mine for the connected user and the first three reply people", () => {
    const record = stored({
      threadTs: "10.000001",
      reactions: [
        { name: "tada", count: 3, userIds: ["UBEN", "UME"] },
        { name: "eyes", count: 0, userIds: [] },
      ],
      replyCount: 5,
      replyUserIds: ["UBEN", "invalid", "UADA", "UGHOST", "UBOT"],
      latestReplyTs: "10.000009",
      files: [{ name: "log.txt" }],
    });
    expect(
      messageFromStored({ message: record, people, me: SlackUserId.make("UME") }),
    ).toStrictEqual({
      ts: "10.000001",
      threadTs: "10.000001",
      author: adaWithPhoto,
      text: "Deploy complete",
      replyCount: 5,
      latestReplyTs: "10.000009",
      reactions: [
        { name: "tada", count: 3, mine: true },
        { name: "eyes", count: 0, mine: false },
      ],
      replyPeople: [{ id: "UBEN", name: "Ben Ortiz", isBot: false }, adaWithPhoto],
      files: [{ name: "log.txt" }],
    });
    expect(
      messageFromStored({ message: record, people, me: undefined }).reactions?.map(
        (reaction) => reaction.mine,
      ),
    ).toStrictEqual([false, false]);
  });

  it("omits reactions, reply people and a zero reply count from a plain message", () => {
    expect(messageFromStored({ message: stored(), people, me: undefined })).toStrictEqual({
      ts: "10.000001",
      author: adaWithPhoto,
      text: "Deploy complete",
      files: [],
    });
  });

  it("keeps a channel row on the channel when its newest message starts a thread", () => {
    const row = rowFromStoredMessage({
      teamId,
      info,
      author: adaWithPhoto,
      seenTs: undefined,
      userNames: new Map([["UBEN", "Ben Ortiz"]]),
      channelId,
      threadTs: undefined,
      message: stored({ threadTs: "10.000001", replyCount: 2, text: "Ask <@UBEN>" }),
    });
    expect(row).toStrictEqual({
      key: "CDEPLOYS@10.000001",
      ref: { channelId },
      conversation: { ...info.summary, teamId },
      author: adaWithPhoto,
      ts: "10.000001",
      preview: "Ask @Ben Ortiz",
      unread: true,
      unreadCount: null,
      readable: true,
      permalink: "https://app.slack.com/client/TTEAM/CDEPLOYS",
    });
  });

  it("names a DM after its person when the stored name is missing", () => {
    const dm: SlackStoredConversation = {
      id: "DADA",
      kind: "dm",
      name: null,
      topic: null,
      teamId: "TTEAM",
      dmUserId: "UADA",
      lastReadTs: "9.000000",
      unreadCount: 2,
      latestTs: "bad",
      readable: true,
      updatedAt: 0,
    };
    expect(conversationInfoFromStored(SlackChannelId.make("DADA"), dm, people)).toStrictEqual({
      summary: { id: "DADA", kind: "dm", name: "Ada Park", teamId: "TTEAM" },
      slackLastReadTs: "9.000000",
      latestTs: undefined,
      unreadCountDisplay: 2,
      readable: true,
      degraded: false,
    });
    expect(
      conversationInfoFromStored(
        channelId,
        { ...dm, kind: "channel", name: "deploys", topic: "Ship" },
        people,
      ).summary.name,
    ).toBe("deploys");
  });
});
