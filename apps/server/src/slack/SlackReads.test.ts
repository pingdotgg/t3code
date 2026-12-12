import { describe, expect, it } from "@effect/vitest";
import {
  SlackChannelId,
  SlackConversation,
  SlackError,
  SlackTeamId,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
import * as SlackStore from "./SlackStore.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

const encodeConversation = Schema.encodeSync(SlackConversation);
const database = SlackStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

interface TestContext {
  /** Completes once per background list refresh that failed and kept the stored rows. */
  readonly refreshFailed: Effect.Effect<void>;
}

type TestBody = (
  context: TestContext,
) => Effect.Effect<
  void,
  SlackError | SlackStore.SlackStoreError,
  SlackStore.SlackStore | Scope.Scope
>;

// An unexpected success fails the test as a defect.
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect).pipe(Effect.orDie);

const withDatabase = (body: TestBody) =>
  Effect.gen(function* () {
    const failures = yield* Queue.unbounded<void>();
    const logger = Logger.make(({ message }) => {
      const [first] = Array.isArray(message) ? message : [message];
      if (typeof first === "string" && first.startsWith("Slack list refresh failed")) {
        Queue.offerUnsafe(failures, undefined);
      }
    });
    yield* body({ refreshFailed: Queue.take(failures).pipe(Effect.orDie) }).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  }).pipe(Effect.provide(database));

const test = (name: string, body: TestBody) => it.effect(name, () => withDatabase(body));

const adaPhoto = "https://avatars.slack-edge.com/ada_72.png";

const storedPerson = (
  id: string,
  name: string,
  avatarUrl: string | null = null,
): SlackStore.SlackStoredPerson => ({
  id,
  name,
  displayName: null,
  realName: null,
  avatarUrl,
  isBot: false,
  deleted: false,
  updatedAt: 0,
});

// Builds reads over the test's shared database, so a second call stands in for a restarted server.
const setup = (handlers: Handlers) =>
  Effect.gen(function* () {
    const store = yield* SlackStore.SlackStore;
    // A recent directory load keeps the directory's own loader from calling Slack.
    yield* store.setDirectoryLoadedAt(yield* Clock.currentTimeMillis);
    yield* store.upsertPeople([
      storedPerson("UADA", "Ada Park", adaPhoto),
      storedPerson("UBEN", "Ben Ortiz"),
    ]);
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
    const directory = yield* SlackDirectory.make.pipe(
      Effect.provideService(SlackGateway, gateway),
      Effect.provideService(SlackStore.SlackStore, store),
    );
    const budget = yield* SlackSearchBudget.make;
    const localState = yield* SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerMemory));
    const reads = yield* SlackReads.make.pipe(
      Effect.provideService(SlackGateway, gateway),
      Effect.provideService(SlackDirectory.SlackDirectory, directory),
      Effect.provideService(SlackSearchBudget.SlackSearchBudget, budget),
      Effect.provideService(SlackLocalState.SlackLocalState, localState),
      Effect.provideService(SlackStore.SlackStore, store),
    );
    const argsOf = (tool: SlackReadTool) =>
      calls.filter((call) => call.tool === tool).map((call) => call.args);
    return { reads, gateway, budget, localState, store, calls, argsOf };
  });

const watchChanges = Effect.gen(function* () {
  const store = yield* SlackStore.SlackStore;
  const queue = yield* Stream.toQueue(store.changes, { capacity: "unbounded" });
  yield* Effect.yieldNow;
  // Skips earlier changes of other kinds; the change stream never ends.
  const next = <T extends SlackStore.SlackStoreChange["_tag"]>(
    tag: T,
    matches: (change: Extract<SlackStore.SlackStoreChange, { _tag: T }>) => boolean = () => true,
  ) =>
    Effect.gen(function* () {
      for (;;) {
        const change = yield* Queue.take(queue).pipe(Effect.orDie);
        if (
          change._tag === tag &&
          matches(change as Extract<SlackStore.SlackStoreChange, { _tag: T }>)
        ) {
          return change;
        }
      }
    });
  return { next };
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
const ada = { id: "UADA", name: "Ada Park", isBot: false, avatarUrl: adaPhoto };
const ben = { id: "UBEN", name: "Ben Ortiz", isBot: false };
const missingScope = new SlackError({ reason: "missing-scope", message: "missing_scope" });
const channelNotFound = new SlackError({ reason: "not-found", message: "channel_not_found" });
const unavailable = new SlackError({ reason: "unavailable", message: "offline" });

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
  slack_get_users: () => Effect.succeed({ members: [] }),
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

const offline: Handlers = {
  slack_get_users: () => Effect.succeed({ members: [] }),
  slack_search: () => Effect.fail(unavailable),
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

const groupRow = {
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
};

describe("SlackReads.listConversations from the local copy", () => {
  test("waits for Slack on a never-fetched tab, then serves stored rows after a restart without waiting", ({
    refreshFailed,
  }) =>
    Effect.gen(function* () {
      const first = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          Effect.succeed({ results: { messages: [adaLunch, groupPlanning, adaMorning] } }),
      });
      const fetched = yield* first.reads.listConversations({ tab: "dms" });
      expect(fetched).toStrictEqual({
        tab: "dms",
        rows: [adaRow, groupRow],
        fetchedAt: epoch,
        stale: false,
        degraded: true,
      });
      expect(first.argsOf("slack_search")).toStrictEqual([
        { query: "*", channel_types: ["im", "mpim"], sort: "timestamp", limit: 20 },
      ]);
      const callsAfterFetch = first.calls.length;
      expect(yield* first.reads.listConversations({ tab: "dms" })).toStrictEqual(fetched);
      expect(first.calls).toHaveLength(callsAfterFetch);

      const restarted = yield* setup(offline);
      expect(yield* restarted.reads.listConversations({ tab: "dms" })).toStrictEqual(fetched);
      yield* refreshFailed;
      expect(restarted.calls.map((call) => call.tool)).toStrictEqual(["slack_search"]);
      expect(yield* restarted.reads.listConversations({ tab: "dms" })).toStrictEqual({
        ...fetched,
        stale: true,
      });
    }));

  test("lists from Slack, not the stored rows, until the account is claimed, and stores nothing", () =>
    Effect.gen(function* () {
      const store = yield* SlackStore.SlackStore;
      yield* store.claimOwner(ident);
      const first = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaMorning] } }),
      });
      yield* first.reads.setIdentity(ident);
      yield* first.reads.listConversations({ tab: "dms" });

      const restarted = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      expect(yield* restarted.reads.listConversations({ tab: "dms" })).toStrictEqual({
        tab: "dms",
        rows: [{ ...adaRow, author: { id: "UADA", name: "Ada Park", isBot: false } }],
        fetchedAt: epoch,
        stale: false,
        degraded: false,
      });
      expect(restarted.argsOf("slack_search")).toHaveLength(1);
      expect((yield* store.listEntries("dms")).entries.map((entry) => entry.sortTs)).toStrictEqual([
        "10.000000",
      ]);

      yield* restarted.reads.setIdentity(ident);
      const served = yield* restarted.reads.listConversations({ tab: "dms" });
      expect(served.rows.map((row) => row.key)).toStrictEqual(["DADA@10.000000"]);
    }));

  test("refreshes a restarted server's tab behind its stored rows and publishes the new list", () =>
    Effect.gen(function* () {
      const first = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaMorning] } }),
      });
      yield* first.reads.listConversations({ tab: "dms" });

      const restarted = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      const changes = yield* watchChanges;
      const served = yield* restarted.reads.listConversations({ tab: "dms" });
      expect(served.rows.map((row) => row.key)).toStrictEqual(["DADA@10.000000"]);
      expect(served.stale).toBe(false);
      expect(yield* changes.next("Lists")).toStrictEqual({ _tag: "Lists", tabs: ["dms"] });
      expect((yield* restarted.reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
        adaRow,
      ]);
      expect(restarted.argsOf("slack_search")).toHaveLength(1);
    }));

  test("serves a fresh tab for five minutes, then returns it stale and publishes the refresh", () =>
    Effect.gen(function* () {
      let messages = [adaLunch];
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages } }),
      });
      const fetched = yield* reads.listConversations({ tab: "dms" });
      messages = [hit("DADA", "30.000000", "Back from lunch", ada)];

      yield* TestClock.adjust("299999 millis");
      expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual(fetched);
      expect(argsOf("slack_search")).toHaveLength(1);

      yield* TestClock.adjust("1 millis");
      const changes = yield* watchChanges;
      expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual({
        ...fetched,
        stale: true,
      });
      expect(yield* changes.next("Lists")).toStrictEqual({ _tag: "Lists", tabs: ["dms"] });

      const refreshed = yield* reads.listConversations({ tab: "dms" });
      expect(refreshed.stale).toBe(false);
      expect(refreshed.fetchedAt).toBe("1970-01-01T00:05:00.000Z");
      expect(refreshed.rows.map((row) => [row.key, row.preview])).toStrictEqual([
        ["DADA@30.000000", "Back from lunch"],
      ]);
      expect(argsOf("slack_search")).toHaveLength(2);
    }));

  it.effect.each([
    { failure: "the search budget is spent", searches: 1 },
    { failure: "Slack is unreachable", searches: 2 },
  ] as const)(
    "keeps the stored rows and marks the tab stale when a background refresh fails because $failure",
    ({ failure, searches }) =>
      withDatabase(({ refreshFailed }) =>
        Effect.gen(function* () {
          let online = true;
          const { reads, budget, store, argsOf } = yield* setup({
            ...directoryHandlers,
            slack_search: () =>
              online
                ? Effect.succeed({ results: { messages: [adaLunch] } })
                : Effect.fail(unavailable),
          });
          const fetched = yield* reads.listConversations({ tab: "dms" });
          const storedEntries = yield* store.listEntries("dms");

          yield* TestClock.adjust("5 minutes");
          if (failure === "the search budget is spent") yield* spend(budget, 10);
          else online = false;
          expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual({
            ...fetched,
            stale: true,
          });
          yield* refreshFailed;
          expect(yield* reads.listConversations({ tab: "dms" })).toStrictEqual({
            ...fetched,
            stale: true,
          });
          expect(yield* store.listEntries("dms")).toStrictEqual(storedEntries);
          expect(argsOf("slack_search")).toHaveLength(searches);
        }),
      ),
  );

  test("fails rate-limited with the retry seconds when a never-fetched tab finds the budget spent", () =>
    Effect.gen(function* () {
      const { reads, budget, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [] } }),
      });
      yield* spend(budget, 10);
      const error = yield* failure(reads.listConversations({ tab: "channels" }));
      expect(error).toMatchObject({ reason: "rate-limited", retryAfterSeconds: 60 });
      expect(argsOf("slack_search")).toHaveLength(0);
      expect(Option.isNone((yield* store.listEntries("channels")).fetchedAt)).toBe(true);
    }));

  test("fails a never-fetched tab with Slack's error when Slack is unreachable", () =>
    Effect.gen(function* () {
      const { reads } = yield* setup(offline);
      expect(yield* failure(reads.listConversations({ tab: "dms" }))).toBe(unavailable);
    }));

  test("pauses the budget for Slack's retry-after when Slack rate-limits a search", () =>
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
      expect(yield* failure(reads.listConversations({ tab: "threads" }))).toBe(upstream);
      expect(yield* failure(budget.acquire)).toMatchObject({
        reason: "rate-limited",
        retryAfterSeconds: 30,
      });
    }));

  test("retries a group-DM search refused for scope once with DMs only", () =>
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
    }));

  test("flips a DM row to read after markSeen without calling Slack", () =>
    Effect.gen(function* () {
      const { reads, localState, calls } = yield* setup({
        ...directoryHandlers,
        slack_search: () => Effect.succeed({ results: { messages: [adaLunch] } }),
      });
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      const before = calls.length;
      yield* localState.markSeen("DADA", SlackTs.make("19.999999"));
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([adaRow]);
      yield* localState.markSeen("DADA", SlackTs.make("20.000000"));
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
        { ...adaRow, unread: false, unreadCount: 0 },
      ]);
      expect(calls.length).toBe(before);
    }));

  test("shares one search between concurrent lists of a never-fetched tab", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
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
      expect((yield* Fiber.join(first)).rows).toStrictEqual([adaRow]);
      expect((yield* Fiber.join(second)).rows).toStrictEqual([adaRow]);
      expect(argsOf("slack_search")).toHaveLength(1);
    }));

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
  ] as const)("waits for Slack again after $name: $cleared", ({ steps, cleared }) =>
    Effect.gen(function* () {
      let online = true;
      const { reads, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          online ? Effect.succeed({ results: { messages: [adaLunch] } }) : Effect.fail(unavailable),
      });
      yield* reads.setIdentity(ident);
      expect((yield* reads.listConversations({ tab: "dms" })).rows).toStrictEqual([
        { ...adaRow, conversation: { ...adaRow.conversation, teamId: team } },
      ]);
      yield* Effect.forEach(steps, (step) => reads.setIdentity(step));
      online = false;
      const result = yield* Effect.result(reads.listConversations({ tab: "dms" }));
      if (cleared) {
        expect(result).toMatchObject({ _tag: "Failure", failure: unavailable });
        expect(argsOf("slack_search")).toHaveLength(2);
      } else {
        expect(result._tag === "Success" ? result.success.rows.map((row) => row.key) : []).toEqual([
          "DADA@20.000000",
        ]);
        expect(argsOf("slack_search")).toHaveLength(1);
      }
    }).pipe(Effect.provide(database)),
  );

  test("fails a list whose refresh outlived an account change and serves the new account", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let switched = false;
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          switched
            ? Effect.succeed({ results: { messages: [adaMorning] } })
            : Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ results: { messages: [adaLunch] } }),
              ),
      });
      yield* reads.setIdentity(ident);
      const pending = yield* reads
        .listConversations({ tab: "dms" })
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* reads.setIdentity({ userId: otherUser, teamId: otherTeam });
      switched = true;
      const queued = yield* reads.listConversations({ tab: "dms" });
      expect(queued.rows).toMatchObject([
        { key: "DADA@10.000000", conversation: { teamId: otherTeam }, preview: "Morning" },
      ]);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "unavailable" },
      });
      expect((yield* store.listEntries("dms")).entries).toMatchObject([
        { channelId: "DADA", sortTs: "10.000000" },
      ]);
      expect(argsOf("slack_search")).toHaveLength(2);
    }));
});

describe("SlackReads.listConversations threads", () => {
  const mine = { id: "UME", name: "me" };
  const deployReply = hit("CDEPLOYS", "101.000000", "Rolling out", mine, "100.000000");
  const deployStart = hit("CDEPLOYS", "100.500000", "Starting", mine, "100.000000");
  const incidentReply = hit("CINCIDENTS", "201.000000", "Fixed it", mine, "200.000000");
  const threadHandlers: Handlers = {
    ...directoryHandlers,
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
  };

  test("shows each thread's last reply, read up to the user's own reply, from the local copy", () =>
    Effect.gen(function* () {
      const { reads, localState, argsOf } = yield* setup(threadHandlers);
      yield* reads.setIdentity(ident);
      const list = yield* reads.listConversations({ tab: "threads" });
      expect(list.rows).toStrictEqual([
        {
          key: "CINCIDENTS@201.000000",
          ref: { channelId: "CINCIDENTS", threadTs: "200.000000" },
          conversation: { id: "CINCIDENTS", kind: "channel", name: "cincidents", teamId: team },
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
          conversation: { id: "CDEPLOYS", kind: "channel", name: "cdeploys", teamId: team },
          author: { id: "UBEN", name: "Ben Ortiz", isBot: true },
          ts: "102.000000",
          preview: "Shipped @ada",
          unread: true,
          unreadCount: null,
          readable: true,
          permalink: "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-100.000000",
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
        oldest: "101.999999",
        limit: 1,
        resolve_names: true,
      });

      yield* reads.listConversations({ tab: "threads" });
      expect(argsOf("slack_get_thread_replies")).toHaveLength(3);
      yield* localState.markSeen("CDEPLOYS/100.000000", SlackTs.make("102.000000"));
      expect(
        (yield* reads.listConversations({ tab: "threads" })).rows.map((row) => row.unread),
      ).toStrictEqual([false, false]);
    }));

  test("reads only each thread's parent on a refresh once its last reply is stored", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup(threadHandlers);
      yield* reads.listConversations({ tab: "threads" });
      yield* TestClock.adjust("5 minutes");
      const changes = yield* watchChanges;
      yield* reads.listConversations({ tab: "threads" });
      yield* changes.next("Lists");
      const replies = argsOf("slack_get_thread_replies");
      expect(replies).toHaveLength(5);
      expect(replies.slice(3)).toStrictEqual(
        expect.arrayContaining([
          { channel_id: "CDEPLOYS", thread_ts: "100.000000", limit: 1, resolve_names: true },
          { channel_id: "CINCIDENTS", thread_ts: "200.000000", limit: 1, resolve_names: true },
        ]),
      );
    }));

  test("keeps same-ts threads in different channels apart and reads each parent's marker", () =>
    Effect.gen(function* () {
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
          const inDeploys = channel_id === "CDEPLOYS";
          if (oldest === undefined) {
            return Effect.succeed({
              messages: [
                {
                  ts: "100.000000",
                  reply_count: 2,
                  latest_reply: inDeploys ? "102.000000" : "106.000000",
                  last_read: inDeploys ? "102.000000" : "50.000000",
                },
              ],
            });
          }
          return Effect.succeed({
            messages: [
              {
                ts: inDeploys ? "102.000000" : "106.000000",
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
    }));

  test("keeps a thread's read markers when the channel info lookup fails", () =>
    Effect.gen(function* () {
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: () => Effect.fail(unavailable),
        slack_search: () =>
          Effect.succeed({
            results: { messages: [hit("CDEPLOYS", "101.000000", "mine", mine, "100.000000")] },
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
    }));

  test("reads a thread as read when Slack's marker covers its newest reply and the user has no reply in it", () =>
    Effect.gen(function* () {
      const { reads } = yield* setup({
        ...directoryHandlers,
        slack_search: () =>
          Effect.succeed({
            results: {
              messages: [hit("CDEPLOYS", "101.000000", "from Ben", ben, "100.000000")],
            },
          }),
        slack_get_thread_replies: ({ oldest }) =>
          Effect.succeed({
            messages:
              oldest === undefined
                ? [
                    {
                      ts: "100.000000",
                      user: "UADA",
                      reply_count: 2,
                      latest_reply: "102.000000",
                      last_read: "102.000000",
                    },
                  ]
                : [{ ts: "102.000000", thread_ts: "100.000000", user: "UBEN", text: "reply" }],
          }),
      });
      yield* reads.setIdentity(ident);
      const list = yield* reads.listConversations({ tab: "threads" });
      expect(list.rows.map((row) => [row.ts, row.unread])).toStrictEqual([["102.000000", false]]);

      const thread = yield* reads.readThread({
        channelId: deploys,
        threadTs: SlackTs.make("100.000000"),
      });
      expect(thread.slackLastReadTs).toBe("102.000000");
      expect(thread.unread).toBe(false);
    }));

  test("keeps the newest fifteen threads", () =>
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
          Effect.succeed({ messages: [{ ts: thread_ts, text: `Reply ${thread_ts}` }] }),
      });
      const { rows } = yield* reads.listConversations({ tab: "threads" });
      expect(rows.map((row) => row.ts)).toStrictEqual(
        Array.from({ length: 15 }, (_, index) => `${16 - index}.000000`),
      );
      expect(argsOf("slack_get_thread_replies")).toHaveLength(15);
    }));
});

describe("SlackReads.listConversations channels", () => {
  test("lists channels from the user's own messages and never looks up DMs", () =>
    Effect.gen(function* () {
      const mine = { id: "UME", name: "me" };
      const { reads, argsOf } = yield* setup({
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
      expect(
        argsOf("slack_get_channel_info")
          .map((args) => (args as { readonly channel_id: string }).channel_id)
          .sort(),
      ).toStrictEqual(["CDEPLOYS", "CINCIDENTS", "GLEGACY", "GMPIM", "GPRIVATE"]);
    }));

  test("looks up at most four conversations at once", () =>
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
    }));

  test("keeps the twenty most recent channels", () =>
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
    }));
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

  test("returns full text only when asked and passes the query, limit and cursor", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup(searchHandlers);
      const full = yield* reads.search(
        { query: "deploy in:#deploys", limit: 5, cursor: "page1" },
        { fullText: true },
      );
      expect(full.nextCursor).toBe("page2");
      expect(full.hits.map((searchHit) => searchHit.text)).toStrictEqual([
        longText,
        "Deploy failed",
      ]);
      expect(full.hits[0]?.row.ref).toStrictEqual({ channelId: "CDEPLOYS", threadTs: "40.000000" });
      expect(full.hits[0]?.row.preview).toHaveLength(160);

      const summary = yield* reads.search({ query: "deploy" });
      for (const searchHit of summary.hits) expect(searchHit).not.toHaveProperty("text");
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
    }));

  test("spends the search budget and never caches results", () =>
    Effect.gen(function* () {
      const { reads, budget, argsOf } = yield* setup(searchHandlers);
      yield* reads.search({ query: "deploy" });
      yield* reads.search({ query: "deploy" });
      expect(argsOf("slack_search")).toHaveLength(2);
      yield* spend(budget, 8);
      expect(yield* failure(reads.search({ query: "deploy" }))).toMatchObject({
        reason: "rate-limited",
        retryAfterSeconds: 60,
      });
      expect(argsOf("slack_search")).toHaveLength(2);
    }));
});

const storedMessage = (
  ts: string,
  overrides: Partial<SlackStore.SlackStoredMessage> = {},
): SlackStore.SlackStoredMessage => ({
  channelId: "CDEPLOYS",
  ts,
  threadTs: null,
  userId: "UADA",
  authorName: null,
  text: `m${ts}`,
  subtype: null,
  files: [],
  reactions: [],
  replyCount: 0,
  replyUserIds: [],
  latestReplyTs: null,
  editedTs: null,
  permalink: null,
  fetchedAt: 0,
  ...overrides,
});

const deploysConversation = (updatedAt: number): SlackStore.SlackStoredConversation => ({
  id: "CDEPLOYS",
  kind: "channel",
  name: "deploys",
  topic: null,
  teamId: null,
  dmUserId: null,
  lastReadTs: "20.000000",
  unreadCount: null,
  latestTs: null,
  readable: true,
  updatedAt,
});

const secondsTs = (seconds: number) => `${seconds}.000000`;
const tsList = (conversation: { readonly messages: ReadonlyArray<{ readonly ts: string }> }) =>
  conversation.messages.map((message) => message.ts);

describe("SlackReads.readConversation from the local copy", () => {
  test("returns a synced conversation's newest page from the local copy and fetches newer at thirty seconds", () =>
    Effect.gen(function* () {
      const { reads, store, argsOf, calls } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_history: () =>
          Effect.succeed({ messages: [{ ts: "61.000000", user: "UBEN", text: "new" }] }),
      });
      const now = yield* Clock.currentTimeMillis;
      yield* store.upsertConversations([deploysConversation(now)]);
      yield* store.upsertPeople([storedPerson("UCASEY", "Casey")]);
      yield* store.upsertMessages(
        Array.from({ length: 59 }, (_, index) => storedMessage(secondsTs(index + 1))),
      );
      yield* store.upsertMessages([
        storedMessage("60.000000", {
          threadTs: "60.000000",
          reactions: [
            { name: "tada", count: 2, userIds: ["UME", "UADA"] },
            { name: "eyes", count: 1, userIds: ["UADA"] },
          ],
          replyCount: 4,
          replyUserIds: ["UBEN", "UADA", "UCASEY", "UDREW"],
          latestReplyTs: "70.000000",
        }),
      ]);
      yield* store.setHistorySync(
        { channelId: "CDEPLOYS", threadTs: null },
        { syncedAt: now, oldestTs: "0.000000", complete: true, newestSyncedTs: "60.000000" },
      );
      yield* reads.setIdentity(ident);
      const callsBefore = calls.length;

      const page = yield* reads.readConversation({ channelId: deploys });
      expect(tsList(page)).toStrictEqual(
        Array.from({ length: 50 }, (_, index) => secondsTs(index + 11)),
      );
      expect(page.messages[0]).toStrictEqual({
        ts: "11.000000",
        author: ada,
        text: "m11.000000",
        files: [],
      });
      expect(page.messages.at(-1)).toStrictEqual({
        ts: "60.000000",
        threadTs: "60.000000",
        author: ada,
        text: "m60.000000",
        replyCount: 4,
        latestReplyTs: "70.000000",
        reactions: [
          { name: "tada", count: 2, mine: true },
          { name: "eyes", count: 1, mine: false },
        ],
        replyPeople: [ben, ada, { id: "UCASEY", name: "Casey", isBot: false }],
        files: [],
      });
      expect(page.nextCursor).toBe("local:11.000000");
      expect(page.conversation).toStrictEqual({
        id: "CDEPLOYS",
        kind: "channel",
        name: "deploys",
        teamId: team,
      });
      expect(page.unread).toBe(true);
      expect(page.slackLastReadTs).toBe("20.000000");

      const older = yield* reads.readConversation({
        channelId: deploys,
        cursor: "local:11.000000",
      });
      expect(tsList(older)).toStrictEqual(
        Array.from({ length: 10 }, (_, index) => secondsTs(index + 1)),
      );
      expect(older).not.toHaveProperty("nextCursor");

      yield* TestClock.adjust("29999 millis");
      yield* reads.readConversation({ channelId: deploys });
      expect(calls).toHaveLength(callsBefore);

      yield* TestClock.adjust("1 millis");
      const changes = yield* watchChanges;
      expect(tsList(yield* reads.readConversation({ channelId: deploys })).at(-1)).toBe(
        "60.000000",
      );
      yield* changes.next("Messages", (change) => change.latestTs === "61.000000");
      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 100, resolve_names: true, oldest: "60.000000" },
      ]);
      expect(tsList(yield* reads.readConversation({ channelId: deploys })).at(-1)).toBe(
        "61.000000",
      );
    }));

  test("reads through to Slack past the oldest stored message without storing messages older than thirty days", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("40 days");
      // Forty days after the epoch, so the thirty-day window starts at ten days.
      const recent = secondsTs(3_400_000);
      const withinWindow = secondsTs(2_000_000);
      const ancient = secondsTs(500_000);
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_history: ({ latest }) =>
          Effect.succeed({
            messages:
              latest === undefined
                ? [
                    { ts: recent, user: "UADA", text: "recent" },
                    { ts: ancient, user: "UADA", text: "ancient" },
                  ]
                : [
                    { ts: withinWindow, user: "UADA", text: "within" },
                    { ts: ancient, user: "UADA", text: "ancient" },
                  ],
            has_more: false,
          }),
      });
      yield* store.upsertConversations([deploysConversation(yield* Clock.currentTimeMillis)]);
      const storedTs = Effect.map(
        store.messages({ channelId: "CDEPLOYS", threadTs: null, limit: 10 }),
        (messages) => messages.map((message) => message.ts),
      );

      const first = yield* reads.readConversation({ channelId: deploys });
      expect(tsList(first)).toStrictEqual([ancient, recent]);
      expect(first).not.toHaveProperty("nextCursor");
      expect(yield* storedTs).toStrictEqual([recent]);

      const fromStore = yield* reads.readConversation({ channelId: deploys });
      expect(tsList(fromStore)).toStrictEqual([recent]);
      expect(fromStore.nextCursor).toBe(`local:${recent}`);
      expect(argsOf("slack_get_channel_history")).toHaveLength(1);

      const pastOldest = yield* reads.readConversation({
        channelId: deploys,
        cursor: "local:3450000.000000",
        limit: 3,
      });
      expect(tsList(pastOldest)).toStrictEqual([ancient, withinWindow, recent]);
      expect(pastOldest).not.toHaveProperty("nextCursor");
      expect(argsOf("slack_get_channel_history").at(-1)).toStrictEqual({
        channel_id: "CDEPLOYS",
        limit: 2,
        resolve_names: true,
        latest: recent,
      });
      expect(yield* storedTs).toStrictEqual([withinWindow, recent]);
    }));

  test("fetches the messages between two syncs when another path stored a newer message alone", () =>
    Effect.gen(function* () {
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_history: ({ oldest }) =>
          Effect.succeed({
            messages:
              oldest === "60.000000"
                ? [65, 64, 63, 62, 61].map((seconds) => ({
                    ts: secondsTs(seconds),
                    user: "UADA",
                    text: `new ${seconds}`,
                  }))
                : [],
          }),
      });
      const now = yield* Clock.currentTimeMillis;
      yield* store.upsertConversations([deploysConversation(now)]);
      yield* store.upsertMessages(
        Array.from({ length: 60 }, (_, index) => storedMessage(secondsTs(index + 1))),
      );
      yield* store.setHistorySync(
        { channelId: "CDEPLOYS", threadTs: null },
        { syncedAt: now, oldestTs: "0.000000", complete: true, newestSyncedTs: "60.000000" },
      );
      yield* store.upsertMessages([storedMessage("65.000000")]);

      yield* TestClock.adjust("30 seconds");
      const changes = yield* watchChanges;
      yield* reads.readConversation({ channelId: deploys });
      yield* changes.next("Messages", (change) => change.latestTs === "65.000000");

      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 100, resolve_names: true, oldest: "60.000000" },
      ]);
      expect(tsList(yield* reads.readConversation({ channelId: deploys })).slice(-6)).toStrictEqual(
        [60, 61, 62, 63, 64, 65].map(secondsTs),
      );
    }));

  test("reads older history from Slack once the thirty-day prune removed what a full sync stored", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("40 days");
      const older = secondsTs(3_300_000);
      const newer = secondsTs(3_400_000);
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_history: ({ oldest }) =>
          Effect.succeed({
            messages:
              oldest === undefined
                ? [
                    { ts: newer, user: "UADA", text: "newer" },
                    { ts: older, user: "UADA", text: "older" },
                  ]
                : [],
            has_more: false,
          }),
      });
      yield* store.upsertConversations([deploysConversation(yield* Clock.currentTimeMillis)]);
      expect(tsList(yield* reads.readConversation({ channelId: deploys }))).toStrictEqual([
        older,
        newer,
      ]);

      yield* TestClock.adjust("31 days");
      expect(yield* store.pruneMessagesOlderThan(secondsTs(41 * 86_400))).toBe(2);
      const afterPrune = yield* reads.readConversation({ channelId: deploys });
      expect(tsList(afterPrune)).toStrictEqual([older, newer]);
      expect(
        argsOf("slack_get_channel_history").filter((args) => !("oldest" in (args as object))),
      ).toHaveLength(2);
    }));

  test("pages back to a listed thread's replies older than thirty days after the prune kept its parent", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("40 days");
      const parent = secondsTs(500_000);
      const oldReply = secondsTs(600_000);
      const recentReply = secondsTs(3_400_000);
      const threadTs = SlackTs.make(parent);
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_thread_replies: ({ latest }) =>
          Effect.succeed({
            messages:
              latest === undefined
                ? []
                : [
                    { ts: parent, user: "UADA", text: "parent" },
                    { ts: oldReply, user: "UADA", text: "old reply" },
                  ],
            has_more: false,
          }),
      });
      const now = yield* Clock.currentTimeMillis;
      yield* store.upsertConversations([deploysConversation(now)]);
      yield* store.upsertMessages(
        [parent, oldReply, recentReply].map((ts) => storedMessage(ts, { threadTs: parent })),
      );
      yield* store.replaceListEntries(
        "threads",
        [
          {
            tab: "threads",
            channelId: "CDEPLOYS",
            threadTs: parent,
            sortTs: recentReply,
            reason: null,
          },
        ],
        now,
      );
      yield* store.setHistorySync(
        { channelId: "CDEPLOYS", threadTs: parent },
        { syncedAt: now, oldestTs: "0.000000", complete: true, newestSyncedTs: recentReply },
      );
      expect(yield* store.pruneMessagesOlderThan(secondsTs(864_000))).toBe(1);

      const reopened = yield* reads.readConversation({ channelId: deploys, threadTs });
      expect(tsList(reopened)).toStrictEqual([parent, recentReply]);
      expect(reopened.nextCursor).toBe(`local:${recentReply}`);

      const older = yield* reads.readConversation({
        channelId: deploys,
        threadTs,
        cursor: `local:${recentReply}`,
      });
      expect(tsList(older)).toContain(oldReply);
      expect(argsOf("slack_get_thread_replies").at(-1)).toMatchObject({ latest: recentReply });
    }));

  test("pages every reply below the floor of a long thread, newest first, without looping on the parent", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("40 days");
      const parent = secondsTs(500_000);
      const recentReply = secondsTs(3_400_000);
      const oldReplies = Array.from({ length: 250 }, (_, index) => secondsTs(500_001 + index));
      const everything = [parent, ...oldReplies, recentReply];
      const { reads, store } = yield* setup({
        ...directoryHandlers,
        slack_get_thread_replies: ({ latest, cursor, limit }) => {
          const below = everything.filter(
            (ts) => latest === undefined || Number.parseFloat(ts) < Number.parseFloat(latest),
          );
          const offset = cursor === undefined ? 0 : Number(cursor);
          const size = limit ?? 100;
          return Effect.succeed({
            messages: below
              .slice(offset, offset + size)
              .map((ts) => ({ ts, user: "UADA", text: `r${ts}` })),
            has_more: offset + size < below.length,
            response_metadata: { next_cursor: String(offset + size) },
          });
        },
      });
      const now = yield* Clock.currentTimeMillis;
      yield* store.upsertConversations([deploysConversation(now)]);
      yield* store.upsertMessages(
        [parent, oldReplies[0] ?? parent, recentReply].map((ts) =>
          storedMessage(ts, { threadTs: parent }),
        ),
      );
      yield* store.replaceListEntries(
        "threads",
        [
          {
            tab: "threads",
            channelId: "CDEPLOYS",
            threadTs: parent,
            sortTs: recentReply,
            reason: null,
          },
        ],
        now,
      );
      yield* store.setHistorySync(
        { channelId: "CDEPLOYS", threadTs: parent },
        { syncedAt: now, oldestTs: "0.000000", complete: true, newestSyncedTs: recentReply },
      );
      expect(yield* store.pruneMessagesOlderThan(secondsTs(864_000))).toBe(1);

      const threadTs = SlackTs.make(parent);
      const reopened = yield* reads.readConversation({ channelId: deploys, threadTs });
      const seen = new Set(tsList(reopened));
      const pages: Array<ReadonlyArray<string>> = [];
      let cursor = reopened.nextCursor;
      while (cursor !== undefined && pages.length < 10) {
        expect(cursor).not.toBe(`local:${parent}`);
        const page = yield* reads.readConversation({
          channelId: deploys,
          threadTs,
          cursor,
          limit: 50,
        });
        pages.push(tsList(page));
        for (const ts of tsList(page)) seen.add(ts);
        cursor = page.nextCursor;
      }
      expect(pages.map((page) => page.length)).toStrictEqual([50, 50, 50, 50, 50, 1]);
      expect(pages[0]?.at(-1)).toBe(oldReplies.at(-1));
      expect(pages.at(-1)).toStrictEqual([parent]);
      expect([...seen].sort((a, b) => Number.parseFloat(a) - Number.parseFloat(b))).toStrictEqual(
        everything,
      );
    }));

  test("reads through to Slack, never the stored copy, until the account is claimed", () =>
    Effect.gen(function* () {
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_history: () =>
          Effect.succeed({ messages: [{ ts: "61.000000", user: "UBEN", text: "live" }] }),
      });
      const now = yield* Clock.currentTimeMillis;
      yield* store.claimOwner({ userId: "UME", teamId: "TTEAM" });
      yield* store.upsertConversations([deploysConversation(now)]);
      yield* store.upsertMessages([storedMessage("10.000000")]);
      const sync = {
        syncedAt: now,
        oldestTs: "0.000000",
        complete: true,
        newestSyncedTs: "10.000000",
      };
      yield* store.setHistorySync({ channelId: "CDEPLOYS", threadTs: null }, sync);

      const live = yield* reads.readConversation({ channelId: deploys });
      expect(tsList(live)).toStrictEqual(["61.000000"]);
      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 50, resolve_names: true },
      ]);
      expect(
        (yield* store.messages({ channelId: "CDEPLOYS", threadTs: null, limit: 10 })).map(
          (message) => message.ts,
        ),
      ).toStrictEqual(["10.000000"]);
      expect(yield* store.historySync({ channelId: "CDEPLOYS", threadTs: null })).toStrictEqual(
        Option.some(sync),
      );

      yield* reads.setIdentity(ident);
      expect(tsList(yield* reads.readConversation({ channelId: deploys }))).toStrictEqual([
        "10.000000",
      ]);
      expect(argsOf("slack_get_channel_history")).toHaveLength(1);
    }));

  test("stores a first read and backfills older history behind it", () =>
    Effect.gen(function* () {
      const { reads, store, argsOf } = yield* setup({
        ...directoryHandlers,
        slack_get_channel_info: () =>
          Effect.succeed({ channel: { id: "CDEPLOYS", name: "deploys" } }),
        slack_get_channel_history: ({ latest }) =>
          Effect.succeed(
            latest === undefined
              ? {
                  messages: [
                    { ts: "30.000000", user: "UADA", text: "third" },
                    { ts: "20.000000", user: "UADA", text: "second" },
                    { ts: "10.000000", user: "UADA", text: "first" },
                  ],
                  has_more: true,
                }
              : { messages: [{ ts: "5.000000", user: "UBEN", text: "zeroth" }], has_more: false },
          ),
      });
      const changes = yield* watchChanges;
      const page = yield* reads.readConversation({ channelId: deploys, limit: 3 });
      expect(tsList(page)).toStrictEqual(["10.000000", "20.000000", "30.000000"]);
      expect(page.nextCursor).toBe("local:10.000000");
      yield* changes.next("Messages", (change) => change.latestTs === "5.000000");
      expect(argsOf("slack_get_channel_history")).toStrictEqual([
        { channel_id: "CDEPLOYS", limit: 3, resolve_names: true },
        { channel_id: "CDEPLOYS", limit: 100, resolve_names: true, latest: "10.000000" },
      ]);
      expect(
        (yield* store.messages({ channelId: "CDEPLOYS", threadTs: null, limit: 10 })).map(
          (message) => message.ts,
        ),
      ).toStrictEqual(["5.000000", "10.000000", "20.000000", "30.000000"]);
    }));
});

describe("SlackReads.readConversation first read", () => {
  const history = [
    { ts: "30.000000", user: "UADA", text: "third" },
    { ts: "20.000000", user: "UADA", text: "second" },
    { ts: "10.000000", user: "UADA", text: "first" },
  ];
  const readHandlers: Handlers = {
    ...directoryHandlers,
    slack_get_channel_info: ({ channel_id }) =>
      Effect.succeed({ channel: { id: channel_id, name: "deploys", last_read: "20.000000" } }),
    slack_get_channel_history: () => Effect.succeed({ messages: history }),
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
  ])("fails not-found when $label", ({ handlers, input }) =>
    Effect.gen(function* () {
      const { reads } = yield* setup(handlers);
      const error = yield* failure(reads.readConversation(input));
      expect(error.reason).toBe("not-found");
    }).pipe(Effect.provide(database)),
  );

  test("does not read history once the info says the conversation is unreadable", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_info: () => Effect.fail(channelNotFound),
      });
      yield* failure(reads.readConversation({ channelId: deploys }));
      expect(argsOf("slack_get_channel_history")).toHaveLength(0);
    }));

  test("returns a channel oldest first with only messages newer than after", () =>
    Effect.gen(function* () {
      const { reads, localState } = yield* setup(readHandlers);
      yield* reads.setIdentity(ident);
      const refresh = yield* reads.readConversation({
        channelId: deploys,
        after: SlackTs.make("20.000000"),
      });
      expect(tsList(refresh)).toStrictEqual(["30.000000"]);
      expect(refresh.unread).toBe(true);
      expect(refresh.permalink).toBe("https://app.slack.com/client/TTEAM/CDEPLOYS");

      yield* localState.markSeen("CDEPLOYS", SlackTs.make("30.000000"));
      const seen = yield* reads.readConversation({
        channelId: deploys,
        after: SlackTs.make("30.000000"),
      });
      expect(seen.messages).toStrictEqual([]);
      expect(seen.unread).toBe(false);
      expect(seen.seenTs).toBe("30.000000");
    }));

  it.effect.each([
    {
      label: "a one-character inline name without a user id",
      message: { author_name: "Q", bot_id: "BBOT" },
      author: { name: "Q", isBot: true },
    },
    {
      label: "Slackbot with an inline name and no bot id",
      message: { author_name: "Slackbot", user: "USLACKBOT" },
      author: { id: "USLACKBOT", name: "Slackbot", isBot: true },
    },
    {
      label: "an inline name with a malformed user id",
      message: { author_name: "  Guest  ", user: "invalid" },
      author: { name: "Guest", isBot: false },
    },
    {
      label: "a whitespace-only inline name with a user id in the directory",
      message: { author_name: " \t\n", user: "UADA" },
      author: ada,
    },
    {
      label: "a user id missing from the directory",
      message: { user: "UGHOST" },
      author: { id: "UGHOST", name: null, isBot: false },
    },
    {
      label: "a bot id without a user id or inline name",
      message: { bot_id: "BBOT" },
      author: { name: null, isBot: true },
    },
    { label: "no author fields", message: {}, author: null },
    {
      label: "an empty inline name and a malformed user id",
      message: { author_name: "", user: "invalid" },
      author: null,
    },
  ])("returns the author for $label", ({ message, author }) =>
    Effect.gen(function* () {
      const { reads } = yield* setup({
        ...readHandlers,
        slack_get_channel_history: () =>
          Effect.succeed({ messages: [{ ts: "10.000000", ...message }] }),
      });
      const page = yield* reads.readConversation({ channelId: deploys });
      expect(page.messages.map((entry) => entry.author)).toStrictEqual([author]);
    }).pipe(Effect.provide(database)),
  );

  test("reads a thread with the parent's read marker", () =>
    Effect.gen(function* () {
      const { reads, argsOf } = yield* setup({
        ...readHandlers,
        slack_get_channel_info: () =>
          Effect.succeed({
            channel: {
              id: deploys,
              name: "deploys",
              is_private: true,
              topic: { value: "" },
              purpose: { value: "Release coordination" },
            },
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
      yield* reads.setIdentity(ident);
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
      expect(encodeConversation(thread).conversation.topic).toBe("Release coordination");
      expect(thread.messages[0]).toStrictEqual({
        ts: "100.000000",
        author: ada,
        text: "parent",
        replyCount: 2,
        latestReplyTs: "102.000000",
        files: [],
      });
      expect(tsList(thread)).toStrictEqual(["100.000000", "101.000000", "102.000000"]);
      expect(thread.unread).toBe(true);
      expect(thread.slackLastReadTs).toBe("101.000000");
      expect(thread).not.toHaveProperty("nextCursor");
      expect(thread.permalink).toBe(
        "https://app.slack.com/client/TTEAM/CDEPLOYS/thread/CDEPLOYS-100.000000",
      );
      expect(argsOf("slack_get_thread_replies")).toStrictEqual([
        { channel_id: "CDEPLOYS", thread_ts: "100.000000", limit: 50, resolve_names: true },
      ]);
    }));

  test("keeps the parent's marker when a stored thread is read with after", () =>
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
      yield* reads.readConversation({ channelId: deploys, threadTs });

      const refresh = yield* reads.readConversation({
        channelId: deploys,
        threadTs,
        after: SlackTs.make("101.000000"),
      });
      expect(tsList(refresh)).toStrictEqual(["102.000000"]);
      expect(refresh.slackLastReadTs).toBe("101.000000");
      expect(refresh.unread).toBe(true);

      const caughtUp = yield* reads.readConversation({
        channelId: deploys,
        threadTs,
        after: SlackTs.make("102.000000"),
      });
      expect(caughtUp.messages).toStrictEqual([]);
      expect(caughtUp.slackLastReadTs).toBe("101.000000");
      expect(caughtUp.unread).toBe(true);
      expect(argsOf("slack_get_thread_replies")).toHaveLength(1);
    }));
});

describe("SlackReads.searchWithBudget", () => {
  test("keeps the caller's arguments on the group-DM retry and spends a slot per attempt", () =>
    Effect.gen(function* () {
      const { gateway, budget, argsOf } = yield* setup({
        ...directoryHandlers,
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
      expect(yield* failure(budget.acquire)).toMatchObject({ reason: "rate-limited" });
    }));
});
