import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SlackStreamSnapshot, SlackToolResponses, SlackTrigger } from "./SlackGateway.ts";

const decoders = {
  slack_search: Schema.decodeUnknownSync(SlackToolResponses.slack_search),
  slack_get_channel_history: Schema.decodeUnknownSync(SlackToolResponses.slack_get_channel_history),
  slack_get_thread_replies: Schema.decodeUnknownSync(SlackToolResponses.slack_get_thread_replies),
  slack_get_channel_info: Schema.decodeUnknownSync(SlackToolResponses.slack_get_channel_info),
  slack_list_channels: Schema.decodeUnknownSync(SlackToolResponses.slack_list_channels),
  slack_get_user_profile: Schema.decodeUnknownSync(SlackToolResponses.slack_get_user_profile),
  slack_get_users: Schema.decodeUnknownSync(SlackToolResponses.slack_get_users),
  slack_stream_ticket: Schema.decodeUnknownSync(SlackToolResponses.slack_stream_ticket),
};

const message = {
  ts: "10.000001",
  thread_ts: "9.000001",
  user: "U0000000001",
  bot_id: "B0000000001",
  author_name: "Ada Park",
  text: "Deploy complete",
  text_resolved: "Deploy complete",
  reply_count: 2,
  latest_reply: "10.000002",
  last_read: "9.000001",
  files: [{ name: "deploy.txt", permalink: "https://example.slack.com/files/F0000000001" }],
};

describe("SlackToolResponses", () => {
  it.each([
    [
      "slack_search",
      {
        results: {
          messages: [
            {
              author_name: "Ada Park",
              author_user_id: "U0000000001",
              channel_id: "C0000000001",
              channel_name: "deploys",
              content: "Deploy complete",
              is_author_bot: false,
              message_ts: "10.000001",
              permalink: "https://example.slack.com/archives/C0000000001/p10000001",
              team_id: "T0000000001",
            },
          ],
        },
        response_metadata: { next_cursor: "search-page-2" },
      },
    ],
    [
      "slack_get_channel_history",
      { messages: [message], has_more: true, response_metadata: { next_cursor: "history-page-2" } },
    ],
    [
      "slack_get_thread_replies",
      { messages: [message], has_more: false, response_metadata: { next_cursor: "" } },
    ],
    [
      "slack_get_channel_info",
      {
        channel: {
          id: "D0000000001",
          name: "ada",
          is_im: true,
          is_mpim: false,
          is_private: true,
          is_channel: false,
          user: "U0000000001",
          last_read: "9.000001",
          latest: { ts: "10.000001", user: "U0000000001", text: "Deploy complete" },
          unread_count_display: 1,
          topic: { value: "" },
          purpose: { value: "Release coordination" },
        },
      },
    ],
    [
      "slack_list_channels",
      {
        channels: [
          {
            id: "C0000000001",
            name: "deploys",
            is_im: false,
            is_mpim: false,
            is_private: false,
            user: "U0000000001",
          },
        ],
      },
    ],
    [
      "slack_get_user_profile",
      { profile: { display_name: "Ada", real_name: "Ada Park", bot_id: "B0000000001" } },
    ],
    [
      "slack_get_users",
      {
        members: [
          {
            id: "U0000000001",
            name: "ada",
            real_name: "Ada Park",
            is_bot: false,
            profile: { display_name: "Ada" },
          },
        ],
      },
    ],
    [
      "slack_stream_ticket",
      {
        ticket: "fake-stream-ticket",
        stream_url: "https://example.slack.com/stream",
        user_id: "U0000000001",
        team_id: "T0000000001",
        expires_in: 60,
      },
    ],
  ] as const)("retains the fields used by %s", (tool, response) => {
    expect(decoders[tool](response)).toStrictEqual(response);
  });

  it.each([
    [
      "slack_search",
      { results: { messages: [{ channel_id: "C0000000001", message_ts: "10.000001" }] } },
      {
        future_field: 1,
        results: {
          future_field: 2,
          messages: [{ channel_id: "C0000000001", message_ts: "10.000001", future_field: 3 }],
        },
      },
    ],
    [
      "slack_get_channel_info",
      { channel: { id: "C0000000001" } },
      { future_field: 1, channel: { id: "C0000000001", future_field: 2 } },
    ],
    [
      "slack_get_channel_info",
      { channel: { id: "C0000000001", topic: {}, purpose: {} } },
      {
        future_field: 1,
        channel: {
          id: "C0000000001",
          topic: { creator: "U0000000001" },
          purpose: { last_set: 10 },
          future_field: 2,
        },
      },
    ],
    [
      "slack_list_channels",
      { channels: [{ id: "C0000000001" }] },
      { future_field: 1, channels: [{ id: "C0000000001", future_field: 2 }] },
    ],
    ["slack_get_user_profile", { profile: {} }, { future_field: 1, profile: { future_field: 2 } }],
    [
      "slack_get_users",
      { members: [{ id: "U0000000001" }] },
      { future_field: 1, members: [{ id: "U0000000001", future_field: 2 }] },
    ],
    [
      "slack_stream_ticket",
      {
        ticket: "fake-stream-ticket",
        stream_url: "https://example.slack.com/stream",
        user_id: "U0000000001",
      },
      {
        future_field: 1,
        ticket: "fake-stream-ticket",
        stream_url: "https://example.slack.com/stream",
        user_id: "U0000000001",
      },
    ],
  ] as const)(
    "%s needs only its identity fields and ignores unknown keys",
    (tool, identityOnly, withUnknownKeys) => {
      expect(decoders[tool](identityOnly)).toStrictEqual(identityOnly);
      expect(decoders[tool](withUnknownKeys)).toStrictEqual(identityOnly);
    },
  );

  it.each([
    "slack_search",
    "slack_get_channel_info",
    "slack_list_channels",
    "slack_get_user_profile",
    "slack_get_users",
  ] as const)("accepts an empty %s response", (tool) => {
    expect(decoders[tool]({})).toStrictEqual({});
  });

  it.each([
    [
      "a search hit without channel_id",
      "slack_search",
      { results: { messages: [{ message_ts: "10.000001" }] } },
    ],
    [
      "a search hit without message_ts",
      "slack_search",
      { results: { messages: [{ channel_id: "C0000000001" }] } },
    ],
    ["a channel without id", "slack_get_channel_info", { channel: { name: "deploys" } }],
    [
      "a channel with a non-string topic value",
      "slack_get_channel_info",
      { channel: { id: "C0000000001", topic: { value: 123 } } },
    ],
    [
      "a channel with a non-object purpose",
      "slack_get_channel_info",
      { channel: { id: "C0000000001", purpose: "Release coordination" } },
    ],
    ["a listed channel without id", "slack_list_channels", { channels: [{ name: "deploys" }] }],
    ["a member without id", "slack_get_users", { members: [{ name: "ada" }] }],
    [
      "a ticket without ticket",
      "slack_stream_ticket",
      { stream_url: "https://example.slack.com/stream", user_id: "U0000000001" },
    ],
    [
      "a ticket without stream_url",
      "slack_stream_ticket",
      { ticket: "fake-stream-ticket", user_id: "U0000000001" },
    ],
    [
      "a ticket without user_id",
      "slack_stream_ticket",
      { ticket: "fake-stream-ticket", stream_url: "https://example.slack.com/stream" },
    ],
  ] as const)("rejects %s", (_name, tool, response) => {
    expect(() => decoders[tool](response)).toThrow();
  });

  it("drops unknown root and nested fields while accepting messages without text_resolved", () => {
    const decode = decoders.slack_get_channel_history;
    expect(
      decode({
        future_field: ["unused"],
        messages: [{ ts: "10.000001", text: "Deploy complete", unused: { nested: true } }],
      }),
    ).toStrictEqual({ messages: [{ ts: "10.000001", text: "Deploy complete" }] });
  });

  it("accepts an empty history with metadata that omits the cursor", () => {
    const decode = decoders.slack_get_channel_history;
    expect(decode({ messages: [], response_metadata: {} })).toStrictEqual({
      messages: [],
      response_metadata: {},
    });
  });

  it("rejects a message without an identity or with a malformed known field", () => {
    const decode = decoders.slack_get_channel_history;
    expect(() => decode({ messages: [{ text: "Missing timestamp" }] })).toThrow();
    expect(() => decode({ messages: [{ ts: "10.000001", reply_count: "two" }] })).toThrow();
  });

  it("decodes every profile photo size and the profile names from slack_get_users", () => {
    const profile = {
      display_name: "Ada",
      real_name: "Ada Park",
      email: "ada@example.com",
      image_24: "https://avatars.slack-edge.com/ada_24.png",
      image_32: "https://avatars.slack-edge.com/ada_32.png",
      image_48: "https://avatars.slack-edge.com/ada_48.png",
      image_72: "https://avatars.slack-edge.com/ada_72.png",
      image_192: "https://avatars.slack-edge.com/ada_192.png",
      image_512: "https://avatars.slack-edge.com/ada_512.png",
    };
    const decoded = decoders.slack_get_users({
      members: [{ id: "U0000000001", deleted: true, profile }],
    });
    expect(decoded.members).toStrictEqual([{ id: "U0000000001", deleted: true, profile }]);
  });

  it("rejects a profile photo that is not a string", () => {
    expect(() =>
      decoders.slack_get_users({ members: [{ id: "U0000000001", profile: { image_72: 72 } }] }),
    ).toThrow();
  });

  it.each(["slack_get_channel_history", "slack_get_thread_replies"] as const)(
    "decodes reactions, reply people and the edit marker on a %s message",
    (tool) => {
      const withExtras = {
        ts: "10.000001",
        reply_count: 2,
        reply_users: ["U0000000002", "U0000000003"],
        edited: { ts: "10.000009" },
        reactions: [
          { name: "tada", count: 3, users: ["U0000000001", "U0000000002", "U0000000003"] },
          { name: "eyes", count: 0 },
        ],
      };
      expect(decoders[tool]({ messages: [withExtras] }).messages).toStrictEqual([withExtras]);
    },
  );

  it("drops unknown reaction and edit keys", () => {
    const decoded = decoders.slack_get_channel_history({
      messages: [
        {
          ts: "10.000001",
          edited: { ts: "10.000009", user: "U0000000001" },
          reactions: [{ name: "tada", count: 1, users: [], future_field: true }],
        },
      ],
    });
    expect(decoded.messages).toStrictEqual([
      {
        ts: "10.000001",
        edited: { ts: "10.000009" },
        reactions: [{ name: "tada", count: 1, users: [] }],
      },
    ]);
  });

  it.each([
    ["a negative reaction count", { reactions: [{ name: "tada", count: -1 }] }],
    ["a fractional reaction count", { reactions: [{ name: "tada", count: 1.5 }] }],
    ["a reaction without a name", { reactions: [{ count: 1 }] }],
    ["reply users that are not strings", { reply_users: [1] }],
  ])("rejects a message with %s", (_name, fields) => {
    expect(() =>
      decoders.slack_get_channel_history({ messages: [{ ts: "10.000001", ...fields }] }),
    ).toThrow();
  });
});

describe("Slack event payloads", () => {
  it("decodes a snapshot with or without a workspace", () => {
    const decode = Schema.decodeUnknownSync(SlackStreamSnapshot);
    expect(decode({ user_id: "U0000000001" })).toEqual({ user_id: "U0000000001" });
    expect(decode({ user_id: "U0000000001", team_id: "T0000000001" })).toEqual({
      user_id: "U0000000001",
      team_id: "T0000000001",
    });
  });

  it("retains message trigger reasons and accepts reaction triggers without reasons", () => {
    const decode = Schema.decodeUnknownSync(SlackTrigger);
    const messageTrigger = {
      type: "trigger",
      state: {
        event_id: "Ev0000000001",
        event_time: 10,
        kind: "message",
        channel: "C0000000001",
        channel_type: "channel",
        ts: "10.000001",
        thread_ts: "9.000001",
        author: "U0000000001",
        reasons: ["mention", "thread"],
      },
    };
    expect(decode(messageTrigger)).toStrictEqual(messageTrigger);

    const reactionTrigger = {
      type: "trigger",
      state: {
        event_id: "Ev0000000002",
        kind: "reaction_added",
        channel: "C0000000001",
        ts: "10.000001",
      },
    };
    expect(decode(reactionTrigger)).toStrictEqual(reactionTrigger);
  });
});
