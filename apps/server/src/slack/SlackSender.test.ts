import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CLIENT_GUARDED_RPC_SCOPES,
  SlackChannelId,
  SlackError,
  type SlackErrorReason,
  SlackTeamId,
  SlackTs,
  SlackUserId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { SlackActivity, type SlackIdentity } from "./SlackActivity.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import * as SlackSender from "./SlackSender.ts";
import { layer as storeLayer, SlackStore, type SlackStoredConversation } from "./SlackStore.ts";
import { SlackWriter } from "./SlackWriter.ts";

const NOW = 1_700_000_100_000;
const ME = SlackUserId.make("U0000000001");
const OTHER = SlackUserId.make("U0000000002");
const TEAM = SlackTeamId.make("T0000000001");
const DM = SlackChannelId.make("D0000000001");
const GROUP = SlackChannelId.make("G0000000001");
const CHANNEL = SlackChannelId.make("C0000000001");
const THREAD = SlackTs.make("1700000000.000100");
const OLDER = "1699999000.000100";
const POSTED = SlackTs.make("1700000200.000200");
const PHOTO = "https://avatars.slack-edge.com/morgan_72.png";
const PERMALINK = "https://example.slack.com/archives/D0000000001/p1700000200000200";
const me: SlackIdentity = { userId: ME, teamId: TEAM };

type Posted = { readonly ts: SlackTs; readonly permalink: string | null };
type Respond = (tool: SlackReadTool, args: unknown) => Effect.Effect<unknown, SlackError>;

const noReadBack: Respond = (tool) => Effect.die(new Error(`Unexpected Slack read: ${tool}`));

function harness(options: {
  readonly outcome: Effect.Effect<Posted, SlackError>;
  readonly identity?: SlackIdentity | undefined;
  readonly respond?: Respond;
}) {
  const writes: Array<readonly [string, unknown]> = [];
  const reads: Array<readonly [SlackReadTool, unknown]> = [];
  const written = (name: string, input: unknown) =>
    Effect.sync(() => writes.push([name, input])).pipe(Effect.andThen(options.outcome));
  const writer = SlackWriter.of({
    postMessage: (input) => written("post", input),
    replyToThread: (input) => written("reply", input),
    draftMessage: () => Effect.die(new Error("Unexpected draft")),
    openDm: () => Effect.die(new Error("Unexpected DM open")),
    findUserByEmail: () => Effect.die(new Error("Unexpected user lookup")),
  });
  const respond = options.respond ?? noReadBack;
  const gateway = SlackGateway.of({
    call: <T extends SlackReadTool>(tool: T, args: SlackToolArgs[T]) =>
      Effect.sync(() => reads.push([tool, args])).pipe(
        Effect.andThen(respond(tool, args)),
        Effect.map((response) => response as SlackToolResponse<T>),
      ),
  });
  const identity = "identity" in options ? options.identity : me;
  const layer = Layer.effect(SlackSender.SlackSender, SlackSender.make).pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SlackWriter, writer),
        Layer.succeed(SlackGateway, gateway),
        Layer.mock(SlackActivity)({ identity: Stream.make(identity) }),
      ),
    ),
    Layer.provide(SqlitePersistence.layerMemory),
  );
  return { writes, reads, layer };
}

const run = <A, E>(
  setup: ReturnType<typeof harness>,
  body: Effect.Effect<A, E, SlackSender.SlackSender | SlackStore | Scope.Scope>,
) => TestClock.setTime(NOW).pipe(Effect.andThen(body), Effect.provide(setup.layer), Effect.scoped);

const seedMe = Effect.gen(function* () {
  const store = yield* SlackStore;
  yield* store.upsertPeople([
    {
      id: ME,
      name: "morgan",
      displayName: "Morgan Vale",
      realName: "Morgan V.",
      avatarUrl: PHOTO,
      isBot: false,
      deleted: false,
      updatedAt: 1,
    },
  ]);
});

const conversation = (id: SlackChannelId): SlackStoredConversation => ({
  id,
  kind: id.startsWith("D") ? "dm" : id.startsWith("G") ? "group-dm" : "channel",
  name: null,
  topic: null,
  teamId: TEAM,
  dmUserId: null,
  lastReadTs: OLDER,
  unreadCount: 2,
  latestTs: OLDER,
  readable: true,
  updatedAt: 1,
});

const topLevel = (channelId: SlackChannelId) =>
  Effect.flatMap(Effect.service(SlackStore), (store) =>
    store.messages({ channelId, threadTs: null, limit: 20 }),
  );

const allEntries = Effect.gen(function* () {
  const store = yield* SlackStore;
  return {
    dms: (yield* store.listEntries("dms")).entries,
    threads: (yield* store.listEntries("threads")).entries,
    channels: (yield* store.listEntries("channels")).entries,
  };
});

const posted = Effect.succeed({ ts: POSTED, permalink: PERMALINK });
const unknownOutcome = Effect.fail(
  new SlackError({ reason: "unavailable", message: "The gateway exited mid-send." }),
);

describe("SlackSender", () => {
  it.effect.each([DM, GROUP])(
    "posts once to %s, stores the message by the connected user, and lists the conversation",
    (channelId) => {
      const setup = harness({ outcome: posted });
      return run(
        setup,
        Effect.gen(function* () {
          const store = yield* SlackStore;
          yield* seedMe;
          yield* store.upsertConversations([conversation(channelId)]);
          const sender = yield* SlackSender.SlackSender;

          const result = yield* sender.send({ channelId, text: "Looks good" });

          expect(result).toEqual({
            message: {
              ts: POSTED,
              author: { id: ME, name: "Morgan Vale", isBot: false, avatarUrl: PHOTO },
              text: "Looks good",
              files: [],
            },
          });
          expect(setup.writes).toEqual([["post", { channelId, text: "Looks good" }]]);
          expect(setup.reads).toEqual([]);
          expect(yield* topLevel(channelId)).toEqual([
            expect.objectContaining({
              channelId,
              ts: POSTED,
              threadTs: null,
              userId: ME,
              authorName: "Morgan Vale",
              text: "Looks good",
              files: [],
              permalink: PERMALINK,
              fetchedAt: NOW,
            }),
          ]);
          expect((yield* store.conversations([channelId])).get(channelId)).toMatchObject({
            latestTs: POSTED,
            lastReadTs: POSTED,
            unreadCount: 0,
          });
          expect(yield* allEntries).toEqual({
            dms: [{ tab: "dms", channelId, threadTs: null, sortTs: POSTED, reason: null }],
            threads: [],
            channels: [],
          });
        }),
      );
    },
  );

  it.effect("moves an existing DM entry to the sent message and keeps its reason", () => {
    const setup = harness({ outcome: posted });
    return run(
      setup,
      Effect.gen(function* () {
        const store = yield* SlackStore;
        yield* store.upsertListEntries([
          { tab: "dms", channelId: DM, threadTs: null, sortTs: OLDER, reason: "dm" },
        ]);
        yield* (yield* SlackSender.SlackSender).send({ channelId: DM, text: "On it" });
        expect((yield* allEntries).dms).toEqual([
          { tab: "dms", channelId: DM, threadTs: null, sortTs: POSTED, reason: "dm" },
        ]);
      }),
    );
  });

  it.effect("keeps a DM's newer list entry and newest message when the sent one is older", () => {
    const newer = "1700000300.000001";
    const setup = harness({ outcome: posted });
    return run(
      setup,
      Effect.gen(function* () {
        const store = yield* SlackStore;
        yield* store.upsertConversations([
          { ...conversation(DM), latestTs: newer, lastReadTs: newer },
        ]);
        yield* store.upsertListEntries([
          { tab: "dms", channelId: DM, threadTs: null, sortTs: newer, reason: "dm" },
        ]);
        yield* (yield* SlackSender.SlackSender).send({ channelId: DM, text: "Late" });
        expect((yield* topLevel(DM)).map(({ ts }) => ts)).toEqual([POSTED]);
        expect((yield* store.conversations([DM])).get(DM)).toMatchObject({
          latestTs: newer,
          lastReadTs: newer,
        });
        expect((yield* allEntries).dms).toEqual([
          { tab: "dms", channelId: DM, threadTs: null, sortTs: newer, reason: "dm" },
        ]);
      }),
    );
  });

  it.effect(
    "posts to a channel without adding it to any list or inventing its conversation",
    () => {
      const setup = harness({ outcome: posted });
      return run(
        setup,
        Effect.gen(function* () {
          const store = yield* SlackStore;
          yield* (yield* SlackSender.SlackSender).send({ channelId: CHANNEL, text: "Shipped" });
          expect((yield* topLevel(CHANNEL)).map(({ ts, text }) => [ts, text])).toEqual([
            [POSTED, "Shipped"],
          ]);
          expect(yield* allEntries).toEqual({ dms: [], threads: [], channels: [] });
          expect((yield* store.conversations([CHANNEL])).size).toBe(0);
        }),
      );
    },
  );

  it.effect("names the author by id alone when the local copy has no profile for them", () => {
    const setup = harness({ outcome: posted });
    return run(
      setup,
      Effect.gen(function* () {
        const { message } = yield* (yield* SlackSender.SlackSender).send({
          channelId: DM,
          text: "Hi",
        });
        expect(message.author).toEqual({ id: ME, name: null, isBot: false });
      }),
    );
  });

  it.effect.each([CHANNEL, DM])(
    "replies in a thread of %s and lists only the thread",
    (channelId) => {
      const setup = harness({ outcome: posted });
      return run(
        setup,
        Effect.gen(function* () {
          const store = yield* SlackStore;
          yield* seedMe;
          yield* store.upsertConversations([conversation(channelId)]);
          const sender = yield* SlackSender.SlackSender;

          const result = yield* sender.send({ channelId, threadTs: THREAD, text: "Agreed" });

          expect(result.message).toEqual({
            ts: POSTED,
            threadTs: THREAD,
            author: { id: ME, name: "Morgan Vale", isBot: false, avatarUrl: PHOTO },
            text: "Agreed",
            files: [],
          });
          expect(setup.writes).toEqual([
            ["reply", { channelId, threadTs: THREAD, text: "Agreed" }],
          ]);
          const thread = yield* store.messages({ channelId, threadTs: THREAD, limit: 20 });
          expect(thread.map(({ ts, threadTs, text }) => [ts, threadTs, text])).toEqual([
            [POSTED, THREAD, "Agreed"],
          ]);
          expect(yield* topLevel(channelId)).toEqual([]);
          expect((yield* store.conversations([channelId])).get(channelId)).toMatchObject({
            latestTs: OLDER,
            lastReadTs: OLDER,
            unreadCount: 2,
          });
          expect(yield* allEntries).toEqual({
            dms: [],
            threads: [
              { tab: "threads", channelId, threadTs: THREAD, sortTs: POSTED, reason: null },
            ],
            channels: [],
          });
        }),
      );
    },
  );

  it.effect(
    "treats an unknown outcome as sent when the newest history holds the user's message",
    () => {
      const found = SlackTs.make("1700000101.000003");
      const setup = harness({
        outcome: unknownOutcome,
        respond: () =>
          Effect.succeed({
            messages: [
              { ts: "1700000101.000004", user: OTHER, text: "Looks good" },
              { ts: "1700000101.000002", user: ME, text: "Something else" },
              { ts: found, user: ME, text: "  Looks good\n" },
            ],
          }),
      });
      return run(
        setup,
        Effect.gen(function* () {
          yield* seedMe;
          const result = yield* (yield* SlackSender.SlackSender).send({
            channelId: DM,
            text: "Looks good",
          });
          expect(result.message).toMatchObject({ ts: found, text: "Looks good" });
          expect(setup.writes).toHaveLength(1);
          expect(setup.reads).toEqual([
            [
              "slack_get_channel_history",
              { channel_id: DM, oldest: "1700000095.000000", limit: 10 },
            ],
          ]);
          expect((yield* topLevel(DM)).map(({ ts, userId }) => [ts, userId])).toEqual([
            [found, ME],
          ]);
          expect((yield* allEntries).dms).toEqual([
            { tab: "dms", channelId: DM, threadTs: null, sortTs: found, reason: null },
          ]);
        }),
      );
    },
  );

  it.effect("finds a sent message that Slack returns escaped and with its URL wrapped", () => {
    const found = SlackTs.make("1700000101.000006");
    const setup = harness({
      outcome: unknownOutcome,
      respond: () =>
        Effect.succeed({
          messages: [
            { ts: "1700000101.000007", user: ME, text: "Docs &amp; notes" },
            {
              ts: found,
              user: ME,
              text: "Docs &amp; notes &lt;draft&gt; at <https://example.com/a?b=1&amp;c=2|example.com/a> cc <@U0000000002>",
            },
          ],
        }),
    });
    return run(
      setup,
      Effect.gen(function* () {
        const result = yield* (yield* SlackSender.SlackSender).send({
          channelId: DM,
          text: "Docs & notes <draft> at https://example.com/a?b=1&c=2 cc <@U0000000002>",
        });
        expect(result.message.ts).toBe(found);
      }),
    );
  });

  it.effect("does not match a different message that only shares an escaped prefix", () => {
    const setup = harness({
      outcome: unknownOutcome,
      respond: () =>
        Effect.succeed({
          messages: [
            {
              ts: "1700000101.000001",
              user: ME,
              text: "Docs &amp; notes at <https://example.com/b>",
            },
            { ts: "1700000101.000002", user: ME, text: "Docs &amp; notes at <@U0000000002>" },
          ],
        }),
    });
    return run(
      setup,
      Effect.gen(function* () {
        const error = yield* (yield* SlackSender.SlackSender)
          .send({ channelId: DM, text: "Docs & notes at https://example.com/a" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("SlackSendUnconfirmed");
        expect(yield* topLevel(DM)).toEqual([]);
      }),
    );
  });

  it.effect("keeps a legacy private channel out of dms and lists a group DM there", () => {
    const setup = harness({ outcome: posted });
    return run(
      setup,
      Effect.gen(function* () {
        const store = yield* SlackStore;
        yield* store.upsertConversations([
          { ...conversation(GROUP), kind: "private-channel" },
          { ...conversation(DM), id: SlackChannelId.make("G0000000002"), kind: "group-dm" },
        ]);
        const sender = yield* SlackSender.SlackSender;
        yield* sender.send({ channelId: GROUP, text: "Private" });
        expect(yield* allEntries).toEqual({ dms: [], threads: [], channels: [] });
        yield* sender.send({ channelId: SlackChannelId.make("G0000000002"), text: "Group" });
        expect((yield* allEntries).dms.map(({ channelId }) => channelId)).toEqual(["G0000000002"]);
      }),
    );
  });

  it.effect("reads the thread back, not the channel, and skips the thread's parent", () => {
    const found = SlackTs.make("1700000101.000005");
    const setup = harness({
      outcome: unknownOutcome,
      respond: () =>
        Effect.succeed({
          messages: [
            { ts: THREAD, user: ME, text: "+1" },
            { ts: found, user: ME, text: "+1" },
          ],
        }),
    });
    return run(
      setup,
      Effect.gen(function* () {
        const result = yield* (yield* SlackSender.SlackSender).send({
          channelId: CHANNEL,
          threadTs: THREAD,
          text: "+1",
        });
        expect(result.message).toMatchObject({ ts: found, threadTs: THREAD });
        expect(setup.reads).toEqual([
          [
            "slack_get_thread_replies",
            { channel_id: CHANNEL, thread_ts: THREAD, oldest: "1700000095.000000", limit: 10 },
          ],
        ]);
        expect((yield* allEntries).threads).toEqual([
          { tab: "threads", channelId: CHANNEL, threadTs: THREAD, sortTs: found, reason: null },
        ]);
      }),
    );
  });

  it.effect.each([
    {
      name: "no message from the user has the same text",
      identity: me,
      respond: (() =>
        Effect.succeed({
          messages: [
            { ts: "1700000101.000001", user: OTHER, text: "Looks good" },
            { ts: "1700000101.000002", user: ME, text: "Looks good!" },
          ],
        })) satisfies Respond,
      reads: 1,
    },
    {
      name: "the only matching message was posted before the send began",
      identity: me,
      respond: (() =>
        Effect.succeed({
          messages: [{ ts: "1700000070.000001", user: ME, text: "Looks good" }],
        })) satisfies Respond,
      reads: 1,
    },
    {
      name: "the read-back itself fails",
      identity: me,
      respond: (() =>
        Effect.fail(
          new SlackError({ reason: "rate-limited", message: "Slow down" }),
        )) satisfies Respond,
      reads: 1,
    },
    {
      name: "no Slack user is connected to match against",
      identity: undefined,
      respond: noReadBack,
      reads: 0,
    },
  ])("fails unconfirmed and stores nothing when $name", ({ identity, respond, reads }) => {
    const setup = harness({ outcome: unknownOutcome, identity, respond });
    return run(
      setup,
      Effect.gen(function* () {
        const error = yield* (yield* SlackSender.SlackSender)
          .send({ channelId: DM, text: "Looks good" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("SlackSendUnconfirmed");
        expect(setup.writes).toHaveLength(1);
        expect(setup.reads).toHaveLength(reads);
        expect(yield* topLevel(DM)).toEqual([]);
        expect(yield* allEntries).toEqual({ dms: [], threads: [], channels: [] });
      }),
    );
  });

  it.effect.each([
    "failed",
    "not-found",
    "rate-limited",
    "unauthenticated",
    "missing-scope",
    "missing-tool",
  ] satisfies ReadonlyArray<SlackErrorReason>)(
    "returns a %s error unchanged, stores nothing and does not retry",
    (reason) => {
      const failure = new SlackError({ reason, message: `Slack said ${reason}` });
      const setup = harness({ outcome: Effect.fail(failure) });
      return run(
        setup,
        Effect.gen(function* () {
          const sender = yield* SlackSender.SlackSender;
          const posting = yield* sender.send({ channelId: DM, text: "Hi" }).pipe(Effect.flip);
          const replying = yield* sender
            .send({ channelId: DM, threadTs: THREAD, text: "Hi" })
            .pipe(Effect.flip);
          expect(posting).toBe(failure);
          expect(replying).toBe(failure);
          expect(setup.writes.map(([name]) => name)).toEqual(["post", "reply"]);
          expect(setup.reads).toEqual([]);
          expect(yield* topLevel(DM)).toEqual([]);
          expect(yield* allEntries).toEqual({ dms: [], threads: [], channels: [] });
        }),
      );
    },
  );

  it.effect("refuses slack.sendMessage to a read-only client before anything is posted", () => {
    const setup = harness({ outcome: posted });
    return run(
      setup,
      Effect.gen(function* () {
        expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.slackSendMessage]).toBe(
          AuthOrchestrationOperateScope,
        );
        const sender = yield* SlackSender.SlackSender;
        const tested = [WS_METHODS.slackSendMessage] as const;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              (typeof tested)[number]
            > => !(tested as ReadonlyArray<string>).includes(tag),
          ),
        );
        const handler = group.toLayerHandler(WS_METHODS.slackSendMessage, (input) =>
          sender.send(input),
        );
        const input = { channelId: DM, text: "Hi" };

        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        );
        expect(yield* reader[WS_METHODS.slackSendMessage](input).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationOperateScope,
        });
        expect(setup.writes).toEqual([]);
        expect(yield* topLevel(DM)).toEqual([]);

        const operator = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
            ),
          ),
        );
        expect((yield* operator[WS_METHODS.slackSendMessage](input)).message.ts).toBe(POSTED);
        expect(setup.writes).toEqual([["post", input]]);
      }),
    );
  });
});
