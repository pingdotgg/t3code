import { describe, expect, it } from "@effect/vitest";
import {
  SlackChannelId,
  SlackConversation,
  SlackError,
  SlackTeamId,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import * as SlackLocalState from "./SlackLocalState.ts";
import * as SlackReads from "./SlackReads.ts";
import * as SlackSearchBudget from "./SlackSearchBudget.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

const encodeConversation = Schema.encodeSync(SlackConversation);

const setup = (handlers: Handlers) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly tool: SlackReadTool; readonly args: unknown }> = [];
    const gateway = SlackGateway.of({
      call(tool, args) {
        calls.push({ tool, args });
        const handler = handlers[tool];
        return handler === undefined
          ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
          : handler(args);
      },
    });
    const directory = yield* SlackDirectory.make.pipe(Effect.provideService(SlackGateway, gateway));
    const budget = yield* SlackSearchBudget.make;
    const localState = yield* SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerMemory));
    const reads = yield* SlackReads.make.pipe(
      Effect.provideService(SlackGateway, gateway),
      Effect.provideService(SlackDirectory.SlackDirectory, directory),
      Effect.provideService(SlackSearchBudget.SlackSearchBudget, budget),
      Effect.provideService(SlackLocalState.SlackLocalState, localState),
    );
    const argsOf = (tool: SlackReadTool) =>
      calls.filter((call) => call.tool === tool).map((call) => call.args);
    return { reads, gateway, budget, localState, calls, argsOf };
  });

const spend = (budget: SlackSearchBudget.SlackSearchBudget["Service"], times: number) =>
  Effect.gen(function* () {
    for (let index = 0; index < times; index++) yield* budget.acquire;
  });

const me = SlackUserId.make("UME");
const team = SlackTeamId.make("TTEAM");
const otherUser = SlackUserId.make("UOTHER");
const otherTeam = SlackTeamId.make("TOTHER");
const ident = { userId: me, teamId: team };
const deploys = SlackChannelId.make("CDEPLOYS");
const epoch = "1970-01-01T00:00:00.000Z";
const ada = { id: "UADA", name: "Ada Park", isBot: false };
const ben = { id: "UBEN", name: "Ben Ortiz", isBot: false };
const missingScope = new SlackError({ reason: "missing-scope", message: "missing_scope" });
const channelNotFound = new SlackError({ reason: "not-found", message: "channel_not_found" });

const permalink = (channel: string, ts: string, threadTs?: string) =>
  `https://example.slack.com/archives/${channel}/p${ts.replace(".", "")}${
    threadTs === undefined ? "" : `?thread_ts=${threadTs}&cid=${channel}`
  }`;

const hit = (
  channel: string,
  ts: string,
  content: string,
  author: { readonly id: string; readonly name: string },
  threadTs?: string,
) => ({
  channel_id: channel,
  message_ts: ts,
  content,
  author_user_id: author.id,
  author_name: author.name,
  permalink: permalink(channel, ts, threadTs),
});

const adaLunch = hit("DADA", "20.000000", "Lunch <@UME|me>?", ada);
const adaMorning = hit("DADA", "10.000000", "Morning", ada);
const groupPlanning = hit("GGROUP", "15.000000", "Planning with <@UADA> and <@UGHOST>", ben);

const directoryHandlers: Handlers = {
  slack_get_channel_info: ({ channel_id }) => {
    if (channel_id === "GGROUP") return Effect.fail(missingScope);
    if (channel_id === "DADA") {
      return Effect.succeed({
        channel: {
          id: channel_id,
          is_im: true,
          user: "UADA",
          last_read: "10.000000",
          unread_count_display: 1,
        },
      });
    }
    return Effect.succeed({ channel: { id: channel_id, name: channel_id.toLowerCase() } });
  },
  slack_get_user_profile: ({ user_id }) =>
    user_id === "UGHOST"
      ? Effect.fail(channelNotFound)
      : Effect.succeed({
          profile: { display_name: user_id === "UADA" ? "Ada Park" : "Ben Ortiz" },
        }),
};

const adaRow = {
  key: "DADA@20.000000",
  ref: { channelId: "DADA" },
  conversation: { id: "DADA", kind: "dm", name: "Ada Park" },
  author: ada,
  ts: "20.000000",
  preview: "Lunch @me?",
  unread: true,
  unreadCount: 1,
  readable: true,
  permalink: adaLunch.permalink,
};

describe("SlackReads.listConversations dms", () => {
  it.effect("groups a DM's messages into its newest row and degrades a refused group DM", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          Effect.succeed({ results: { messages: [adaLunch, groupPlanning, adaMorning] } }),
      });
      expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual({
        tab: "dms",
        rows: [
          adaRow,
          {
            key: "GGROUP@15.000000",
            ref: { channelId: "GGROUP" },
            conversation: { id: "GGROUP", kind: "group-dm", name: null },
            author: ben,
            ts: "15.000000",
            preview: "Planning with @Ada Park and @UGHOST",
            unread: true,
            unreadCount: null,
            readable: true,
            permalink: groupPlanning.permalink,
          },
        ],
        fetchedAt: epoch,
        stale: false,
        degraded: true,
      });
      expect(argsOf("slack_search")).toStrictEqual([
        { query: "*", channel_types: ["im", "mpim"], sort: "timestamp", limit: 20 },
      ]);
      expect(
        argsOf("slack_get_user_profile")
          .map((args) => (args as { readonly user_id: string }).user_id)
          .sort(),
      ).toStrictEqual(["UADA", "UGHOST"]);
    }),
  );

  it.effect("retries a group-DM search refused for scope once with DMs only", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: ({ channel_types }) =>
          channel_types?.includes("mpim")
            ? Effect.fail(missingScope)
            : Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      const list = yield* reads.listConversations({ tab: "dms" });
      expect(list.rows).toStrictEqual([adaRow]);
      expect(list.degraded).toBe(true);
      expect(argsOf("slack_search")).toStrictEqual([
        { query: "*", channel_types: ["im", "mpim"], sort: "timestamp", limit: 20 },
        { query: "*", channel_types: ["im"], sort: "timestamp", limit: 20 },
      ]);
    }),
  );

  it.effect.each([
    { spent: 8, outcome: "success", searches: 2 },
    { spent: 9, outcome: "rate-limited", searches: 1 },
  ] as const)(
    "charges the missing-scope retry to the budget with $spent of ten spent",
    ({ spent, outcome, searches }) =>
      Effect.gen(function* () {
        const { reads, budget, argsOf } = yield* setup({
          ...directoryHandlers,
          slack_search: ({ channel_types }) =>
            channel_types?.includes("mpim")
              ? Effect.fail(missingScope)
              : Effect.succeed({ results: { messages: [adaLunch] } }),
        });
        yield* spend(budget, spent);
        const result = yield* Effect.result(reads.listConversations({ tab: "dms" }));
        expect(result._tag === "Failure" ? result.failure.reason : "success").toBe(outcome);
        expect(argsOf("slack_search")).toHaveLength(searches);
        expect(yield* Effect.flip(budget.acquire)).toMatchObject({ reason: "rate-limited" });
      }),
  );

  it.effect("flips a DM row to read after markSeen without calling Slack", () =>
    Effect.gen(function* () {
      const { reads, localState, calls } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      const before = calls.length;
      yield* TestClock.adjust("61 seconds");
      yield* localState.markSeen("DADA", SlackTs.make("19.999999"));
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      yield* localState.markSeen("DADA", SlackTs.make("20.000000"));
      const list = yield* reads.listConversations({ tab: "dms" });
      expect(list.rows).toStrictEqual([{ ...adaRow, unread: false, unreadCount: 0 }]);
      expect(list.degraded).toBe(false);
      yield* localState.clearSeen("DADA");
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      expect(calls.length).toBe(before);
    }),
  );
});

describe("SlackReads.listConversations cache", () => {
  it.effect("serves a fresh cache, refetches after invalidation and at five minutes", () =>
    Effect.gen(function* () {
      let unreadCount = 1;
      const { reads, argsOf, calls } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: {
              id: "DADA",
              is_im: true,
              user: "UADA",
              last_read: "10.000000",
              unread_count_display: unreadCount,
            },
          }),
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      const searches = () => argsOf("slack_search").length;
      yield* reads.listConversations({ tab: "dms" });
      const before = calls.length;
      unreadCount = 2;
      yield* TestClock.adjust("299999 millis");
      expect((yield* reads.listConversations({ tab: "dms" })).fetchedAt).toBe(epoch);
      yield* reads.invalidate(["threads", "channels"]);
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      expect(calls.length).toBe(before);

      yield* reads.invalidate(["dms"]);
      const refetched = yield* reads.listConversations({ tab: "dms" });
      expect(searches()).toBe(2);
      expect(refetched.fetchedAt).toBe("1970-01-01T00:04:59.999Z");
      expect(refetched.rows).toStrictEqual([{ ...adaRow, unreadCount: 2 }]);
      expect(argsOf("slack_get_channel_info")).toStrictEqual([
        { channel_id: "DADA" },
        { channel_id: "DADA" },
      ]);

      unreadCount = 3;
      yield* TestClock.adjust("299999 millis");
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
        { ...adaRow, unreadCount: 2 },
      ]);
      expect(searches()).toBe(2);
      yield* TestClock.adjust("1 millis");
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
        { ...adaRow, unreadCount: 3 },
      ]);
      expect(searches()).toBe(3);
      expect(argsOf("slack_get_channel_info")).toHaveLength(3);
    }),
  );

  it.effect("caches each tab separately, including an empty list", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: ({ query }) =>
          Effect.succeed({ results: { messages: query === "*" ? [adaLunch] : [] } }),
      });
      const openAll = Effect.forEach(["dms", "threads", "channels"] as const, (tab) =>
        reads.listConversations({ tab }),
      );
      const first = yield* openAll;
      expect(first.map((list) => list.rows.length)).toStrictEqual([1, 0, 0]);
      expect(argsOf("slack_search")).toHaveLength(3);

      const second = yield* openAll;
      expect(second.map((list) => [list.rows.length, list.stale])).toStrictEqual([
        [1, false],
        [0, false],
        [0, false],
      ]);
      expect(argsOf("slack_search")).toHaveLength(3);

      yield* reads.invalidate(["threads"]);
      yield* openAll;
      expect(argsOf("slack_search")).toHaveLength(4);
      expect(argsOf("slack_search").at(-1)).toMatchObject({ query: "is:thread from:me" });
    }),
  );

  it.effect.each([
    { infoUnavailable: false, name: "Ada Park", unreadCount: 1 },
    { infoUnavailable: true, name: null, unreadCount: null },
  ])(
    "shares one search, and one row preparation unless its lookup failed, between concurrent list requests with info unavailable: $infoUnavailable",
    ({ infoUnavailable, name, unreadCount }) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const unavailable = new SlackError({ reason: "unavailable", message: "offline" });
        const { reads, argsOf } = yield* setup({
          ...directoryHandlers,
          ...(infoUnavailable && { slack_get_channel_info: () => Effect.fail(unavailable) }),
          slack_search: () =>
            Deferred.await(release).pipe(Effect.as({ results: { messages: [adaLunch] } })),
        });
        const first = yield* reads
          .listConversations({ tab: "dms" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const second = yield* reads
          .listConversations({ tab: "dms" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        const expected = {
          tab: "dms",
          rows: [{ ...adaRow, conversation: { ...adaRow.conversation, name }, unreadCount }],
          fetchedAt: epoch,
          stale: false,
          degraded: infoUnavailable,
        };
        expect(yield* Fiber.join(first)).toStrictEqual(expected);
        expect(yield* Fiber.join(second)).toStrictEqual(expected);
        expect(argsOf("slack_search")).toHaveLength(1);
        expect(argsOf("slack_get_channel_info")).toStrictEqual(
          infoUnavailable
            ? [{ channel_id: "DADA" }, { channel_id: "DADA" }]
            : [{ channel_id: "DADA" }],
        );
      }),
  );

  it.effect("rebuilds a row whose conversation lookup failed on the next call", () =>
    Effect.gen(function* () {
      let infoAvailable = false;
      const unavailable = new SlackError({ reason: "unavailable", message: "offline" });
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: (args) =>
          infoAvailable
            ? directoryHandlers.slack_get_channel_info!(args)
            : Effect.fail(unavailable),
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });

      const first = yield* reads.listConversations({ tab: "dms" });
      expect(first.degraded).toBe(true);
      expect(first.rows[0]?.unreadCount).toBeNull();

      infoAvailable = true;
      const retried = yield* reads.listConversations({ tab: "dms" });
      expect(retried.rows).toStrictEqual([adaRow]);
      expect(retried.degraded).toBe(false);
      expect(argsOf("slack_search")).toHaveLength(1);

      const infoCalls = argsOf("slack_get_channel_info").length;
      yield* reads.listConversations({ tab: "dms" });
      expect(argsOf("slack_get_channel_info")).toHaveLength(infoCalls);
    }),
  );

  it.effect("refetches when invalidated while a fetch was in flight", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          Deferred.await(release).pipe(Effect.as({ results: { messages: [adaLunch] } })),
      });
      const pending = yield* reads
        .listConversations({ tab: "dms" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      expect(argsOf("slack_search")).toHaveLength(1);
      yield* reads.invalidate(["dms"]);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(pending)).rows).toStrictEqual([adaRow]);
      yield* reads.listConversations({ tab: "dms" });
      expect(argsOf("slack_search")).toHaveLength(2);
    }),
  );

  it.effect("returns the cached list marked stale while the budget is spent", () =>
    Effect.gen(function* () {
      const { reads, budget, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      yield* reads.listConversations({ tab: "dms" });
      yield* spend(budget, 9);
      yield* reads.invalidate(["dms"]);
      expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual({
        tab: "dms",
        rows: [adaRow],
        fetchedAt: epoch,
        stale: true,
        degraded: false,
      });
      expect(argsOf("slack_search")).toHaveLength(1);

      yield* TestClock.adjust("60 seconds");
      expect((yield* reads.listConversations({ tab: "dms" })).stale).toBe(false);
      expect(argsOf("slack_search")).toHaveLength(2);
    }),
  );

  it.effect("fails rate-limited with the retry seconds when the budget is spent and no cache", () =>
    Effect.gen(function* () {
      const { reads, budget, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [] } }),
      });
      yield* spend(budget, 10);
      const error = yield* Effect.flip(reads.listConversations({ tab: "channels" }));
      expect(error).toMatchObject({ reason: "rate-limited", retryAfterSeconds: 60 });
      expect(argsOf("slack_search")).toHaveLength(0);
    }),
  );

  it.effect("pauses the budget for Slack's retry-after when Slack rate-limits a search", () =>
    Effect.gen(function* () {
      const upstream = new SlackError({
        reason: "rate-limited",
        message: "ratelimited",
        retryAfterSeconds: 30,
      });
      const { reads, budget } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.fail(upstream),
      });
      expect(yield* Effect.flip(reads.listConversations({ tab: "threads" }))).toBe(upstream);
      expect(yield* Effect.flip(budget.acquire)).toMatchObject({
        reason: "rate-limited",
        retryAfterSeconds: 30,
      });
    }),
  );

  it.effect.each([
    { name: "another user", steps: [{ userId: otherUser, teamId: team }], cleared: true },
    { name: "another team", steps: [{ userId: me, teamId: otherTeam }], cleared: true },
    { name: "a reconnect as the same identity", steps: [undefined, ident], cleared: false },
    {
      name: "a reconnect as another user",
      steps: [undefined, { userId: otherUser, teamId: team }],
      cleared: true,
    },
    {
      name: "the same user with the team unknown",
      steps: [{ userId: me, teamId: undefined }],
      cleared: false,
    },
    {
      name: "another team after the team was temporarily unknown",
      steps: [
        { userId: me, teamId: undefined },
        { userId: me, teamId: otherTeam },
      ],
      cleared: true,
    },
  ] as const)(
    "resets a prepared list when the next identity is $name: $cleared",
    ({ steps, cleared }) =>
      Effect.gen(function* () {
        const { reads, budget, argsOf } = yield* setup({
          ...directoryHandlers,
          slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
        });
        yield* reads.setIdentity(ident);
        expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
          { ...adaRow, conversation: { ...adaRow.conversation, teamId: team } },
        ]);
        yield* Effect.forEach(steps, (step) => reads.setIdentity(step));
        yield* spend(budget, 9);
        const result = yield* Effect.result(reads.listConversations({ tab: "dms" }));
        if (cleared) {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "rate-limited" } });
        } else {
          expect(result._tag === "Success" ? result.success : undefined).toStrictEqual({
            tab: "dms",
            stale: false,
            degraded: false,
            fetchedAt: epoch,
            rows: [
              steps.at(-1)?.teamId === undefined
                ? adaRow
                : { ...adaRow, conversation: { ...adaRow.conversation, teamId: team } },
            ],
          });
        }
        expect(argsOf("slack_search")).toHaveLength(1);
      }),
  );

  it.effect.each([
    {
      name: "another account",
      stage: "search",
      from: ident,
      to: { userId: otherUser, teamId: otherTeam },
      discarded: true,
    },
    {
      name: "another account",
      stage: "channel info",
      from: ident,
      to: { userId: otherUser, teamId: otherTeam },
      discarded: true,
    },
    {
      name: "the team becoming known for the same user",
      stage: "search",
      from: { userId: me, teamId: undefined },
      to: ident,
      discarded: false,
    },
    {
      name: "the team becoming known for the same user",
      stage: "channel info",
      from: { userId: me, teamId: undefined },
      to: ident,
      discarded: false,
    },
    {
      name: "the team becoming unknown for the same user",
      stage: "search",
      from: ident,
      to: { userId: me, teamId: undefined },
      discarded: false,
    },
    {
      name: "the team becoming unknown for the same user",
      stage: "channel info",
      from: ident,
      to: { userId: me, teamId: undefined },
      discarded: false,
    },
  ] as const)(
    "a list during $stage with $name is discarded: $discarded",
    ({ stage, from, to, discarded }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        let switched = false;
        const { reads, argsOf } = yield* setup({
          ...directoryHandlers,
          slack_search: () =>
            (stage === "search" && !switched ? hold : Effect.void).pipe(
              Effect.as({ results: { messages: [switched ? adaMorning : adaLunch] } }),
            ),
          slack_get_channel_info: () =>
            (stage === "channel info" && !switched ? hold : Effect.void).pipe(
              Effect.as({ channel: { id: "DADA", is_im: true } }),
            ),
        });
        yield* reads.setIdentity(from);
        const pending = yield* reads
          .listConversations({ tab: "dms" })
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        if (!discarded) {
          yield* reads.setIdentity(to);
          yield* Deferred.succeed(release, undefined);
          const result = yield* Fiber.join(pending);
          const delivered = result._tag === "Success" ? result.success.rows : [];
          expect(delivered).toMatchObject([{ key: "DADA@20.000000", preview: "Lunch @me?" }]);
          expect(delivered.map((row) => row.conversation.teamId)).toEqual([from.teamId]);
          const next = yield* reads.listConversations({ tab: "dms" });
          expect(next.rows.map((row) => row.conversation.teamId)).toEqual([to.teamId]);
          expect(argsOf("slack_search")).toHaveLength(1);
          return;
        }
        const queued = yield* reads
          .listConversations({ tab: "dms" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* reads.setIdentity(to);
        switched = true;
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "unavailable" },
        });
        expect((yield* Fiber.join(queued)).rows).toMatchObject([
          {
            key: "DADA@10.000000",
            conversation: { teamId: otherTeam },
            preview: "Morning",
          },
        ]);
        expect(argsOf("slack_search")).toHaveLength(2);
      }),
  );

  it.effect("fails instead of serving the cache when Slack is unavailable", () =>
    Effect.gen(function* () {
      const unavailable = new SlackError({ reason: "unavailable", message: "offline" });
      let online = true;
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          online ? Effect.succeed({ results: { messages: [adaLunch] } }) : Effect.fail(unavailable),
      });
      yield* reads.listConversations({ tab: "dms" });
      online = false;
      yield* reads.invalidate(["dms"]);
      expect(yield* Effect.flip(reads.listConversations({ tab: "dms" }))).toBe(unavailable);
    }),
  );
});

describe("SlackReads.listConversations threads", () => {
  it.effect("resolves the new thread reply author and mention on refetch", () =>
    Effect.gen(function* () {
      let updated = false;
      const thread = hit("CDEPLOYS", "101.000000", "Starting", ada, "100.000000");
      const names: Readonly<Record<string, string>> = {
        UADA: "Ada",
        UBEN: "Ben",
        UCASEY: "Casey",
        UDREW: "Drew",
      };
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [thread] } }),
        slack_get_thread_replies: ({ oldest }) =>
          Effect.succeed({
            messages:
              oldest === undefined
                ? [{ ts: "100.000000", latest_reply: "102.000000", reply_count: 2 }]
                : [
                    {
                      ts: "102.000000",
                      user: updated ? "UCASEY" : "UADA",
                      text: updated ? "Thanks <@UDREW>" : "Thanks <@UBEN>",
                    },
                  ],
          }),
        slack_get_user_profile: ({ user_id }) =>
          Effect.succeed({
            profile: { display_name: names[user_id] },
          }),
      });
      expect((yield* reads.listConversations({ tab: "threads" })).rows).toMatchObject([
        { author: { id: "UADA", name: "Ada" }, preview: "Thanks @Ben", replyCount: 2 },
      ]);
      updated = true;
      yield* reads.invalidate(["threads"]);
      expect((yield* reads.listConversations({ tab: "threads" })).rows).toMatchObject([
        { author: { id: "UCASEY", name: "Casey" }, preview: "Thanks @Drew", replyCount: 2 },
      ]);
      expect(argsOf("slack_get_user_profile")).toStrictEqual([
        { user_id: "UADA" },
        { user_id: "UBEN" },
        { user_id: "UCASEY" },
        { user_id: "UDREW" },
      ]);
    }),
  );

  it.effect("shows each thread's last reply and reads it at most twice", () =>
    Effect.gen(function* () {
      const mine = { id: "UME", name: "me" };
      const deployReply = hit("CDEPLOYS", "101.000000", "Rolling out", mine, "100.000000");
      const deployStart = hit("CDEPLOYS", "100.500000", "Starting", mine, "100.000000");
      const incidentReply = hit("CINCIDENTS", "201.000000", "Fixed it", mine, "200.000000");
      const { reads, localState, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_user_profile: () => Effect.fail(missingScope),
        slack_search: () =>
          Effect.succeed({ results: { messages: [incidentReply, deployReply, deployStart] } }),
        slack_get_thread_replies: ({ channel_id, oldest }) => {
          if (channel_id === "CDEPLOYS" && oldest === undefined) {
            return Effect.succeed({
              messages: [
                {
                  ts: "100.000000",
                  user: "UADA",
                  text: "Deploy thread",
                  reply_count: 3,
                  latest_reply: "102.000000",
                  last_read: "101.000000",
                },
              ],
              has_more: true,
            });
          }
          if (channel_id === "CDEPLOYS") {
            return Effect.succeed({
              messages: [
                {
                  ts: "102.000000",
                  thread_ts: "100.000000",
                  user: "UBEN",
                  author_name: "  Ben Ortiz  ",
                  bot_id: "BBEN",
                  text: "Shipped <@UADA|ada>",
                },
              ],
            });
          }
          if (oldest !== undefined) return Effect.die(new Error("My reply is the newest"));
          return Effect.succeed({
            messages: [
              {
                ts: "200.000000",
                user: "UADA",
                reply_count: 1,
                latest_reply: "201.000000",
                last_read: "201.000000",
              },
            ],
          });
        },
      });
      const list = yield* reads.listConversations({ tab: "threads" });
      expect(list.rows).toStrictEqual([
        {
          key: "CINCIDENTS@201.000000",
          ref: { channelId: "CINCIDENTS", threadTs: "200.000000" },
          conversation: { id: "CINCIDENTS", kind: "channel", name: "cincidents" },
          author: { id: "UME", name: "me", isBot: false },
          ts: "201.000000",
          preview: "Fixed it",
          unread: false,
          unreadCount: null,
          readable: true,
          permalink: incidentReply.permalink,
          replyCount: 1,
        },
        {
          key: "CDEPLOYS@102.000000",
          ref: { channelId: "CDEPLOYS", threadTs: "100.000000" },
          conversation: { id: "CDEPLOYS", kind: "channel", name: "cdeploys" },
          author: { id: "UBEN", name: "Ben Ortiz", isBot: true },
          ts: "102.000000",
          preview: "Shipped @ada",
          unread: true,
          unreadCount: null,
          readable: true,
          permalink: deployReply.permalink,
          replyCount: 3,
        },
      ]);
      expect(list.degraded).toBe(false);
      expect(argsOf("slack_search")).toStrictEqual([
        {
          query: "is:thread from:me",
          channel_types: ["public_channel", "private_channel", "mpim", "im"],
          sort: "timestamp",
          limit: 20,
        },
      ]);
      const replies = argsOf("slack_get_thread_replies");
      expect(replies).toHaveLength(3);
      expect(replies).toContainEqual({
        channel_id: "CDEPLOYS",
        thread_ts: "100.000000",
        limit: 1,
        resolve_names: true,
      });
      expect(replies).toContainEqual({
        channel_id: "CDEPLOYS",
        thread_ts: "100.000000",
        oldest: "101.999999",
        limit: 1,
        resolve_names: true,
      });
      expect(replies).toContainEqual({
        channel_id: "CINCIDENTS",
        thread_ts: "200.000000",
        limit: 1,
        resolve_names: true,
      });

      yield* reads.listConversations({ tab: "threads" });
      expect(argsOf("slack_get_thread_replies")).toHaveLength(3);

      const unreadByKey = Effect.map(reads.listConversations({ tab: "threads" }), ({ rows }) =>
        rows.map((row) => [row.key, row.unread]),
      );
      yield* localState.markSeen("CDEPLOYS", SlackTs.make("102.000000"));
      expect(yield* unreadByKey).toStrictEqual([
        ["CINCIDENTS@201.000000", false],
        ["CDEPLOYS@102.000000", true],
      ]);
      yield* localState.markSeen("CDEPLOYS/100.000000", SlackTs.make("102.000000"));
      expect(yield* unreadByKey).toStrictEqual([
        ["CINCIDENTS@201.000000", false],
        ["CDEPLOYS@102.000000", false],
      ]);
      expect(argsOf("slack_get_thread_replies")).toHaveLength(3);
      expect(argsOf("slack_get_user_profile")).toStrictEqual([]);
    }),
  );

  it.effect(
    "keeps same-ts threads in different channels apart and reads each parent's marker",
    () =>
      Effect.gen(function* () {
        const mine = { id: "UME", name: "me" };
        const { reads, argsOf } = yield* setup({
          ...directoryHandlers,
          slack_search: () =>
            Effect.succeed({
              results: {
                messages: [
                  hit("CDEPLOYS", "101.000000", "mine A", mine, "100.000000"),
                  hit("CINCIDENTS", "105.000000", "mine B", mine, "100.000000"),
                ],
              },
            }),
          slack_get_thread_replies: ({ channel_id, oldest }) => {
            const deploys = channel_id === "CDEPLOYS";
            if (oldest === undefined) {
              return Effect.succeed({
                messages: [
                  {
                    ts: "100.000000",
                    reply_count: 2,
                    latest_reply: deploys ? "102.000000" : "106.000000",
                    last_read: deploys ? "102.000000" : "50.000000",
                  },
                ],
              });
            }
            return Effect.succeed({
              messages: [
                {
                  ts: deploys ? "102.000000" : "106.000000",
                  thread_ts: "100.000000",
                  user: "UBEN",
                  text: "reply",
                },
              ],
            });
          },
        });
        const { rows } = yield* reads.listConversations({ tab: "threads" });
        expect(rows.map((row) => [row.ref, row.ts, row.unread])).toStrictEqual([
          [{ channelId: "CINCIDENTS", threadTs: "100.000000" }, "106.000000", true],
          [{ channelId: "CDEPLOYS", threadTs: "100.000000" }, "102.000000", false],
        ]);
        expect(argsOf("slack_get_thread_replies")).toHaveLength(4);
      }),
  );

  it.effect("keeps a thread's read markers when the channel info lookup fails", () =>
    Effect.gen(function* () {
      const mine = { id: "UME", name: "me" };
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: () =>
          Effect.fail(new SlackError({ reason: "unavailable", message: "offline" })),
        slack_search: () =>
          Effect.succeed({
            results: {
              messages: [hit("CDEPLOYS", "101.000000", "mine", mine, "100.000000")],
            },
          }),
        slack_get_thread_replies: ({ oldest }) =>
          Effect.succeed({
            messages:
              oldest === undefined
                ? [
                    {
                      ts: "100.000000",
                      reply_count: 2,
                      latest_reply: "102.000000",
                      last_read: "102.000000",
                    },
                  ]
                : [{ ts: "102.000000", thread_ts: "100.000000", user: "UBEN", text: "reply" }],
          }),
      });
      const list = yield* reads.listConversations({ tab: "threads" });
      expect(list.rows.map((row) => [row.ts, row.unread, row.replyCount])).toStrictEqual([
        ["102.000000", false, 2],
      ]);
      expect(list.degraded).toBe(true);
    }),
  );

  it.effect("keeps the newest fifteen threads", () =>
    Effect.gen(function* () {
      const hits = Array.from({ length: 16 }, (_, index) => ({
        channel_id: "CDEPLOYS",
        message_ts: `${index + 1}.000000`,
        content: `Reply ${index + 1}`,
      }));
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: hits } }),
        slack_get_thread_replies: ({ thread_ts }) =>
          Effect.succeed({ messages: [{ ts: thread_ts }] }),
      });
      const { rows } = yield* reads.listConversations({ tab: "threads" });
      expect(rows.map((row) => row.ts)).toStrictEqual(
        Array.from({ length: 15 }, (_, index) => `${16 - index}.000000`),
      );
      expect(argsOf("slack_get_thread_replies")).toHaveLength(15);
    }),
  );
});

describe("SlackReads.listConversations channels", () => {
  it.effect("lists channels from the user's own messages and never crawls channels", () =>
    Effect.gen(function* () {
      const mine = { id: "UME", name: "me" };
      const { reads, calls, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: (args) =>
          args.channel_id === "GLEGACY"
            ? Effect.succeed({ channel: { id: "GLEGACY", name: "legacy", is_private: true } })
            : args.channel_id === "GMPIM"
              ? Effect.succeed({ channel: { id: "GMPIM", is_mpim: true } })
              : directoryHandlers.slack_get_channel_info!(args),
        slack_search: () =>
          Effect.succeed({
            results: {
              messages: [
                hit("DADA", "40.000000", "dm", mine),
                hit("GPRIVATE", "35.000000", "group", mine),
                hit("GMPIM", "34.000000", "mpim", mine),
                hit("GLEGACY", "32.000000", "legacy private", mine),
                hit("CDEPLOYS", "30.000000", "Deploying", mine),
                hit("CINCIDENTS", "20.000000", "Paging", mine),
                hit("CDEPLOYS", "10.000000", "Earlier", mine),
              ],
            },
          }),
      });
      const { rows } = yield* reads.listConversations({ tab: "channels" });
      expect(
        rows.map((row) => [row.key, row.conversation.kind, row.preview, row.unreadCount]),
      ).toStrictEqual([
        ["GLEGACY@32.000000", "private-channel", "legacy private", null],
        ["CDEPLOYS@30.000000", "channel", "Deploying", null],
        ["CINCIDENTS@20.000000", "channel", "Paging", null],
      ]);
      expect(argsOf("slack_search")).toStrictEqual([
        {
          query: "from:me",
          channel_types: ["public_channel", "private_channel"],
          sort: "timestamp",
          limit: 20,
        },
      ]);
      expect(new Set(calls.map((call) => call.tool))).toStrictEqual(
        new Set(["slack_search", "slack_get_channel_info"]),
      );
    }),
  );

  it.effect("looks up at most four conversations at once", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const started = yield* Queue.unbounded<string>();
      let inFlight = 0;
      let peak = 0;
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          Effect.succeed({
            results: {
              messages: Array.from({ length: 8 }, (_, index) =>
                hit(`C${String(index + 1).padStart(3, "0")}`, `${index + 1}.000000`, "hi", ada),
              ),
            },
          }),
        slack_get_channel_info: ({ channel_id }) =>
          Effect.gen(function* () {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            yield* Queue.offer(started, channel_id);
            yield* Deferred.await(release);
            inFlight -= 1;
            return { channel: { id: channel_id, name: channel_id } };
          }),
      });
      const pending = yield* reads
        .listConversations({ tab: "channels" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.forEach([1, 2, 3, 4], () => Queue.take(started));
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(pending)).rows).toHaveLength(8);
      expect(peak).toBe(4);
    }),
  );

  it.effect("keeps the twenty most recent channels", () =>
    Effect.gen(function* () {
      const hits = Array.from({ length: 21 }, (_, index) =>
        hit(`C${String(index + 1).padStart(3, "0")}`, `${index + 1}.000000`, "hi", ada),
      );
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: hits } }),
      });
      const { rows } = yield* reads.listConversations({ tab: "channels" });
      expect(rows).toHaveLength(20);
      expect(rows.at(-1)?.ref).toStrictEqual({ channelId: "C002" });
    }),
  );
});

describe("SlackReads.search", () => {
  const longText = `Deploy <@UADA|ada> ${"x".repeat(200)}`;
  const searchHandlers: Handlers = {
    ...directoryHandlers,
    slack_search: () =>
      Effect.succeed({
        results: {
          messages: [
            hit("CDEPLOYS", "50.000000", longText, ada, "40.000000"),
            hit("CINCIDENTS", "45.000000", "Deploy failed", ben),
          ],
        },
        response_metadata: { next_cursor: "page2" },
      }),
  };

  it.effect("returns full text only when asked and passes the query, limit and cursor", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup(searchHandlers);
      const full = yield* reads.search(
        { query: "deploy in:#deploys", limit: 5, cursor: "page1" },
        { fullText: true },
      );
      expect(full.query).toBe("deploy in:#deploys");
      expect(full.nextCursor).toBe("page2");
      expect(full.hits.map((hit) => hit.text)).toStrictEqual([longText, "Deploy failed"]);
      expect(full.hits.map(({ row }) => row.author)).toStrictEqual([ada, ben]);
      expect(full.hits[0]?.row.ref).toStrictEqual({
        channelId: "CDEPLOYS",
        threadTs: "40.000000",
      });
      expect(full.hits[0]?.row).not.toHaveProperty("reason");
      expect(full.hits[0]?.row.preview).toHaveLength(160);

      const summary = yield* reads.search({ query: "deploy" });
      expect(summary.hits).toHaveLength(2);
      for (const searchHit of summary.hits) expect(searchHit).not.toHaveProperty("text");
      expect(argsOf("slack_get_user_profile")).toStrictEqual([]);
      expect(argsOf("slack_search")).toStrictEqual([
        {
          query: "deploy in:#deploys",
          channel_types: ["public_channel", "private_channel", "mpim", "im"],
          sort: "timestamp",
          limit: 5,
          cursor: "page1",
        },
        {
          query: "deploy",
          channel_types: ["public_channel", "private_channel", "mpim", "im"],
          sort: "timestamp",
          limit: 20,
        },
      ]);
    }),
  );

  it.effect("spends the search budget and never caches results", () =>
    Effect.gen(function* () {
      const { reads, budget, argsOf } = yield* setup(searchHandlers);
      yield* reads.search({ query: "deploy" });
      yield* reads.search({ query: "deploy" });
      expect(argsOf("slack_search")).toHaveLength(2);
      yield* spend(budget, 8);
      expect(yield* Effect.flip(reads.search({ query: "deploy" }))).toMatchObject({
        reason: "rate-limited",
        retryAfterSeconds: 60,
      });
      expect(argsOf("slack_search")).toHaveLength(2);
    }),
  );
});

describe("SlackReads.readConversation", () => {
  const history = [
    { ts: "30.000000", user: "UADA", text: "third" },
    { ts: "20.000000", user: "UADA", text: "second" },
    { ts: "10.000000", user: "UADA", text: "first" },
  ];
  const readHandlers: Handlers = {
    ...directoryHandlers,
    slack_get_channel_info: ({ channel_id }) =>
      Effect.succeed({ channel: { id: channel_id, name: "deploys", last_read: "20.000000" } }),
    slack_get_channel_history: () =>
      Effect.succeed({
        messages: history,
        has_more: true,
        response_metadata: { next_cursor: "older" },
      }),
  };
  const channelWithTopic = {
    id: deploys,
    name: "deploys",
    last_read: "20.000000",
    topic: { value: "Release train\nPing <@UADA|Ada Park> for rollbacks" },
    purpose: { value: "Release coordination" },
  };

  it.effect.each([
    {
      label: "Slack refuses the conversation's info",
      input: { channelId: deploys },
      handlers: {
        ...readHandlers,
        slack_get_channel_info: () => Effect.fail(channelNotFound),
      } satisfies Handlers,
    },
    {
      label: "Slack refuses the history",
      input: { channelId: deploys },
      handlers: {
        ...readHandlers,
        slack_get_channel_history: () => Effect.fail(channelNotFound),
      } satisfies Handlers,
    },
    {
      label: "Slack refuses the thread replies",
      input: { channelId: deploys, threadTs: SlackTs.make("100.000000") },
      handlers: {
        ...readHandlers,
        slack_get_thread_replies: () => Effect.fail(channelNotFound),
      } satisfies Handlers,
    },
  ])("fails not-found when $label as channel_not_found", ({ handlers, input }) =>
    Effect.gen(function* () {
      const { reads } = yield* setup(handlers);
      const error = yield* Effect.flip(reads.readConversation(input));
      expect(error.reason).toBe("not-found");
    }),
  );

  it.effect("does not read history once the info says the conversation is unreadable", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_info: () => Effect.fail(channelNotFound),
      });
      yield* Effect.flip(reads.readConversation({ channelId: deploys }));
      expect(argsOf("slack_get_channel_history")).toHaveLength(0);
    }),
  );

  it.effect("returns a channel oldest first with resolved authors and the older-page cursor", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_history: () =>
          Effect.succeed({
            messages: [
              { ts: "30.000000", user: "UBEN", author_name: "  Ben Ortiz  ", text: "third" },
              { ts: "20.000000", user: "UGHOST", text: "second" },
              { ts: "10.000000", user: "UADA", text: "first" },
            ],
            has_more: true,
            response_metadata: { next_cursor: "older" },
          }),
        slack_get_user_profile: ({ user_id }) =>
          user_id === "UADA"
            ? Effect.succeed({ profile: { display_name: "Ada Park", real_name: "Ada Legal" } })
            : Effect.fail(missingScope),
      });
      const page = yield* reads.readConversation({ channelId: deploys, limit: 3, cursor: "c1" });
      expect(page).toStrictEqual({
        ref: { channelId: "CDEPLOYS" },
        conversation: { id: "CDEPLOYS", kind: "channel", name: "deploys" },
        messages: [
          { ts: "10.000000", author: ada, text: "first", files: [] },
          {
            ts: "20.000000",
            author: { id: "UGHOST", name: null, isBot: false },
            text: "second",
            files: [],
          },
          { ts: "30.000000", author: ben, text: "third", files: [] },
        ],
        nextCursor: "older",
        unread: true,
        slackLastReadTs: "20.000000",
        permalink: "",
      });
      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 3, resolve_names: true, cursor: "c1" },
      ]);
      expect(argsOf("slack_get_user_profile")).toHaveLength(2);
      expect(argsOf("slack_get_user_profile")).toContainEqual({ user_id: "UADA" });
      expect(argsOf("slack_get_user_profile")).toContainEqual({ user_id: "UGHOST" });
    }),
  );

  it.effect.each([
    {
      label: "a one-character inline name without a user id",
      message: { author_name: "Q", bot_id: "BBOT" },
      author: { name: "Q", isBot: true },
      profileCalls: [],
    },
    {
      label: "Slackbot with an inline name and no bot id",
      message: { author_name: "Slackbot", user: "USLACKBOT" },
      author: { id: "USLACKBOT", name: "Slackbot", isBot: true },
      profileCalls: [],
    },
    {
      label: "an inline name with a malformed user id",
      message: { author_name: "  Guest  ", user: "invalid" },
      author: { name: "Guest", isBot: false },
      profileCalls: [],
    },
    {
      label: "an empty inline name with a user id",
      message: { author_name: "", user: "UADA" },
      author: { id: "UADA", name: "Ada Legal", isBot: false },
      profileCalls: [{ user_id: "UADA" }],
    },
    {
      label: "a whitespace-only inline name with a user id",
      message: { author_name: " \t\n", user: "UADA" },
      author: { id: "UADA", name: "Ada Legal", isBot: false },
      profileCalls: [{ user_id: "UADA" }],
    },
    {
      label: "a bot id without a user id or inline name",
      message: { bot_id: "BBOT" },
      author: { name: null, isBot: true },
      profileCalls: [],
    },
    {
      label: "a bot id with a whitespace-only name and an empty user id",
      message: { author_name: " \t", user: "", bot_id: "BBOT" },
      author: { name: null, isBot: true },
      profileCalls: [],
    },
    {
      label: "no author fields",
      message: {},
      author: null,
      profileCalls: [],
    },
    {
      label: "an empty inline name and a malformed user id",
      message: { author_name: "", user: "invalid" },
      author: null,
      profileCalls: [],
    },
  ])("returns the author for $label", ({ message, author, profileCalls }) =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_history: () =>
          Effect.succeed({ messages: [{ ts: "10.000000", ...message }] }),
        slack_get_user_profile: () =>
          Effect.succeed({ profile: { display_name: " ", real_name: "Ada Legal" } }),
      });
      const page = yield* reads.readConversation({ channelId: deploys });

      expect(page.messages.map((message) => message.author)).toStrictEqual([author]);
      expect(argsOf("slack_get_user_profile")).toStrictEqual(profileCalls);
    }),
  );

  it.effect("returns unchanged history without a topic when Slack refuses channel info scope", () =>
    Effect.gen(function* () {
      const { reads } = yield* setup({
        ...readHandlers,
        slack_get_channel_info: () => Effect.fail(missingScope),
      });
      expect(yield* reads.readConversation({ channelId: deploys })).toStrictEqual({
        ref: { channelId: "CDEPLOYS" },
        conversation: { id: "CDEPLOYS", kind: "channel", name: null },
        messages: [
          { ts: "10.000000", author: ada, text: "first", files: [] },
          { ts: "20.000000", author: ada, text: "second", files: [] },
          { ts: "30.000000", author: ada, text: "third", files: [] },
        ],
        nextCursor: "older",
        unread: true,
        permalink: "",
      });
    }),
  );

  it.effect(
    "adds a topic to the reader summary without adding it to cached list or search rows",
    () =>
      Effect.gen(function* () {
        const { reads } = yield* setup({
          ...readHandlers,
          slack_get_channel_info: () => Effect.succeed({ channel: channelWithTopic }),
          slack_search: () =>
            Effect.succeed({
              results: { messages: [hit("CDEPLOYS", "30.000000", "Deploying", ada)] },
            }),
        });
        yield* reads.setIdentity(ident);
        const rowSummary = { id: deploys, kind: "channel", name: "deploys", teamId: team };
        const readerSummary = {
          ...rowSummary,
          topic: "Release train Ping @Ada Park for rollbacks",
        };
        const before = yield* reads.listConversations({ tab: "channels" });
        expect(before.rows.map((row) => row.conversation)).toStrictEqual([rowSummary]);

        const result = yield* reads.readConversation({ channelId: deploys });
        expect(result.conversation).toStrictEqual(readerSummary);
        expect(encodeConversation(result).conversation).toStrictEqual(readerSummary);

        const after = yield* reads.listConversations({ tab: "channels" });
        expect(after.rows.map((row) => row.conversation)).toStrictEqual([rowSummary]);
        const search = yield* reads.search({ query: "Deploying" });
        expect(search.hits.map(({ row }) => row.conversation)).toStrictEqual([rowSummary]);
      }),
  );

  it.effect("returns only messages newer than after and passes it as oldest", () =>
    Effect.gen(function* () {
      const { reads, localState, argsOf } = yield* setup(readHandlers);
      yield* reads.setIdentity({ userId: me, teamId: team });
      const refresh = yield* reads.readConversation({
        channelId: deploys,
        after: SlackTs.make("20.000000"),
      });
      expect(refresh.messages.map((message) => message.ts)).toStrictEqual(["30.000000"]);
      expect(refresh.unread).toBe(true);
      expect(refresh.conversation.teamId).toBe("TTEAM");
      expect(refresh.permalink).toBe("https://app.slack.com/client/TTEAM/CDEPLOYS");
      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 50, resolve_names: true, oldest: "20.000000" },
      ]);

      const caughtUp = yield* reads.readConversation({
        channelId: deploys,
        after: SlackTs.make("30.000000"),
      });
      expect(caughtUp.messages).toStrictEqual([]);
      expect(caughtUp.unread).toBe(true);

      yield* localState.markSeen("CDEPLOYS", SlackTs.make("30.000000"));
      const seen = yield* reads.readConversation({
        channelId: deploys,
        after: SlackTs.make("30.000000"),
      });
      expect(seen.messages).toStrictEqual([]);
      expect(seen.unread).toBe(false);
      expect(seen.seenTs).toBe("30.000000");
    }),
  );

  it.effect("reads a thread with the parent's read marker", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: { ...channelWithTopic, is_private: true, topic: { value: "" } },
          }),
        slack_get_thread_replies: () =>
          Effect.succeed({
            messages: [
              {
                ts: "100.000000",
                user: "UADA",
                text: "parent",
                reply_count: 2,
                latest_reply: "102.000000",
                last_read: "101.000000",
              },
              { ts: "101.000000", thread_ts: "100.000000", user: "UBEN", text: "one" },
              { ts: "102.000000", thread_ts: "100.000000", user: "UBEN", text: "two" },
            ],
            has_more: false,
            response_metadata: { next_cursor: "ignored" },
          }),
      });
      yield* reads.setIdentity({ userId: me, teamId: team });
      const thread = yield* reads.readThread({
        channelId: deploys,
        threadTs: SlackTs.make("100.000000"),
      });
      expect(thread.ref).toStrictEqual({ channelId: "CDEPLOYS", threadTs: "100.000000" });
      expect(thread.conversation).toStrictEqual({
        id: deploys,
        kind: "private-channel",
        name: "deploys",
        teamId: team,
        topic: "Release coordination",
      });
      expect(thread.messages[0]).toStrictEqual({
        ts: "100.000000",
        author: ada,
        text: "parent",
        replyCount: 2,
        latestReplyTs: "102.000000",
        files: [],
      });
      expect(thread.messages.map((message) => message.ts)).toStrictEqual([
        "100.000000",
        "101.000000",
        "102.000000",
      ]);
      expect(thread.unread).toBe(true);
      expect(thread.slackLastReadTs).toBe("101.000000");
      expect(thread).not.toHaveProperty("nextCursor");
      expect(thread.permalink).toBe(
        "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-100.000000",
      );
      expect(argsOf("slack_get_thread_replies")).toStrictEqual([
        { channel_id: "CDEPLOYS", thread_ts: "100.000000", limit: 50, resolve_names: true },
      ]);
    }),
  );

  it.effect("reads only a thread's newer replies with after and keeps the parent's marker", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_thread_replies: () =>
          Effect.succeed({
            messages: [
              {
                ts: "100.000000",
                user: "UADA",
                text: "parent",
                reply_count: 2,
                latest_reply: "102.000000",
                last_read: "101.000000",
              },
              { ts: "101.000000", thread_ts: "100.000000", user: "UBEN", text: "one" },
              { ts: "102.000000", thread_ts: "100.000000", user: "UBEN", text: "two" },
            ],
          }),
      });
      const threadTs = SlackTs.make("100.000000");
      const refresh = yield* reads.readConversation({
        channelId: deploys,
        threadTs,
        after: SlackTs.make("101.000000"),
      });
      expect(refresh.messages.map((message) => message.ts)).toStrictEqual(["102.000000"]);
      expect(refresh.slackLastReadTs).toBe("101.000000");
      expect(refresh.unread).toBe(true);
      expect(argsOf("slack_get_thread_replies")).toStrictEqual([
        {
          channel_id: "CDEPLOYS",
          thread_ts: "100.000000",
          limit: 50,
          resolve_names: true,
          oldest: "101.000000",
        },
      ]);

      const caughtUp = yield* reads.readConversation({
        channelId: deploys,
        threadTs,
        after: SlackTs.make("102.000000"),
      });
      expect(caughtUp.messages).toStrictEqual([]);
      expect(caughtUp.slackLastReadTs).toBe("101.000000");
      expect(caughtUp.unread).toBe(true);
    }),
  );
});

describe("SlackReads.searchWithBudget", () => {
  it.effect(
    "keeps the caller's arguments on the group-DM retry and spends a slot per attempt",
    () =>
      Effect.gen(function* () {
        const { gateway, budget, argsOf } = yield* setup({
          slack_search: ({ channel_types }) =>
            channel_types?.includes("mpim")
              ? Effect.fail(missingScope)
              : Effect.succeed({ results: { messages: [adaLunch] } }),
        });
        yield* spend(budget, 8);
        const result = yield* SlackReads.searchWithBudget(
          { gateway, budget },
          { query: "<@UME>", channel_types: ["public_channel", "mpim"], after: 5, limit: 20 },
        );
        expect(result.degraded).toBe(true);
        expect(argsOf("slack_search")).toStrictEqual([
          {
            query: "<@UME>",
            channel_types: ["public_channel", "mpim"],
            after: 5,
            limit: 20,
            sort: "timestamp",
          },
          {
            query: "<@UME>",
            channel_types: ["public_channel"],
            after: 5,
            limit: 20,
            sort: "timestamp",
          },
        ]);
        expect(yield* Effect.flip(budget.acquire)).toMatchObject({ reason: "rate-limited" });
      }),
  );
});
