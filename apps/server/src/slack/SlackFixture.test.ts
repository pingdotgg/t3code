import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SlackFixture from "./SlackFixture.ts";
import {
  SLACK_READ_TOOLS,
  SlackEventSource,
  SlackGateway,
  SlackStreamSnapshot,
  SlackToolResponses,
  SlackTrigger,
  type SlackToolArgs,
} from "./SlackGateway.ts";
import { SlackWriter } from "./SlackWriter.ts";

const decodeResponse = {
  slack_search: Schema.decodeUnknownSync(SlackToolResponses.slack_search),
  slack_get_channel_history: Schema.decodeUnknownSync(SlackToolResponses.slack_get_channel_history),
  slack_get_thread_replies: Schema.decodeUnknownSync(SlackToolResponses.slack_get_thread_replies),
  slack_get_channel_info: Schema.decodeUnknownSync(SlackToolResponses.slack_get_channel_info),
  slack_list_channels: Schema.decodeUnknownSync(SlackToolResponses.slack_list_channels),
  slack_get_user_profile: Schema.decodeUnknownSync(SlackToolResponses.slack_get_user_profile),
  slack_get_users: Schema.decodeUnknownSync(SlackToolResponses.slack_get_users),
  slack_stream_ticket: Schema.decodeUnknownSync(SlackToolResponses.slack_stream_ticket),
};
const decodeSnapshot = Schema.decodeUnknownSync(SlackStreamSnapshot);
const decodeTrigger = Schema.decodeUnknownSync(SlackTrigger);

const now = 1_800_000_000_123;
const me = "U0000000001";
const ada = "U0000000002";
const ben = "U0000000003";
const bot = "USLACKBOT";
const team = "T0000000001";
const deploys = "C0000000001";
const design = "C0000000002";
const incidents = "C0000000003";
const adaDm = "D0000000001";
const benDm = "D0000000002";
const groupDm = "G0000000001";
const botDm = "D0000000009";
const connection = {
  streamUrl: "https://fixture.invalid/stream",
  ticket: Redacted.make("fixture-session-ticket"),
  lastEventId: undefined,
};

const calls = {
  slack_stream_ticket: {},
  slack_search: { query: "from:me" },
  slack_get_channel_history: { channel_id: adaDm },
  slack_get_thread_replies: { channel_id: design, thread_ts: "1799994600.123000" },
  slack_get_channel_info: { channel_id: benDm },
  slack_list_channels: {},
  slack_get_user_profile: { user_id: ada },
  slack_get_users: {},
} satisfies SlackToolArgs;

const withFixture = <A, E>(
  state: SlackFixture.SlackFixtureState,
  effect: Effect.Effect<A, E, SlackGateway | SlackEventSource | SlackWriter>,
) => TestClock.setTime(now).pipe(Effect.andThen(Effect.provide(effect, SlackFixture.layer(state))));

describe("SlackFixture", () => {
  it.effect.each(["connected", "reconnecting"] as const)(
    "serves all eight gateway tools with decoded fixture data in %s",
    (state) =>
      withFixture(
        state,
        Effect.gen(function* () {
          const gateway = yield* SlackGateway;
          const outcomes = yield* Effect.forEach(
            SLACK_READ_TOOLS,
            (tool) =>
              gateway
                .call(tool, calls[tool])
                .pipe(
                  Effect.tap((response) =>
                    Effect.sync(() => expect(decodeResponse[tool](response)).toEqual(response)),
                  ),
                ),
            { concurrency: "unbounded" },
          );
          expect(outcomes).toEqual([
            {
              results: {
                messages: [expect.objectContaining({ author_user_id: me, channel_id: design })],
              },
            },
            {
              messages: [
                expect.objectContaining({ ts: "1799999280.123000", user: ada }),
                expect.objectContaining({ ts: "1799992800.123000", user: me }),
              ],
              has_more: false,
            },
            {
              messages: [
                expect.objectContaining({
                  ts: "1799994600.123000",
                  user: me,
                  reply_count: 1,
                  latest_reply: "1799998500.123000",
                }),
                expect.objectContaining({
                  ts: "1799998500.123000",
                  thread_ts: "1799994600.123000",
                  user: "U0000000004",
                }),
              ],
              has_more: false,
            },
            {
              channel: expect.objectContaining({
                id: benDm,
                user: ben,
                last_read: "1799996700.123000",
                unread_count_display: 0,
                latest: expect.objectContaining({ ts: "1799996700.123000" }),
              }),
            },
            {
              channels: expect.arrayContaining([
                expect.objectContaining({ id: deploys, name: "deploys" }),
                expect.objectContaining({ id: design, name: "design-review" }),
                expect.objectContaining({ id: incidents, name: "incidents" }),
              ]),
            },
            { profile: { display_name: "Ada Park", real_name: "Ada Park" } },
            {
              members: [
                expect.objectContaining({ id: me }),
                expect.objectContaining({ id: ada, real_name: "Ada Park" }),
                expect.objectContaining({ id: ben, real_name: "Ben Ortiz" }),
                expect.objectContaining({ id: "U0000000004", real_name: "Chen Wu" }),
                expect.objectContaining({ id: bot, real_name: "Slackbot", is_bot: true }),
              ],
            },
            {
              ticket: "fixture-session-ticket",
              stream_url: "https://fixture.invalid/stream",
              user_id: me,
              team_id: team,
            },
          ]);
        }),
      ),
  );

  it.effect.each([
    [
      { query: "*", channel_types: ["im", "mpim"] },
      [adaDm, groupDm, botDm, benDm, groupDm, groupDm, adaDm, ...Array(5).fill(groupDm)],
    ],
    [{ query: "*", channel_types: ["mpim"] }, Array(8).fill(groupDm)],
    [{ query: "*", channel_types: ["im"] }, [adaDm, botDm, benDm, adaDm]],
    [{ query: "*", channel_types: ["public_channel"] }, []],
    [{ query: "*" }, []],
    [{ query: "in:#design-review is:thread" }, [design]],
    [{ query: "from:me" }, [design]],
    [{ query: "after:yesterday <@U0000000001>" }, [deploys, incidents]],
    [{ query: "PeBbLe" }, [adaDm]],
    [{ query: "unmatched phrase" }, []],
    [{ query: "" }, []],
  ] as const)("selects the expected conversations for %j", ([args, channels]) =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const response = yield* gateway.call("slack_search", args);
        expect(response.results?.messages?.map((message) => message.channel_id)).toEqual(channels);
      }),
    ),
  );

  it.effect("paginates ascending search results without repeating the first result", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const args = { query: "<@U0000000001>", sort_dir: "asc", limit: 1 } as const;
        const first = yield* gateway.call("slack_search", args);
        expect(first.results?.messages?.map(({ channel_id }) => channel_id)).toEqual([incidents]);
        const cursor = first.response_metadata?.next_cursor;
        if (cursor === undefined) throw new Error("Missing cursor for the second search result");
        const next = yield* gateway.call("slack_search", { ...args, cursor });
        expect(next.results?.messages?.map(({ channel_id }) => channel_id)).toEqual([deploys]);
        expect(next.response_metadata?.next_cursor).toBeUndefined();
      }),
    ),
  );

  it.effect("links the exact reply and produces a normal permalink for a mention", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const reply = yield* gateway.call("slack_search", { query: "is:thread" });
        expect(reply.results?.messages).toEqual([
          expect.objectContaining({
            message_ts: "1799998500.123000",
            permalink:
              "https://example.slack.com/archives/C0000000002/p1799998500123000?thread_ts=1799994600.123000&cid=C0000000002",
          }),
        ]);
        const mentions = yield* gateway.call("slack_search", { query: "<@U0000000001>" });
        expect(mentions.results?.messages).toEqual([
          expect.objectContaining({
            message_ts: "1799999760.123000",
            permalink: "https://example.slack.com/archives/C0000000001/p1799999760123000",
            content: expect.stringContaining("<@U0000000001>"),
          }),
          expect.objectContaining({
            channel_id: incidents,
            content: expect.stringContaining("<@U0000000001>"),
          }),
        ]);
      }),
    ),
  );

  it.effect("distinguishes unread, read, missing-scope, and unreadable conversations", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const group = yield* gateway
          .call("slack_get_channel_info", { channel_id: groupDm })
          .pipe(Effect.flip);
        expect(group).toMatchObject({
          _tag: "SlackError",
          reason: "missing-scope",
          neededScope: "mpim:read",
        });
        const groupHistory = yield* gateway.call("slack_get_channel_history", {
          channel_id: groupDm,
        });
        expect(groupHistory.messages).toEqual([
          expect.objectContaining({ user: ben, ts: "1799998920.123000" }),
          expect.objectContaining({ user: ada, ts: "1799996400.123000" }),
          expect.objectContaining({ user: me, ts: "1799996100.123000" }),
          expect.objectContaining({ user: ada, ts: "1799902800.123000" }),
          expect.objectContaining({ user: me, ts: "1799902200.123000" }),
          expect.objectContaining({ user: ben, ts: "1799815200.123000" }),
          expect.objectContaining({ user: ada, ts: "1799814600.123000" }),
          expect.objectContaining({ user: me, ts: "1799726400.123000" }),
        ]);
        const unread = yield* gateway.call("slack_get_channel_info", { channel_id: adaDm });
        expect(unread.channel).toMatchObject({
          id: adaDm,
          user: ada,
          is_im: true,
          last_read: "1799992800.123000",
          latest: { ts: "1799999280.123000" },
          unread_count_display: 1,
        });
        const readMention = yield* gateway.call("slack_get_channel_info", { channel_id: deploys });
        expect(readMention.channel).toMatchObject({
          last_read: "1799999760.123000",
          latest: { ts: "1799999760.123000" },
          topic: { value: "Release train status. Ping <@U0000000002|Ada Park> for rollbacks" },
        });
        const designInfo = yield* gateway.call("slack_get_channel_info", { channel_id: design });
        expect(designInfo.channel).toMatchObject({
          topic: { value: "" },
          purpose: { value: "Share design drafts and coordinate reviews." },
        });
        const incidentInfo = yield* gateway.call("slack_get_channel_info", {
          channel_id: incidents,
        });
        expect(incidentInfo.channel?.id).toBe(incidents);
        expect(incidentInfo.channel).not.toHaveProperty("topic");
        expect(incidentInfo.channel).not.toHaveProperty("purpose");
        const botHistory = yield* gateway
          .call("slack_get_channel_history", { channel_id: botDm })
          .pipe(Effect.flip);
        expect(botHistory).toMatchObject({
          _tag: "SlackError",
          reason: "not-found",
          message: "channel_not_found",
        });
        const botInfo = yield* gateway.call("slack_get_channel_info", { channel_id: botDm });
        expect(botInfo.channel).toMatchObject({ id: botDm, user: bot, is_im: true });
        const botProfile = yield* gateway.call("slack_get_user_profile", { user_id: bot });
        expect(botProfile.profile).toEqual({
          display_name: "Slackbot",
          real_name: "Slackbot",
          bot_id: expect.stringMatching(/^B[A-Z0-9]+$/),
        });
      }),
    ),
  );

  it.effect.each([
    [{ latest: "1799999280.123000" }, ["1799992800.123000"]],
    [{ latest: "1799999280.123001" }, ["1799999280.123000", "1799992800.123000"]],
    [{ oldest: "1799992800.123000" }, ["1799999280.123000"]],
    [{ oldest: "1799992800.122999" }, ["1799999280.123000", "1799992800.123000"]],
    [{ oldest: "1799999280.123000", latest: "1799992800.123000" }, []],
    [{ limit: 0 }, []],
    [{ limit: 1 }, ["1799999280.123000"]],
    [{ limit: 100 }, ["1799999280.123000", "1799992800.123000"]],
    [{ limit: 101 }, ["1799999280.123000", "1799992800.123000"]],
  ] as const)("honors channel history bounds %j", ([args, timestamps]) =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const response = yield* gateway.call("slack_get_channel_history", {
          channel_id: adaDm,
          ...args,
        });
        expect(response.messages?.map(({ ts }) => ts)).toEqual(timestamps);
      }),
    ),
  );

  it.effect.each([
    [{ oldest: "1799994600.123000" }, ["1799998500.123000"]],
    [{ latest: "1799998500.123000" }, ["1799994600.123000"]],
    [{ limit: 0 }, []],
    [{ limit: 1 }, ["1799994600.123000"]],
    [{ limit: 2 }, ["1799994600.123000", "1799998500.123000"]],
    [{ thread_ts: "1799998500.123000" }, []],
    [{ channel_id: deploys }, []],
    [{ thread_ts: "" }, []],
  ] as const)("honors reply identity and bounds %j", ([args, timestamps]) =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const response = yield* gateway.call("slack_get_thread_replies", {
          ...calls.slack_get_thread_replies,
          ...args,
        });
        expect(response.messages?.map(({ ts }) => ts)).toEqual(timestamps);
      }),
    ),
  );

  it.effect.each([
    { limit: -1 },
    { limit: 1.5 },
    { oldest: "" },
    { latest: "no timestamp" },
    { cursor: "not-a-cursor" },
  ])("rejects malformed history bounds %j", (args) =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const error = yield* gateway
          .call("slack_get_channel_history", { channel_id: adaDm, ...args })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "SlackError", reason: "failed" });
      }),
    ),
  );

  it.effect("uses build-time Clock values for stable reads across later calls", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        yield* TestClock.adjust("1 hour");
        const history = yield* gateway.call("slack_get_channel_history", {
          channel_id: adaDm,
          limit: 1,
        });
        expect(history.messages?.map(({ ts }) => ts)).toEqual(["1799999280.123000"]);
        const cursor = history.response_metadata?.next_cursor;
        if (cursor === undefined) throw new Error("Missing cursor for the second message");
        const next = yield* gateway.call("slack_get_channel_history", {
          channel_id: adaDm,
          limit: 1,
          cursor,
        });
        expect(history.has_more).toBe(true);
        expect(next.messages?.map(({ ts }) => ts)).toEqual(["1799992800.123000"]);
        expect(next.has_more).toBe(false);
      }),
    ),
  );

  it.effect("keeps ordered Slack timestamps when the Clock starts at the Unix epoch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      yield* Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const history = yield* gateway.call("slack_get_channel_history", { channel_id: adaDm });
        expect(history.messages?.map(({ ts }) => ts)).toEqual(["344880.000000", "338400.000000"]);
      }).pipe(Effect.provide(SlackFixture.layer("connected")));
    }),
  );

  it.effect("sends retry, snapshot, and one distinct message trigger per Activity row", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const source = yield* SlackEventSource;
        const frames = yield* source.connect(connection).pipe(Stream.take(8), Stream.runCollect);
        const [retry, snapshot, ...messages] = frames;
        expect(retry).toEqual({ _tag: "Retry", millis: 2_000 });
        expect(snapshot).toMatchObject({ _tag: "Event", event: "snapshot" });
        if (snapshot?._tag !== "Event") throw new Error("Missing snapshot event");
        expect(decodeSnapshot(JSON.parse(snapshot.data))).toEqual({
          user_id: me,
          team_id: team,
        });
        const expected = [
          [deploys, "channel", "1799999760.123000", ada, "mention", undefined],
          [incidents, "channel", "1799999580.123000", "U0000000004", "mention", undefined],
          [adaDm, "im", "1799999280.123000", ada, "dm", undefined],
          [groupDm, "mpim", "1799998920.123000", ben, "dm", undefined],
          [design, "channel", "1799998500.123000", "U0000000004", "thread", "1799994600.123000"],
          [botDm, "im", "1799997960.123000", bot, "dm", undefined],
        ];
        const eventIds = messages.map((frame, index) => {
          expect(frame).toMatchObject({ _tag: "Event", event: "message", id: `fx-${index + 1}` });
          if (frame._tag !== "Event") throw new Error("Missing message event");
          const trigger = decodeTrigger(JSON.parse(frame.data));
          expect(trigger.type).toBe("trigger");
          const { state } = trigger;
          expect(state.kind).toBe("message");
          expect([
            state.channel,
            state.channel_type,
            state.ts,
            state.author,
            state.reasons?.[0],
            state.thread_ts,
          ]).toEqual(expected[index]);
          expect(state.reasons).toEqual([expected[index]?.[4]]);
          return state.event_id;
        });
        expect(eventIds.every((id) => id.length > 0)).toBe(true);
        expect(new Set(eventIds).size).toBe(6);
        const repeated = yield* source
          .connect({ ...connection, lastEventId: "fx-6" })
          .pipe(Stream.take(8), Stream.runCollect);
        expect(repeated).toEqual(frames);
      }),
    ),
  );

  it.effect("serves photo URLs for most people and none for Chen Wu", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const { members = [] } = yield* gateway.call("slack_get_users", {});
        const photos = Object.fromEntries(members.map((m) => [m.id, m.profile?.image_72]));
        for (const id of [me, ada, ben, bot]) {
          expect(photos[id]).toMatch(/^data:image\/svg\+xml,/);
        }
        expect(Object.keys(photos)).toContain("U0000000004");
        expect(photos["U0000000004"]).toBeUndefined();
        expect(members.find((m) => m.id === "U0000000004")?.profile).not.toHaveProperty("image_72");
        expect(new Set(Object.values(photos).filter(Boolean)).size).toBe(4);
      }),
    ),
  );

  it.effect("pages the directory by limit and cursor without repeating or dropping people", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const ids: Array<string> = [];
        const pageSizes: Array<number> = [];
        let cursor: string | undefined;
        do {
          const page = yield* gateway.call(
            "slack_get_users",
            cursor === undefined ? { limit: 2 } : { limit: 2, cursor },
          );
          pageSizes.push(page.members?.length ?? 0);
          ids.push(...(page.members ?? []).map((member) => member.id));
          cursor = page.response_metadata?.next_cursor;
        } while (cursor !== undefined);
        expect(pageSizes).toEqual([2, 2, 1]);
        expect(ids).toEqual([me, ada, ben, "U0000000004", bot]);
        const bad = yield* gateway
          .call("slack_get_users", { cursor: "not-a-cursor" })
          .pipe(Effect.flip);
        expect(bad).toMatchObject({ _tag: "SlackError", reason: "failed" });
      }),
    ),
  );

  it.effect("serves reactions with counts and the people who reacted", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const history = yield* gateway.call("slack_get_channel_history", { channel_id: adaDm });
        expect(history.messages?.[0]?.reactions).toEqual([
          { name: "eyes", count: 1, users: [me] },
          { name: "tada", count: 1, users: [ada] },
        ]);
        expect(history.messages?.[1]).not.toHaveProperty("reactions");
        const group = yield* gateway.call("slack_get_channel_history", { channel_id: groupDm });
        expect(group.messages?.[0]?.reactions).toEqual([
          { name: "tada", count: 3, users: [me, ada, "U0000000004"] },
        ]);
        const thread = yield* gateway.call(
          "slack_get_thread_replies",
          calls.slack_get_thread_replies,
        );
        expect(thread.messages?.[0]?.reactions).toEqual([
          { name: "white_check_mark", count: 1, users: ["U0000000004"] },
        ]);
      }),
    ),
  );

  it.effect("lists reply users on a thread parent and on no other message", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const parent = yield* gateway.call("slack_get_channel_history", { channel_id: design });
        expect(parent.messages).toEqual([
          expect.objectContaining({ reply_count: 1, reply_users: ["U0000000004"] }),
        ]);
        const thread = yield* gateway.call(
          "slack_get_thread_replies",
          calls.slack_get_thread_replies,
        );
        expect(thread.messages?.[1]).not.toHaveProperty("reply_users");
        const dm = yield* gateway.call("slack_get_channel_history", { channel_id: adaDm });
        for (const message of dm.messages ?? []) expect(message).not.toHaveProperty("reply_users");
      }),
    ),
  );

  it.effect("spreads the group DM over at least three calendar days", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const group = yield* gateway.call("slack_get_channel_history", { channel_id: groupDm });
        const days = new Set(
          (group.messages ?? []).map(({ ts }) =>
            DateTime.formatIso(DateTime.makeUnsafe(Number(ts.split(".")[0]) * 1_000)).slice(0, 10),
          ),
        );
        expect(days.size).toBeGreaterThanOrEqual(3);
        expect(decodeResponse.slack_get_channel_history(group)).toEqual(group);
      }),
    ),
  );

  it.effect.each([
    ["connected", 8],
    ["empty", 1],
  ] as const)("keeps the %s connection open after exactly %d frames", ([state, length]) =>
    withFixture(
      state,
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* SlackEventSource;
          const frames = yield* source
            .connect(connection)
            .pipe(Stream.take(length), Stream.runCollect);
          expect(frames).toHaveLength(length);
          if (state === "empty") {
            expect(frames).toEqual([
              {
                _tag: "Event",
                event: "snapshot",
                data: JSON.stringify({ user_id: me, team_id: team }),
                id: undefined,
              },
            ]);
          }
          const collected = yield* source
            .connect(connection)
            .pipe(
              Stream.take(length + 1),
              Stream.runCollect,
              Effect.forkScoped({ startImmediately: true }),
            );
          expect(collected.pollUnsafe()).toBeUndefined();
        }),
      ),
    ),
  );

  it.effect("keeps the ticket and serves empty searches, histories, and replies", () =>
    withFixture(
      "empty",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        expect(yield* gateway.call("slack_stream_ticket", {})).toEqual({
          ticket: "fixture-session-ticket",
          stream_url: "https://fixture.invalid/stream",
          user_id: me,
          team_id: team,
        });
        for (const query of ["*", "is:thread", "from:me", "<@U0000000001>", "pebble"]) {
          const result = yield* gateway.call("slack_search", {
            query,
            channel_types: ["im", "mpim"],
          });
          expect(result.results?.messages).toEqual([]);
        }
        for (const channel of [deploys, design, incidents, adaDm, benDm, groupDm, botDm, "D123"]) {
          const history = yield* gateway.call("slack_get_channel_history", { channel_id: channel });
          expect(history).toEqual({ messages: [], has_more: false });
          const replies = yield* gateway.call("slack_get_thread_replies", {
            ...calls.slack_get_thread_replies,
            channel_id: channel,
          });
          expect(replies).toEqual({ messages: [], has_more: false });
        }
      }),
    ),
  );

  for (const [state, reason] of [
    ["not-connected", "missing-tool"],
    ["logged-out", "unauthenticated"],
  ] as const) {
    it.effect.each(SLACK_READ_TOOLS)(`${state} fails %s with ${reason}`, (tool) =>
      withFixture(
        state,
        Effect.gen(function* () {
          const gateway = yield* SlackGateway;
          const call = gateway.call(tool, calls[tool]).pipe(Effect.flip);
          const errors = yield* Effect.all([call, call], { concurrency: "unbounded" });
          expect(errors.map((error) => [error._tag, error.reason])).toEqual([
            ["SlackError", reason],
            ["SlackError", reason],
          ]);
        }),
      ),
    );
  }

  it.effect(
    "drops the reconnecting stream after the connected frames, then fails every later connection before a frame",
    () =>
      withFixture(
        "reconnecting",
        Effect.gen(function* () {
          const source = yield* SlackEventSource;
          const gateway = yield* SlackGateway;
          const connected = yield* Effect.gen(function* () {
            const connectedSource = yield* SlackEventSource;
            return yield* connectedSource
              .connect(connection)
              .pipe(Stream.take(8), Stream.runCollect);
          }).pipe(Effect.provide(SlackFixture.layer("connected")));
          expect(connected).toHaveLength(8);

          const first: Array<unknown> = [];
          const dropped = yield* source.connect(connection).pipe(
            Stream.runForEach((frame) => Effect.sync(() => first.push(frame))),
            Effect.flip,
          );
          expect(first).toEqual(connected);
          expect([dropped._tag, dropped.reason]).toEqual(["SlackError", "unavailable"]);

          const later = yield* Effect.forEach(
            ["fx-6", undefined],
            (lastEventId) =>
              Effect.gen(function* () {
                const frames: Array<unknown> = [];
                const error = yield* source.connect({ ...connection, lastEventId }).pipe(
                  Stream.runForEach((frame) => Effect.sync(() => frames.push(frame))),
                  Effect.flip,
                );
                return [frames.length, error._tag, error.reason];
              }),
            { concurrency: "unbounded" },
          );
          expect(later).toEqual([
            [0, "SlackError", "unavailable"],
            [0, "SlackError", "unavailable"],
          ]);
          const history = yield* gateway.call("slack_get_channel_history", { channel_id: benDm });
          expect(history.messages?.map(({ ts }) => ts)).toEqual(["1799996700.123000"]);
        }),
      ),
  );
  it.effect("accepts a post as the connected user and shows it first in later history", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        yield* TestClock.adjust("5 seconds");
        const posted = yield* post({ channelId: adaDm, text: "Looking now." });
        expect(posted).toEqual({
          ts: "1800000005.123000",
          permalink: "https://example.slack.com/archives/D0000000001/p1800000005123000",
        });
        const history = yield* gateway.call("slack_get_channel_history", { channel_id: adaDm });
        expect(history.messages?.map(({ ts, user, text }) => [ts, user, text])).toEqual([
          ["1800000005.123000", me, "Looking now."],
          ["1799999280.123000", ada, "The pebble sketches are ready to look over."],
          ["1799992800.123000", me, "Can you send over the first round of sketches?"],
        ]);
      }),
    ),
  );

  it.effect("gives two writes in the same millisecond distinct, ordered timestamps", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        const first = yield* post({ channelId: deploys, text: "One" });
        const second = yield* post({ channelId: deploys, text: "Two" });
        expect([first.ts, second.ts]).toEqual(["1800000000.123000", "1800000000.123001"]);
      }),
    ),
  );

  it.effect("accepts a reply, shows it in the thread and counts it on the parent", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const writer = yield* SlackWriter;
        const thread = "1799994600.123000";
        yield* TestClock.adjust("1 second");
        const reply = yield* writer.replyToThread({
          channelId: design,
          threadTs: thread,
          text: "Green it is.",
        });
        expect(reply).toEqual({
          ts: "1800000001.123000",
          permalink: `https://example.slack.com/archives/C0000000002/p1800000001123000?thread_ts=${thread}&cid=C0000000002`,
        });
        const replies = yield* gateway.call("slack_get_thread_replies", {
          channel_id: design,
          thread_ts: thread,
        });
        expect(replies.messages?.map(({ ts, user, text }) => [ts, user, text])).toEqual([
          [thread, me, "Which border works better with these icons?"],
          ["1799998500.123000", "U0000000004", "The green border gives the icons more room."],
          ["1800000001.123000", me, "Green it is."],
        ]);
        expect(replies.messages?.[0]).toMatchObject({
          reply_count: 2,
          latest_reply: "1800000001.123000",
          reply_users: [me, "U0000000004"],
        });
        expect(replies.messages?.[2]).toMatchObject({ thread_ts: thread });
        const channel = yield* gateway.call("slack_get_channel_history", { channel_id: design });
        expect(channel.messages?.map(({ ts }) => ts)).toEqual([thread]);
      }),
    ),
  );

  it.effect("accepts a post in the empty fixture and reads it back", () =>
    withFixture(
      "empty",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        yield* post({ channelId: benDm, text: "First message" });
        const history = yield* gateway.call("slack_get_channel_history", { channel_id: benDm });
        expect(history.messages?.map(({ text }) => text)).toEqual(["First message"]);
      }),
    ),
  );

  it.effect("fails only the first write in send-fails, as unavailable, and applies nothing", () =>
    withFixture(
      "send-fails",
      Effect.gen(function* () {
        const gateway = yield* SlackGateway;
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        const readAda = gateway
          .call("slack_get_channel_history", { channel_id: adaDm })
          .pipe(Effect.map(({ messages }) => messages?.map(({ text }) => text)));
        const before = yield* readAda;
        expect(before).toEqual([
          "The pebble sketches are ready to look over.",
          "Can you send over the first round of sketches?",
        ]);

        const failed = yield* post({ channelId: adaDm, text: "Dropped" }).pipe(Effect.flip);
        expect([failed._tag, failed._tag === "SlackError" ? failed.reason : undefined]).toEqual([
          "SlackError",
          "unavailable",
        ]);
        expect(yield* readAda).toEqual(before);

        yield* post({ channelId: adaDm, text: "Sent on retry" });
        expect(yield* readAda).toEqual(["Sent on retry", ...(before ?? [])]);
      }),
    ),
  );

  it.effect("refuses writes to an unknown thread, an unreadable DM, and unknown channels", () =>
    withFixture(
      "connected",
      Effect.gen(function* () {
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        const reasonOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
          effect.pipe(
            Effect.flip,
            Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
          );
        expect(
          yield* Effect.all([
            reasonOf(
              writer.replyToThread({
                channelId: design,
                threadTs: "1799998500.123000",
                text: "To a reply",
              }),
            ),
            reasonOf(post({ channelId: botDm, text: "Hi bot" })),
            reasonOf(post({ channelId: "C9999999999", text: "Nobody" })),
          ]),
        ).toEqual(["not-found", "not-found", "not-found"]);
      }),
    ),
  );

  it.effect.each([
    ["not-connected", "missing-tool"],
    ["logged-out", "unauthenticated"],
  ] as const)("fails writes in %s with %s", ([state, reason]) =>
    withFixture(
      state,
      Effect.gen(function* () {
        const writer = yield* SlackWriter;
        const post = writer.postMessage;
        const error = yield* post({ channelId: adaDm, text: "Hello" }).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "SlackError", reason });
      }),
    ),
  );
});
