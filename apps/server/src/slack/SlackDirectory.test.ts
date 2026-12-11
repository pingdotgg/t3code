import { describe, expect, it } from "@effect/vitest";
import { SlackChannelId, SlackError, SlackUserId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import { rowFromHistoryMessage, rowFromSearchMessage } from "./slackRows.ts";
import {
  layer as storeLayer,
  SlackStore,
  type SlackStoredConversation,
  type SlackStoredPerson,
  type SlackStoreError,
} from "./SlackStore.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

const database = storeLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

type Body<A = void> = () => Effect.Effect<
  A,
  SlackError | SlackStoreError,
  SlackStore | Scope.Scope
>;
const test = (name: string, body: Body) =>
  it.effect(name, () => body().pipe(Effect.provide(database)));
const testEach = <const Case>(cases: ReadonlyArray<Case>) => {
  const each = it.effect.each(cases);
  return (name: string, body: (input: Case) => ReturnType<Body>) =>
    each(name, (input) => body(input).pipe(Effect.provide(database)));
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Builds the directory on the real in-memory store. The directory is seeded as freshly loaded so
 * its background loader makes no gateway call, unless a test passes another `loadedAt`.
 */
function makeEnv(handlers: Handlers, options: { loadedAt?: number | null } = {}) {
  return Effect.gen(function* () {
    const real = yield* SlackStore;
    const calls: string[] = [];
    const loaded = yield* Deferred.make<void>();
    const peopleReads = { count: 0 };
    const store = SlackStore.of({
      ...real,
      people: (ids) => {
        peopleReads.count++;
        return real.people(ids);
      },
      setDirectoryLoadedAt: (at) =>
        real.setDirectoryLoadedAt(at).pipe(Effect.tap(() => Deferred.succeed(loaded, undefined))),
    });
    if (options.loadedAt !== null) {
      yield* real.setDirectoryLoadedAt(options.loadedAt ?? (yield* Clock.currentTimeMillis));
    }
    const directory = yield* SlackDirectory.make.pipe(
      Effect.provideService(SlackGateway, {
        call: (tool, args) => {
          calls.push(tool);
          const handler = handlers[tool];
          return handler === undefined
            ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
            : handler(args);
        },
      }),
      Effect.provideService(SlackStore, store),
    );
    return { directory, store: real, calls, loaded, peopleReads };
  });
}

const makeDirectory = (handlers: Handlers) =>
  makeEnv(handlers).pipe(Effect.map(({ directory }) => directory));

// Lets work the directory forked in the background finish before the next assertion.
const settle = TestClock.adjust("0 millis");

const ada = SlackUserId.make("UADA");
const channelId = SlackChannelId.make("CDEPLOYS");
const groupId = SlackChannelId.make("GGROUP");
const dmId = SlackChannelId.make("DADA");

const storedPerson = (
  id: string,
  overrides: Partial<SlackStoredPerson> = {},
): SlackStoredPerson => ({
  id,
  name: id,
  displayName: null,
  realName: null,
  avatarUrl: null,
  isBot: false,
  deleted: false,
  updatedAt: 0,
  ...overrides,
});

const storedConversation = (
  overrides: Partial<SlackStoredConversation> = {},
): SlackStoredConversation => ({
  id: channelId,
  kind: "channel",
  name: "deploys",
  topic: null,
  teamId: null,
  dmUserId: null,
  lastReadTs: null,
  unreadCount: null,
  latestTs: null,
  readable: true,
  updatedAt: 0,
  ...overrides,
});

const channelInfo = (name: string, extra: Record<string, unknown> = {}) => ({
  channel: { id: channelId, name, ...extra },
});

describe("SlackDirectory directory load", () => {
  test("pages through slack_get_users and stores each person with their 72px photo", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const requests: unknown[] = [];
      const pages = [
        {
          members: [
            {
              id: "UADA",
              name: "ada",
              real_name: "Ada Park",
              profile: {
                display_name: "Ada",
                image_72: "https://avatars.example/ada-72",
                image_192: "https://avatars.example/ada-192",
              },
            },
            {
              id: "UBEN",
              name: "ben",
              real_name: "Ben Lee",
              profile: { display_name: "", image_192: "https://avatars.example/ben-192" },
            },
          ],
          response_metadata: { next_cursor: "page-2" },
        },
        {
          members: [
            { id: "UCAL", name: "cal", profile: { display_name: "  ", image_72: "" } },
            { id: "UDEL", name: "del", deleted: true },
            { id: "UBOT", name: "robot", is_bot: true },
            { id: "USLACKBOT", name: "slackbot" },
            { id: "not-a-user-id", name: "junk" },
          ],
          response_metadata: { next_cursor: "page-3" },
        },
        { members: [{ id: "UEVE", name: "eve" }], response_metadata: { next_cursor: "" } },
      ];
      const { store, loaded } = yield* makeEnv(
        {
          slack_get_users: (args) =>
            Effect.sync(() => {
              requests.push(args);
              return pages[requests.length - 1] ?? { members: [] };
            }),
        },
        { loadedAt: null },
      );
      yield* Deferred.await(loaded);

      expect(requests).toStrictEqual([
        { limit: 200 },
        { limit: 200, cursor: "page-2" },
        { limit: 200, cursor: "page-3" },
      ]);
      const stored = yield* store.people([
        "UADA",
        "UBEN",
        "UCAL",
        "UDEL",
        "UBOT",
        "USLACKBOT",
        "UEVE",
        "not-a-user-id",
      ]);
      expect([...stored.keys()].toSorted()).toStrictEqual(
        ["UADA", "UBEN", "UBOT", "UCAL", "UDEL", "UEVE", "USLACKBOT"].toSorted(),
      );
      expect(stored.get("UADA")).toStrictEqual({
        id: "UADA",
        name: "Ada",
        displayName: "Ada",
        realName: "Ada Park",
        avatarUrl: "https://avatars.example/ada-72",
        isBot: false,
        deleted: false,
        updatedAt: 1_000_000,
      });
      expect(stored.get("UBEN")).toMatchObject({ name: "Ben Lee", avatarUrl: null });
      expect(stored.get("UCAL")).toMatchObject({ name: "cal", avatarUrl: null });
      expect(stored.get("UDEL")?.deleted).toBe(true);
      expect(stored.get("UBOT")?.isBot).toBe(true);
      expect(stored.get("USLACKBOT")?.isBot).toBe(true);
      expect(yield* store.directoryLoadedAt).toStrictEqual(Option.some(1_000_000));
    }));

  testEach([
    { label: "has never loaded", loadedAt: null, age: 0, loads: true },
    { label: "was loaded exactly 24 hours ago", loadedAt: 0, age: DAY_MS, loads: false },
    { label: "was loaded 24 hours and 1 ms ago", loadedAt: 0, age: DAY_MS + 1, loads: true },
  ])("the directory $label: loads=$loads", ({ loadedAt, age, loads }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(age);
      let requests = 0;
      const { store, loaded } = yield* makeEnv(
        {
          slack_get_users: () =>
            Effect.sync(() => {
              requests++;
              return { members: [] };
            }),
        },
        { loadedAt },
      );
      if (loads) {
        yield* Deferred.await(loaded);
        expect(requests).toBe(1);
        expect(yield* store.directoryLoadedAt).toStrictEqual(Option.some(age));
      } else {
        yield* settle;
        expect(requests).toBe(0);
        expect(yield* store.directoryLoadedAt).toStrictEqual(Option.some(0));
      }
    }),
  );

  test("stops after 50 pages when the cursor never ends", () =>
    Effect.gen(function* () {
      let requests = 0;
      const { loaded } = yield* makeEnv(
        {
          slack_get_users: () =>
            Effect.sync(() => ({
              members: [],
              response_metadata: { next_cursor: `cursor-${++requests}` },
            })),
        },
        { loadedAt: null },
      );
      yield* Deferred.await(loaded);
      expect(requests).toBe(50);
    }));

  test("fails on a repeated cursor instead of looping, and does not mark the directory loaded", () =>
    Effect.gen(function* () {
      let requests = 0;
      const { store } = yield* makeEnv(
        {
          slack_get_users: () =>
            Effect.sync(() => {
              requests++;
              return { members: [], response_metadata: { next_cursor: "same" } };
            }),
        },
        { loadedAt: null },
      );
      yield* settle;
      expect(requests).toBe(2);
      expect(yield* store.directoryLoadedAt).toStrictEqual(Option.none());
    }));

  testEach(["unauthenticated", "missing-tool", "unavailable"] as const)(
    "keeps serving stored people while Slack is unreachable (%s) and retries in five minutes",
    (reason) =>
      Effect.gen(function* () {
        let requests = 0;
        const { directory, store, loaded, calls } = yield* makeEnv(
          {
            slack_get_users: () =>
              Effect.suspend(() =>
                ++requests === 1
                  ? Effect.fail(new SlackError({ reason, message: "Not connected" }))
                  : Effect.succeed({ members: [{ id: "UBEN", name: "ben" }] }),
              ),
          },
          { loadedAt: null },
        );
        yield* store.upsertPeople([storedPerson("UADA", { name: "Ada" })]);
        yield* settle;

        expect(requests).toBe(1);
        expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
        expect(calls).toStrictEqual(["slack_get_users"]);
        expect(yield* store.directoryLoadedAt).toStrictEqual(Option.none());

        yield* TestClock.adjust("299999 millis");
        expect(requests).toBe(1);
        yield* TestClock.adjust("1 millis");
        expect(requests).toBe(2);
        yield* Deferred.await(loaded);
        expect(yield* store.directoryLoadedAt).toStrictEqual(Option.some(300_000));
        expect((yield* store.people(["UBEN"])).has("UBEN")).toBe(true);
      }),
  );

  test("keeps the people of pages that loaded before a later page failed", () =>
    Effect.gen(function* () {
      const { store } = yield* makeEnv(
        {
          slack_get_users: (args) =>
            args.cursor === undefined
              ? Effect.succeed({
                  members: [{ id: "UADA", name: "ada" }],
                  response_metadata: { next_cursor: "page-2" },
                })
              : Effect.fail(new SlackError({ reason: "unauthenticated", message: "Signed out" })),
        },
        { loadedAt: null },
      );
      yield* settle;
      expect((yield* store.people(["UADA"])).has("UADA")).toBe(true);
      expect(yield* store.directoryLoadedAt).toStrictEqual(Option.none());
    }));
});

describe("SlackDirectory.person", () => {
  test("answers a stored person with their photo and no gateway call", () =>
    Effect.gen(function* () {
      const { directory, store, calls } = yield* makeEnv({});
      yield* store.upsertPeople([
        storedPerson("UADA", { name: "Ada", avatarUrl: "https://avatars.example/ada-72" }),
        storedPerson("UBEN", { name: "Ben" }),
      ]);
      expect(yield* directory.person(ada)).toStrictEqual({
        id: ada,
        name: "Ada",
        isBot: false,
        avatarUrl: "https://avatars.example/ada-72",
      });
      expect(yield* directory.person(SlackUserId.make("UBEN"))).toStrictEqual({
        id: "UBEN",
        name: "Ben",
        isBot: false,
      });
      expect(calls).toStrictEqual([]);
    }));

  test("marks Slackbot as a bot even when its stored row does not", () =>
    Effect.gen(function* () {
      const { directory, store } = yield* makeEnv({});
      yield* store.upsertPeople([storedPerson("USLACKBOT", { name: "Slackbot", isBot: false })]);
      expect((yield* directory.person(SlackUserId.make("USLACKBOT"))).isBot).toBe(true);
    }));

  test("stores a looked-up profile so the next read makes no gateway call", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const { directory, store } = yield* makeEnv({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => {
            requests.push(user_id);
            return { profile: { display_name: "Ada", real_name: "Ada Park" } };
          }),
      });
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: "Ada", isBot: false });
      expect(requests).toStrictEqual(["UADA"]);
      expect((yield* store.people(["UADA"])).get("UADA")).toMatchObject({
        name: "Ada",
        displayName: "Ada",
        realName: "Ada Park",
        avatarUrl: null,
        isBot: false,
      });
    }));

  test("shares a pending request for the same id and separates different ids", () =>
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
    }));

  test("does not keep a profile lookup that failed with a transient error", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { directory, store } = yield* makeEnv({
        slack_get_user_profile: () =>
          Effect.suspend(() =>
            ++calls === 1
              ? Effect.fail(new SlackError({ reason: "unavailable", message: "Timed out" }))
              : Effect.succeed({ profile: { real_name: "Ada Park" } }),
          ),
      });
      expect(yield* directory.person(ada)).toStrictEqual({ id: ada, name: null, isBot: false });
      expect((yield* store.people(["UADA"])).size).toBe(0);
      expect(yield* directory.person(ada)).toStrictEqual({
        id: ada,
        name: "Ada Park",
        isBot: false,
      });
      expect(calls).toBe(2);
    }));

  testEach(["not-found", "missing-scope"] as const)(
    "remembers a profile Slack refused with %s for five minutes and retries at the boundary",
    (reason) =>
      Effect.gen(function* () {
        let calls = 0;
        const { directory, store } = yield* makeEnv({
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
        expect((yield* store.people(["UADA"])).size).toBe(0);
        yield* TestClock.adjust("1 millis");
        expect(yield* directory.person(ada)).toStrictEqual({
          id: ada,
          name: "Ada Park",
          isBot: false,
        });
        expect(calls).toBe(2);
      }),
  );

  testEach([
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
      const { directory, calls } = yield* makeEnv({
        slack_get_user_profile: () => Effect.succeed(response),
      });
      const userId = SlackUserId.make(id);
      expect(yield* directory.person(userId)).toStrictEqual({ id, name, isBot });
      expect(yield* directory.person(userId)).toStrictEqual({ id, name, isBot });
      expect(calls).toStrictEqual(["slack_get_user_profile"]);
    }),
  );
});

describe("SlackDirectory.conversation", () => {
  test("answers a stored conversation with no gateway call", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100_000);
      const { directory, store, calls } = yield* makeEnv({});
      yield* store.upsertConversations([
        storedConversation({
          topic: "Release train",
          lastReadTs: "9.000000",
          latestTs: "10.000001",
          unreadCount: 3,
          updatedAt: 100_000,
        }),
      ]);
      expect(yield* directory.conversation(channelId)).toStrictEqual({
        summary: { id: channelId, kind: "channel", name: "deploys" },
        topic: "Release train",
        slackLastReadTs: "9.000000",
        latestTs: "10.000001",
        unreadCountDisplay: 3,
        readable: true,
        degraded: false,
      });
      yield* settle;
      expect(calls).toStrictEqual([]);
    }));

  test("names a stored DM after the other person's stored name, else the stored name", () =>
    Effect.gen(function* () {
      const { directory, store, calls } = yield* makeEnv({});
      yield* store.upsertConversations([
        storedConversation({
          id: dmId,
          kind: "dm",
          name: "Ada Old",
          dmUserId: "UADA",
          updatedAt: 0,
        }),
      ]);
      expect((yield* directory.conversation(dmId)).summary.name).toBe("Ada Old");
      yield* store.upsertPeople([storedPerson("UADA", { name: "Ada Park" })]);
      expect((yield* directory.conversation(dmId)).summary.name).toBe("Ada Park");
      expect(calls.filter((call) => call === "slack_get_user_profile")).toStrictEqual([]);
    }));

  test("fetches a missing conversation once, stores it, and answers the next read locally", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(500_000);
      const { directory, store, calls } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.succeed(
            channelInfo("deploys", {
              topic: { value: "Release train" },
              last_read: "9.000000",
              latest: { ts: "10.000001" },
              unread_count_display: 4,
            }),
          ),
      });
      const first = yield* directory.conversation(channelId);
      const second = yield* directory.conversation(channelId);
      expect(second).toStrictEqual(first);
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
      expect((yield* store.conversations([channelId])).get(channelId)).toStrictEqual({
        id: channelId,
        kind: "channel",
        name: "deploys",
        topic: "Release train",
        teamId: null,
        dmUserId: null,
        lastReadTs: "9.000000",
        unreadCount: 4,
        latestTs: "10.000001",
        readable: true,
        updatedAt: 500_000,
      });
    }));

  testEach([
    { ageMs: 60_000, refreshes: false },
    { ageMs: 60_001, refreshes: true },
  ])("a stored conversation $ageMs ms old refreshes=$refreshes", ({ ageMs, refreshes }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { directory, store, calls } = yield* makeEnv({
        slack_get_channel_info: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(channelInfo("deploys-new", { unread_count_display: 9 })),
          ),
      });
      yield* store.upsertConversations([
        storedConversation({ name: "deploys-old", unreadCount: 1, updatedAt: 1_000_000 - ageMs }),
      ]);

      const info = yield* directory.conversation(channelId);
      expect(info.summary.name).toBe("deploys-old");
      expect(info.unreadCountDisplay).toBe(1);
      if (!refreshes) {
        yield* settle;
        expect(calls).toStrictEqual([]);
        return;
      }
      yield* Deferred.await(started);
      yield* Deferred.succeed(release, undefined);
      yield* settle;
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
      expect((yield* store.conversations([channelId])).get(channelId)).toMatchObject({
        name: "deploys-new",
        unreadCount: 9,
        updatedAt: 1_000_000,
      });
      expect((yield* directory.conversation(channelId)).summary.name).toBe("deploys-new");
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
    }),
  );

  test("shares one background refresh between concurrent reads of a stale conversation", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { directory, store, calls } = yield* makeEnv({
        slack_get_channel_info: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(channelInfo("deploys")),
          ),
      });
      yield* store.upsertConversations([storedConversation({ updatedAt: 0 })]);
      yield* Effect.all([directory.conversation(channelId), directory.conversation(channelId)], {
        concurrency: "unbounded",
      });
      yield* Deferred.await(started);
      yield* directory.conversation(channelId);
      yield* Deferred.succeed(release, undefined);
      yield* settle;
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
    }));

  test("serves the stored conversation and keeps it when the background refresh fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { directory, store, calls } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.fail(new SlackError({ reason: "unavailable", message: "Offline" })),
      });
      yield* store.upsertConversations([storedConversation({ name: "kept", updatedAt: 5 })]);
      expect((yield* directory.conversation(channelId)).summary.name).toBe("kept");
      yield* settle;
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
      expect((yield* store.conversations([channelId])).get(channelId)).toMatchObject({
        name: "kept",
        updatedAt: 5,
      });
    }));

  test("keeps a stored row's team through a refresh", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { directory, store } = yield* makeEnv({
        slack_get_channel_info: () => Effect.succeed(channelInfo("renamed")),
      });
      yield* store.upsertConversations([storedConversation({ teamId: "T1", updatedAt: 0 })]);
      yield* directory.conversation(channelId);
      yield* settle;
      expect((yield* store.conversations([channelId])).get(channelId)).toMatchObject({
        name: "renamed",
        teamId: "T1",
      });
    }));

  test("marks a stored conversation unreadable when the refresh finds it gone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { directory, store } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.fail(new SlackError({ reason: "not-found", message: "channel_not_found" })),
      });
      yield* store.upsertConversations([storedConversation({ updatedAt: 0 })]);
      expect((yield* directory.conversation(channelId)).readable).toBe(true);
      yield* settle;
      expect((yield* store.conversations([channelId])).get(channelId)?.readable).toBe(false);
      expect((yield* directory.conversation(channelId)).readable).toBe(false);
    }));

  test("holds a stored conversation steady for 60 seconds after Slack refuses its refresh", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { directory, store, calls } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.fail(new SlackError({ reason: "missing-scope", message: "missing_scope" })),
      });
      yield* store.upsertConversations([storedConversation({ name: "kept", updatedAt: 0 })]);
      const info = yield* directory.conversation(channelId);
      expect(info).toMatchObject({ summary: { name: "kept" }, degraded: false });
      yield* settle;
      yield* directory.conversation(channelId);
      yield* TestClock.adjust("59999 millis");
      yield* directory.conversation(channelId);
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
      yield* TestClock.adjust("1 millis");
      yield* directory.conversation(channelId);
      yield* settle;
      expect(calls).toStrictEqual(["slack_get_channel_info", "slack_get_channel_info"]);
    }));

  testEach([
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
        slack_get_channel_info: () => Effect.succeed(channelInfo("deploys", fields)),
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

  test("keeps cached channel topics off Activity row summaries", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () =>
          Effect.succeed(channelInfo("deploys", { topic: { value: "Release train" } })),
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
    }));

  test("degrades missing_scope group DMs without storing them, and builds rows without a count", () =>
    Effect.gen(function* () {
      const { directory, store, calls } = yield* makeEnv({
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
      expect((yield* store.conversations([groupId])).size).toBe(0);
      expect(yield* directory.conversation(groupId)).toStrictEqual(info);
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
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
    }));

  test("stores and builds unreadable search and history rows after channel_not_found", () =>
    Effect.gen(function* () {
      const { directory, store, calls } = yield* makeEnv({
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
      expect((yield* store.conversations([dmId])).get(dmId)?.readable).toBe(false);
      yield* directory.conversation(dmId);
      expect(calls).toStrictEqual(["slack_get_channel_info"]);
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
    }));

  test("propagates another Slack error without keeping it and allows the next request to recover", () =>
    Effect.gen(function* () {
      const rateLimited = new SlackError({
        reason: "rate-limited",
        message: "Slow down",
        retryAfterSeconds: 12,
      });
      let calls = 0;
      const { directory, store } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.suspend(() =>
            ++calls === 1 ? Effect.fail(rateLimited) : Effect.succeed(channelInfo("deploys")),
          ),
      });
      expect(yield* Effect.flip(directory.conversation(channelId)).pipe(Effect.orDie)).toBe(
        rateLimited,
      );
      expect((yield* store.conversations([channelId])).size).toBe(0);
      expect((yield* directory.conversation(channelId)).summary.name).toBe("deploys");
    }));

  test("resolves the other person's name for an IM instead of using the channel name", () =>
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
      expect(info.summary).toStrictEqual({ id: dmId, kind: "dm", name: "Ada Park" });
    }));

  test("names an IM again on the refresh after its profile lookup failed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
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
      yield* TestClock.adjust("60001 millis");
      yield* directory.conversation(dmId);
      yield* settle;
      expect(profiles).toBe(2);
      expect((yield* directory.conversation(dmId)).summary.name).toBe("Ada Park");
    }));

  testEach([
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

  test("uses the prefix and omits absent channel metadata", () =>
    Effect.gen(function* () {
      const directory = yield* makeDirectory({
        slack_get_channel_info: () => Effect.succeed({}),
      });
      expect(yield* directory.conversation(groupId)).toStrictEqual({
        summary: { id: groupId, kind: "group-dm", name: null },
        slackLastReadTs: undefined,
        latestTs: undefined,
        unreadCountDisplay: undefined,
        readable: true,
        degraded: false,
      });
    }));

  test("ignores malformed optional markers and an IM's malformed user id", () =>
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
    }));

  test("marks only the named stored conversation stale, even when repeated", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const requests: string[] = [];
      const { directory, store } = yield* makeEnv({
        slack_get_channel_info: ({ channel_id }) =>
          Effect.sync(() => {
            requests.push(channel_id);
            return { channel: { id: channel_id, name: `fresh-${requests.length}` } };
          }),
      });
      yield* store.upsertConversations([
        storedConversation({ updatedAt: 1_000_000 }),
        storedConversation({ id: groupId, kind: "group-dm", name: "g", updatedAt: 1_000_000 }),
      ]);
      yield* directory.invalidateConversation(channelId);
      yield* directory.invalidateConversation(channelId);
      const rows = yield* store.conversations([channelId, groupId]);
      expect(rows.get(channelId)?.updatedAt).toBe(0);
      expect(rows.get(groupId)?.updatedAt).toBe(1_000_000);

      expect((yield* directory.conversation(channelId)).summary.name).toBe("deploys");
      yield* settle;
      expect(requests).toStrictEqual(["CDEPLOYS"]);
      expect((yield* directory.conversation(channelId)).summary.name).toBe("fresh-1");
      expect((yield* directory.conversation(groupId)).summary.name).toBe("g");
      expect(requests).toStrictEqual(["CDEPLOYS"]);
    }));

  test("invalidating a conversation that is not stored stores nothing", () =>
    Effect.gen(function* () {
      const { directory, store, calls } = yield* makeEnv({});
      yield* directory.invalidateConversation(channelId);
      expect((yield* store.conversations([channelId])).size).toBe(0);
      expect(calls).toStrictEqual([]);
    }));

  test("keeps a newer conversation when an invalidated lookup finishes late", () =>
    Effect.gen(function* () {
      const releaseFirst = yield* Deferred.make<void>();
      const firstStarted = yield* Deferred.make<void>();
      let calls = 0;
      const { directory, store } = yield* makeEnv({
        slack_get_channel_info: () =>
          Effect.suspend(() => {
            calls++;
            if (calls === 1) {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
                Effect.as(
                  channelInfo("old", { last_read: "1.000000", topic: { value: "Old topic" } }),
                ),
              );
            }
            return Effect.succeed(
              channelInfo("new", { last_read: "2.000000", topic: { value: "New topic" } }),
            );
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
      expect((yield* store.conversations([channelId])).get(channelId)?.name).toBe("new");
      expect(calls).toBe(2);
    }));
});

describe("SlackDirectory.mentionNames", () => {
  test("looks up at most eight distinct mentions, in order, and leaves the rest unnamed", () =>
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
    }));

  test("reads stored people in one batch and asks the gateway only about the ones it lacks", () =>
    Effect.gen(function* () {
      const profiles: string[] = [];
      const { directory, store, peopleReads } = yield* makeEnv({
        slack_get_user_profile: ({ user_id }) =>
          Effect.sync(() => {
            profiles.push(user_id);
            return { profile: { display_name: "Zed" } };
          }),
      });
      yield* store.upsertPeople([
        storedPerson("UONE", { name: "One" }),
        storedPerson("UTWO", { name: "Two" }),
        storedPerson("UNONAME", { name: null }),
      ]);
      const before = peopleReads.count;
      const names = yield* SlackDirectory.mentionNames(
        directory,
        "<@UONE> <@UTWO> <@UNONAME> <@UMISSING> <@ULABELLED|Labelled> <@UONE>",
      );
      expect(peopleReads.count - before).toBe(1);
      expect(profiles).toStrictEqual(["UMISSING"]);
      expect(names).toStrictEqual(
        new Map([
          ["UONE", "One"],
          ["UTWO", "Two"],
          ["UMISSING", "Zed"],
        ]),
      );
    }));
});
