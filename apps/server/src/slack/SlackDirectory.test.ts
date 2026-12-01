import { describe, expect, it } from "@effect/vitest";
import { SlackChannelId, SlackError, SlackUserId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import { rowFromHistoryMessage, rowFromSearchMessage } from "./slackRows.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

function makeDirectory(handlers: Handlers) {
  return SlackDirectory.make.pipe(
    Effect.provideService(
      SlackGateway,
      SlackGateway.of({
        call(tool, args) {
          const handler = handlers[tool];
          return handler === undefined
            ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
            : handler(args);
        },
      }),
    ),
  );
}

const ada = SlackUserId.make("UADA");
const channelId = SlackChannelId.make("CDEPLOYS");
const groupId = SlackChannelId.make("GGROUP");
const dmId = SlackChannelId.make("DADA");

describe("SlackDirectory.person", () => {
  it.effect("reuses the display name until exactly 24 hours after resolution", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const directory = yield* makeDirectory({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => {
            requests.push(user_id);
            return {
              profile: { display_name: requests.length === 1 ? "Ada" : "Ada Park", real_name: "A" },
            };
          }),
      });
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      yield* TestClock.adjust("86399999 millis");
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      expect(requests).toStrictEqual(["UADA"]);
      yield* TestClock.adjust("1 millis");
      expect(yield* directory.person(ada)).toStrictEqual({
        id: ada,
        name: "Ada Park",
        isBot: false,
      });
      yield* TestClock.adjust("1 millis");
      expect((yield* directory.person(ada)).name).toBe("Ada Park");
      expect(requests).toStrictEqual(["UADA", "UADA"]);
    }),
  );

  it.effect("shares a pending request for the same id and separates different ids", () =>
    Effect.gen(function* () {
      const ben = SlackUserId.make("UBEN");
      const releaseAda = yield* Deferred.make<void>();
      const requests: string[] = [];
      const directory = yield* makeDirectory({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => requests.push(user_id)).pipe(
            Effect.andThen(
              user_id === ada
                ? Deferred.await(releaseAda).pipe(Effect.as({ profile: { display_name: "Ada" } }))
                : Effect.succeed({ profile: { display_name: "Ben" } }),
            ),
          ),
      });
      const first = yield* directory.person(ada).pipe(Effect.forkChild({ startImmediately: true }));
      const second = yield* directory
        .person(ada)
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(yield* directory.person(ben)).toStrictEqual({ id: ben, name: "Ben", isBot: false });
      expect(requests).toStrictEqual(["UADA", "UBEN"]);
      yield* Deferred.succeed(releaseAda, undefined);
      expect(yield* Fiber.join(first)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      expect(yield* Fiber.join(second)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      expect(requests).toStrictEqual(["UADA", "UBEN"]);
    }),
  );

  it.effect("does not cache a profile lookup that failed with a transient error", () =>
    Effect.gen(function* () {
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_user_profile: () =>
          Effect.suspend(() =>
            ++calls === 1
              ? Effect.fail(new SlackError({ reason: "unavailable", message: "Timed out" }))
              : Effect.succeed({ profile: { real_name: "Ada Park" } }),
          ),
      });
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: null, isBot: false });
      expect(yield* directory.person(ada)).toStrictEqual({
        id: ada,
        name: "Ada Park",
        isBot: false,
      });
      expect(calls).toBe(2);
    }),
  );

  it.effect.each(["not-found", "missing-scope"] as const)(
    "caches a profile Slack refused with %s for five minutes and retries at the boundary",
    (reason) =>
      Effect.gen(function* () {
        let calls = 0;
        const directory = yield* makeDirectory({
          slack_get_user_profile: () =>
            Effect.suspend(() =>
              ++calls === 1
                ? Effect.fail(new SlackError({ reason, message: "Refused" }))
                : Effect.succeed({ profile: { real_name: "Ada Park" } }),
            ),
        });
        expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: null, isBot: false });
        yield* TestClock.adjust("299999 millis");
        expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: null, isBot: false });
        expect(calls).toBe(1);
        yield* TestClock.adjust("1 millis");
        expect(yield* directory.person(ada)).toStrictEqual({
          id: ada,
          name: "Ada Park",
          isBot: false,
        });
        expect(calls).toBe(2);
      }),
  );

  it.effect("bounds the cache at 2000 profiles", () =>
    Effect.gen(function* () {
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => {
            calls++;
            return { profile: { display_name: user_id } };
          }),
      });
      const users = Array.from({ length: 2000 }, (_, index) => SlackUserId.make(`UUSER${index}`));
      for (const user of users) {
        yield* directory.person(user);
      }
      for (const user of users) {
        expect((yield* directory.person(user)).name).toBe(user);
      }
      expect(calls).toBe(2000);
      yield* directory.person(ada);
      for (const user of users) {
        yield* directory.person(user);
      }
      expect(calls).toBeGreaterThan(2001);
    }),
  );

  it.effect.each([
    {
      id: "UADA",
      response: { profile: { display_name: "", real_name: "Ada Park" } },
      name: "Ada Park",
      isBot: false,
    },
    {
      id: "UADA",
      response: { profile: { display_name: "  ", real_name: "" } },
      name: null,
      isBot: false,
    },
    { id: "UADA", response: {}, name: null, isBot: false },
    { id: "UADA", response: { profile: { bot_id: "BBOT" } }, name: null, isBot: true },
    { id: "USLACKBOT", response: {}, name: null, isBot: true },
  ])("resolves $id with profile $response", ({ id, response, name, isBot }) =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_user_profile: () => Effect.succeed(response),
      });
      expect(yield* directory.person(SlackUserId.make(id))).toStrictEqual({ id, name, isBot });
    }),
  );
});

describe("SlackDirectory.conversation", () => {
  it.effect.each([
    {
      label: "a topic takes precedence and reduces mentions and newlines to one line",
      fields: {
        topic: { value: "  Release train\n\tPing <@UADA|Ada Park> for rollbacks  " },
        purpose: { value: "Fallback" },
      },
      expected: { topic: "Release train Ping @Ada Park for rollbacks" },
    },
    {
      label: "an empty topic falls back to purpose",
      fields: { topic: { value: "" }, purpose: { value: "Release coordination" } },
      expected: { topic: "Release coordination" },
    },
    {
      label: "a whitespace-only topic falls back to a normalized purpose",
      fields: { topic: { value: " \n\t " }, purpose: { value: "  Ping\n<@UADA|Ada Park>  " } },
      expected: { topic: "Ping @Ada Park" },
    },
    {
      label: "a missing topic object falls back to purpose",
      fields: { purpose: { value: "Release coordination" } },
      expected: { topic: "Release coordination" },
    },
    {
      label: "a missing topic value falls back to purpose",
      fields: { topic: {}, purpose: { value: "Release coordination" } },
      expected: { topic: "Release coordination" },
    },
    {
      label: "a topic alone is sufficient",
      fields: { topic: { value: "Release train" } },
      expected: { topic: "Release train" },
    },
    { label: "both fields are absent", fields: {}, expected: {} },
    { label: "both values are absent", fields: { topic: {}, purpose: {} }, expected: {} },
    {
      label: "both values are blank",
      fields: { topic: { value: "" }, purpose: { value: " \n " } },
      expected: {},
    },
    {
      label: "the topic is exactly 160 characters",
      fields: { topic: { value: "a".repeat(160) } },
      expected: { topic: "a".repeat(160) },
    },
    {
      label: "the topic exceeds 160 characters by one",
      fields: { topic: { value: "a".repeat(161) } },
      expected: { topic: `${"a".repeat(159)}…` },
    },
  ])("retains reader metadata beside the summary when $label", ({ fields, expected }) =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({ channel: { id: channelId, name: "deploys", ...fields } }),
      });
      expect(yield* directory.conversation(channelId)).toStrictEqual({
        summary: { id: channelId, kind: "channel", name: "deploys" },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: false,
        ...expected,
      });
    }),
  );

  it.effect("keeps cached channel topics off Activity row summaries", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: { id: channelId, name: "deploys", topic: { value: "Release train" } },
          }),
      });
      const info = yield* directory.conversation(channelId);
      const context = { info, teamId: undefined, author: null, seenTs: undefined };
      const mention = rowFromSearchMessage({
        ...context,
        message: { channel_id: channelId, message_ts: "10.000001", content: "Deploying" },
      });
      const reply = rowFromHistoryMessage({
        ...context,
        channelId,
        message: { ts: "10.000002", thread_ts: "10.000001", text: "Deployed" },
      });
      expect([mention.conversation, reply.conversation]).toStrictEqual([
        { id: channelId, kind: "channel", name: "deploys" },
        { id: channelId, kind: "channel", name: "deploys" },
      ]);
    }),
  );

  it.effect("degrades missing_scope group DMs and builds rows without a count", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: ({ channel_id }) => {
          expect(channel_id).toBe("GGROUP");
          return Effect.fail(new SlackError({ reason: "missing-scope", message: "missing_scope" }));
        },
      });
      const info = yield* directory.conversation(groupId);
      expect(info).toStrictEqual({
        summary: { id: groupId, kind: "group-dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: true,
      });
      expect(
        rowFromSearchMessage({
          message: {
            channel_id: groupId,
            channel_name: "Untrusted name",
            message_ts: "10.000001",
            content: "Planning",
          },
          teamId: undefined,
          info,
          author: null,
          seenTs: undefined,
          withUnreadCount: true,
        }),
      ).toStrictEqual({
        key: "GGROUP@10.000001",
        ref: { channelId: "GGROUP" },
        conversation: { id: "GGROUP", kind: "group-dm", name: null },
        author: null,
        ts: "10.000001",
        preview: "Planning",
        unread: true,
        unreadCount: null,
        readable: true,
        permalink: "",
      });
    }),
  );

  it.effect("builds unreadable search and history rows after channel_not_found", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.fail(new SlackError({ reason: "not-found", message: "channel_not_found" })),
      });
      const info = yield* directory.conversation(dmId);
      expect(info).toStrictEqual({
        summary: { id: dmId, kind: "dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: false,
        degraded: false,
      });
      const input = {
        info,
        author: null,
        teamId: undefined,
        seenTs: undefined,
        withUnreadCount: true,
      };
      const permalink = "https://example.slack.com/archives/DADA/p10000001";
      const expected = { readable: false, preview: "", permalink, unreadCount: null };
      expect(
        rowFromSearchMessage({
          ...input,
          message: { channel_id: dmId, message_ts: "10.000001", content: "Reminder", permalink },
        }),
      ).toMatchObject(expected);
      expect(
        rowFromHistoryMessage({
          ...input,
          channelId: dmId,
          message: { ts: "10.000001", text_resolved: "Reminder" },
          permalink,
        }),
      ).toMatchObject(expected);
    }),
  );

  it.effect("keeps permission failures separate from cached successful names and markers", () =>
    Effect.gen(function* () {
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.suspend(() =>
            ++calls === 1
              ? Effect.succeed({
                  channel: {
                    id: groupId,
                    name: "planning",
                    last_read: "9.000000",
                    unread_count_display: 4,
                  },
                })
              : Effect.fail(new SlackError({ reason: "missing-scope", message: "missing_scope" })),
          ),
      });
      expect((yield* directory.conversation(groupId)).summary.name).toBe("planning");
      yield* directory.invalidateConversation(groupId);
      expect(yield* directory.conversation(groupId)).toStrictEqual({
        summary: { id: groupId, kind: "group-dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: true,
      });
    }),
  );

  it.effect("propagates another Slack error and allows the next request to recover", () =>
    Effect.gen(function* () {
      const rateLimited = new SlackError({
        reason: "rate-limited",
        message: "Slow down",
        retryAfterSeconds: 12,
      });
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.suspend(() =>
            ++calls === 1
              ? Effect.fail(rateLimited)
              : Effect.succeed({ channel: { id: channelId, name: "deploys" } }),
          ),
      });
      expect(yield* Effect.flip(directory.conversation(channelId))).toBe(rateLimited);
      expect((yield* directory.conversation(channelId)).summary.name).toBe("deploys");
    }),
  );

  it.effect("resolves the other person's name for an IM instead of using the channel name", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: {
              id: dmId,
              is_im: true,
              is_private: true,
              name: "channel name",
              user: ada,
              topic: { value: "DM metadata" },
              purpose: { value: "DM purpose" },
            },
          }),
        slack_get_user_profile: ({ user_id }) => {
          expect(user_id).toBe("UADA");
          return Effect.succeed({ profile: { display_name: "Ada Park" } });
        },
      });
      const info = yield* directory.conversation(dmId);
      expect(info).not.toHaveProperty("topic");
      expect(info.summary).toStrictEqual({
        id: dmId,
        kind: "dm",
        name: "Ada Park",
      });
    }),
  );

  it.effect("retries an IM's name after five minutes when its profile lookup failed", () =>
    Effect.gen(function* () {
      let profiles = 0;
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({ channel: { id: dmId, is_im: true, is_private: true, user: ada } }),
        slack_get_user_profile: () =>
          Effect.suspend(() =>
            ++profiles === 1
              ? Effect.fail(new SlackError({ reason: "unavailable", message: "Offline" }))
              : Effect.succeed({ profile: { display_name: "Ada Park" } }),
          ),
      });
      expect((yield* directory.conversation(dmId)).summary.name).toBeNull();
      yield* TestClock.adjust("299999 millis");
      expect((yield* directory.conversation(dmId)).summary.name).toBeNull();
      expect(profiles).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect((yield* directory.conversation(dmId)).summary.name).toBe("Ada Park");
      expect(profiles).toBe(2);
    }),
  );

  it.effect.each([
    { id: "CMPIM", flags: { is_mpim: true, is_private: true }, kind: "group-dm", metadata: {} },
    {
      id: "GPRIVATE",
      flags: { is_private: true, is_mpim: false },
      kind: "private-channel",
      metadata: { topic: "Release train" },
    },
    {
      id: "CPUBLIC",
      flags: { is_private: false },
      kind: "channel",
      metadata: { topic: "Release train" },
    },
    { id: "GPREFIX", flags: {}, kind: "group-dm", metadata: {} },
  ])("resolves $id as $kind from Slack flags and the id prefix", ({ id, flags, kind, metadata }) =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: { id, name: "planning", topic: { value: "Release train" }, ...flags },
          }),
      });
      expect(yield* directory.conversation(SlackChannelId.make(id))).toStrictEqual({
        summary: { id, kind, name: "planning" },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: false,
        ...metadata,
      });
    }),
  );

  it.effect("uses the prefix and omits absent channel metadata", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({ slack_get_channel_info: () => Effect.succeed({}) });
      expect(yield* directory.conversation(groupId)).toStrictEqual({
        summary: { id: groupId, kind: "group-dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: false,
      });
    }),
  );

  it.effect("ignores malformed optional markers and an IM's malformed user id", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: {
              id: dmId,
              user: "invalid",
              last_read: "-1.000000",
              latest: { ts: "0.0" },
              unread_count_display: 0,
            },
          }),
      });
      expect(yield* directory.conversation(dmId)).toStrictEqual({
        summary: { id: dmId, kind: "dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: 0,
        readable: true,
        degraded: false,
      });
    }),
  );

  it.effect("refreshes markers at 60 seconds and names at one hour", () =>
    Effect.gen(function* () {
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.sync(() => {
            calls++;
            return {
              channel: {
                id: channelId,
                name: `deploys-${calls}`,
                last_read: `${calls}.000000`,
                latest: { ts: `${calls}.000001` },
                unread_count_display: calls,
              },
            };
          }),
      });
      expect(yield* directory.conversation(channelId)).toMatchObject({
        summary: { name: "deploys-1" },
        slackLastReadTs: "1.000000",
        latestTs: "1.000001",
        unreadCountDisplay: 1,
      });
      yield* TestClock.adjust("59999 millis");
      expect((yield* directory.conversation(channelId)).latestTs).toBe("1.000001");
      expect(calls).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(yield* directory.conversation(channelId)).toMatchObject({
        summary: { name: "deploys-1" },
        slackLastReadTs: "2.000000",
        latestTs: "2.000001",
        unreadCountDisplay: 2,
      });
      yield* TestClock.adjust("3539999 millis");
      expect((yield* directory.conversation(channelId)).summary.name).toBe("deploys-1");
      yield* TestClock.adjust("1 millis");
      expect(yield* directory.conversation(channelId)).toMatchObject({
        summary: { name: "deploys-3" },
        slackLastReadTs: "3.000000",
        latestTs: "3.000001",
      });
      expect(calls).toBe(3);
    }),
  );

  it.effect("invalidates just the named conversation's markers, even when repeated", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const directory = yield* makeDirectory({
        slack_get_channel_info: ({ channel_id }) =>
          Effect.sync(() => {
            requests.push(channel_id);
            return {
              channel: {
                id: channel_id,
                name: `name-${requests.length}`,
                last_read: `${requests.length}.000000`,
              },
            };
          }),
      });
      yield* directory.invalidateConversation(channelId);
      yield* directory.conversation(channelId);
      yield* directory.conversation(groupId);
      yield* directory.invalidateConversation(channelId);
      yield* directory.invalidateConversation(channelId);
      expect(yield* directory.conversation(channelId)).toMatchObject({
        summary: { name: "name-1" },
        slackLastReadTs: "3.000000",
      });
      expect((yield* directory.conversation(groupId)).slackLastReadTs).toBe("2.000000");
      expect(requests).toStrictEqual(["CDEPLOYS", "GGROUP", "CDEPLOYS"]);
    }),
  );

  it.effect("keeps a newer marker when an invalidated request finishes late", () =>
    Effect.gen(function* () {
      const releaseFirst = yield* Deferred.make<void>();
      const firstStarted = yield* Deferred.make<void>();
      let calls = 0;
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.suspend(() => {
            calls++;
            if (calls === 1) {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.as({
                  channel: {
                    id: channelId,
                    name: "old",
                    last_read: "1.000000",
                    topic: { value: "Old topic" },
                  },
                }),
              );
            }
            return Effect.succeed({
              channel: {
                id: channelId,
                name: "new",
                last_read: "2.000000",
                topic: { value: "New topic" },
              },
            });
          }),
      });
      const first = yield* directory.conversation(channelId).pipe(Effect.forkChild());
      yield* Deferred.await(firstStarted);
      yield* directory.invalidateConversation(channelId);
      expect((yield* directory.conversation(channelId)).slackLastReadTs).toBe("2.000000");
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      expect(yield* directory.conversation(channelId)).toMatchObject({
        summary: { name: "new" },
        slackLastReadTs: "2.000000",
        topic: "New topic",
      });
      expect(calls).toBe(2);
    }),
  );
});

describe("SlackDirectory.mentionNames", () => {
  it.effect("looks up at most eight distinct mentions, in order, and leaves the rest unnamed", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const directory = yield* makeDirectory({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => {
            requests.push(user_id);
            return { profile: { display_name: `Name ${user_id}` } };
          }),
      });
      const ids = Array.from({ length: 50 }, (_, index) => `U${String(index).padStart(10, "0")}`);
      const names = yield* SlackDirectory.mentionNames(
        directory,
        ids.map((id) => `<@${id}>`).join(" "),
      );
      expect(requests.toSorted()).toStrictEqual(ids.slice(0, 8));
      expect([...names.keys()]).toStrictEqual(ids.slice(0, 8));
    }),
  );
});
