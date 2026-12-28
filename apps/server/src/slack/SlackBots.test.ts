import { assert, it } from "@effect/vitest";
import { BOT_T3_CHANNEL, type Bot, BotError, type BotAsker } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotChannel from "../bots/BotChannel.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { SlackMessageEvent } from "../routineTriggers/eventMatch.ts";
import * as RoutineOutputs from "../routineTriggers/RoutineOutputs.ts";
import { SlackApi, type SlackEnvelope, type SlackMessage } from "./SlackApi.ts";
import * as SlackBots from "./SlackBots.ts";
import { SlackInbox, type SlackReceiver } from "./SlackInbox.ts";

const bot = (fields: Partial<Bot> = {}) =>
  ({
    id: "bot-1",
    name: "Helper",
    kind: "team",
    enabled: true,
    wake: { mentions: true, directMessages: true, routines: true },
    ...fields,
  }) as Bot;

const people: Record<string, { email?: string; displayName: string }> = {
  UADA: { email: "ada@acme.com", displayName: "Ada" },
  UBOB: { email: "bob@acme.com", displayName: "Bob" },
  UNOMAIL: { displayName: "Guest" },
};

const harness = Effect.sync(() => {
  const posts: Array<SlackMessage> = [];
  const ephemeral: Array<{ user: string; text: string }> = [];
  const listeners = new Map<string, (envelope: SlackEnvelope) => Effect.Effect<void>>();
  const wakes: Array<{ conversationKey: string; asker: BotAsker; text: string; wakeId?: string }> =
    [];
  const answers: Array<{ requestId: string; asker: BotAsker; decision: string }> = [];
  const routed: Array<SlackMessageEvent> = [];
  const secretFiles = new Map<string, Uint8Array>();
  const revoked: Array<string> = [];
  const trusphere = {
    enabled: false,
    receiver: Option.some<SlackReceiver>({ receiver: "local_socket", cutover: "none" }),
    queued: [] as Array<SlackEnvelope>,
    calls: [] as Array<string>,
  };
  const api = SlackApi.of({
    client: (tokens) => ({
      authTest: Effect.succeed({ userId: "UBOT", botId: "BBOT", teamId: "T1" }),
      revoke: Effect.sync(() => void revoked.push(tokens.botToken)),
      postMessage: (message) =>
        Effect.sync(() => {
          posts.push(message);
          return { ts: `${posts.length}.0` };
        }),
      postEphemeral: (input) => Effect.sync(() => void ephemeral.push(input)),
      userInfo: (userId) =>
        Effect.succeed({
          email: people[userId]?.email,
          displayName: people[userId]?.displayName ?? userId,
          isBot: false,
        }),
      listen: (onEnvelope) =>
        Effect.sync(() => void listeners.set(tokens.botToken, onEnvelope)).pipe(
          Effect.andThen(
            Effect.addFinalizer(() => Effect.sync(() => void listeners.delete(tokens.botToken))),
          ),
        ),
    }),
  });
  const registry = BotChannel.makeRegistry([
    {
      id: BOT_T3_CHANNEL,
      reply: () => Effect.void,
      askApproval: () => Effect.void,
      linkToThread: (threadId) => `/env-1/${threadId}`,
    },
  ]);
  const targets = RoutineOutputs.makeOutputTargets();
  const layer = SlackBots.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SlackApi, api),
        Layer.succeed(RoutineOutputs.RoutineOutputTargets, targets),
        Layer.succeed(SlackBots.SlackPeople, {
          resolve: (email) =>
            Effect.succeed(
              email === "ada@acme.com"
                ? { personId: "person-ada", displayName: "Ada L." }
                : undefined,
            ),
        }),
        Layer.succeed(SlackInbox, {
          enabled: Effect.sync(() => trusphere.enabled),
          receiver: (id) =>
            Effect.sync(() => {
              trusphere.calls.push(`receiver ${id}`);
              return trusphere.receiver;
            }),
          drain: (id) =>
            Effect.sync(() => {
              trusphere.calls.push(`drain ${id}`);
              return trusphere.queued.splice(0);
            }),
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) => Effect.sync(() => Option.fromNullishOr(secretFiles.get(name))),
          set: (name, value) => Effect.sync(() => void secretFiles.set(name, value)),
          remove: (name) => Effect.sync(() => void secretFiles.delete(name)),
        }),
      ),
    ),
  );
  const waker: SlackBots.BotWaker = {
    list: () =>
      Effect.succeed({ bots: [bot(), bot({ id: "bot-p" as never, kind: "personal" })] } as never),
    wake: (input) =>
      Effect.sync(() => {
        wakes.push(input);
        return { threadId: "thread-1" as never, conversationKey: input.conversationKey };
      }),
    answerApproval: (input) =>
      input.asker.id === "person-ada"
        ? Effect.sync(() => void answers.push(input))
        : Effect.fail(
            new BotError({ reason: "invalid", message: "Only the person who asked can answer." }),
          ),
  };
  const router = {
    slackMessage: (_botId: string, event: SlackMessageEvent) =>
      Effect.sync(() => void routed.push(event)),
    mailReceived: () => Effect.void,
  };
  return {
    posts,
    ephemeral,
    listeners,
    wakes,
    answers,
    routed,
    secretFiles,
    revoked,
    trusphere,
    registry,
    targets,
    layer,
    waker,
    router,
  };
});

const event = (fields: Record<string, unknown>): SlackEnvelope => ({
  type: "events_api",
  payload: { team_id: "T1", event: { type: "message", channel: "C1", ts: "100.1", ...fields } },
});

const run = <A>(
  body: (
    h: Effect.Success<typeof harness> & {
      readonly slack: SlackBots.SlackBots["Service"];
      readonly send: (envelope: SlackEnvelope) => Effect.Effect<void>;
      readonly sql: SqlClient.SqlClient;
    },
  ) => Effect.Effect<
    A,
    | SqlError.SqlError
    | BotChannel.BotChannelError
    | SlackBots.SlackConfigError
    | RoutineOutputs.RoutineOutputError
  >,
) =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Effect.gen(function* () {
      const slack = yield* SlackBots.SlackBots;
      const sql = yield* SqlClient.SqlClient;
      yield* slack.configure("bot-1" as never, {
        botToken: "xoxb-1",
        appToken: "xapp-1",
        linkBaseUrl: "https://t3.acme.test",
      });
      yield* slack.configure("bot-p" as never, { botToken: "xoxb-p", appToken: "xapp-p" });
      yield* slack.start({
        bots: h.waker,
        router: h.router,
        t3Link: (threadId) => h.registry.get(BOT_T3_CHANNEL)!.linkToThread(threadId),
      });
      const send = (envelope: SlackEnvelope) => h.listeners.get("xoxb-1")!(envelope);
      yield* body({ ...h, slack, send, sql });
    }).pipe(Effect.provide(h.layer), Effect.scoped);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("keeps tokens in the secret store and connects only team bots", () =>
  run(({ secretFiles, listeners }) =>
    Effect.sync(() => {
      assert.deepEqual([...listeners.keys()], ["xoxb-1"]);
      const stored = [...secretFiles.values()].map((value) => new TextDecoder().decode(value));
      assert.isTrue(stored.some((value) => value.includes("xoxb-1")));
    }),
  ),
);

it.effect("the kill switch revokes the token and forgets the app; a drill only checks it", () =>
  run(({ slack, secretFiles, revoked }) =>
    Effect.gen(function* () {
      const stored = () =>
        [...secretFiles.values()].some((value) =>
          new TextDecoder().decode(value).includes("xoxb-1"),
        );
      assert.strictEqual(yield* slack.revoke("bot-1" as never, { drill: true }), "checked");
      assert.deepEqual(revoked, []);
      assert.isTrue(stored());
      assert.strictEqual(yield* slack.revoke("bot-1" as never, { drill: false }), "revoked");
      assert.deepEqual(revoked, ["xoxb-1"]);
      assert.isFalse(stored());
      assert.strictEqual(yield* slack.revoke("bot-1" as never, { drill: false }), "not-connected");
    }),
  ),
);

it.effect(
  "wakes on a DM, a mention and a thread follow-up, as the Slack asker's relay person",
  () =>
    run(({ send, wakes, routed, sql }) =>
      Effect.gen(function* () {
        yield* send(event({ channel: "D1", channel_type: "im", user: "UADA", text: "hi" }));
        yield* send(
          event({ type: "app_mention", ts: "200.1", user: "UADA", text: "<@UBOT> deploy please" }),
        );
        // Slack delivers a mention twice (message and app_mention); it wakes once.
        yield* send(event({ ts: "200.1", user: "UADA", text: "<@UBOT> deploy please" }));
        yield* send(event({ ts: "300.1", user: "UADA", text: "no mention, no thread" }));
        yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
        VALUES ('bot-1', 'slack', 'slack:C1:200.1', 'thread-1', '{}', '2026-12-09T00:00:00.000Z')
      `;
        yield* send(event({ ts: "201.1", thread_ts: "200.1", user: "UADA", text: "and staging" }));
        yield* send(
          event({ ts: "202.1", thread_ts: "200.1", user: "UBOT", bot_id: "BBOT", text: "ok" }),
        );

        assert.deepEqual(
          wakes.map((wake) => [wake.conversationKey, wake.text, wake.wakeId]),
          [
            ["slack:D1:100.1", "hi", "slack:D1:100.1"],
            ["slack:C1:200.1", "deploy please", "slack:C1:200.1"],
            ["slack:C1:200.1", "and staging", "slack:C1:201.1"],
          ],
        );
        assert.deepEqual(wakes[0]!.asker, {
          channel: "slack",
          id: "person-ada",
          email: "ada@acme.com",
          displayName: "Ada L.",
        });
        // Every message reaches the routine router, the bot's own included (its guards skip them).
        assert.deepEqual(
          routed.map((message) => [message.ts, message.mentionsBot, message.fromSelf]),
          [
            ["100.1", false, false],
            ["200.1", true, false],
            ["300.1", false, false],
            ["201.1", false, false],
            ["202.1", false, true],
          ],
        );
      }),
    ),
);

it.effect("refuses an asker Slack can't tie to an email", () =>
  run(({ send, wakes, ephemeral }) =>
    Effect.gen(function* () {
      yield* send(event({ channel: "D1", channel_type: "im", user: "UNOMAIL", text: "hi" }));
      assert.lengthOf(wakes, 0);
      assert.lengthOf(ephemeral, 1);
    }),
  ),
);

it.effect("replies in thread with the AI watermark and a link to the bot's T3 thread", () =>
  run(({ slack, posts, sql }) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
        VALUES ('bot-1', 'slack', 'slack:C1:200.1', 'thread-1',
          ${JSON.stringify({ channel: "slack", id: "person-ada", displayName: "Ada <L>" })},
          '2026-12-09T00:00:00.000Z')
      `;
      yield* slack.channel.reply({
        botId: "bot-1" as never,
        conversationKey: "slack:C1:200.1",
        threadId: "thread-1" as never,
        text: "Deployed.",
      });
      const post = posts[0]!;
      assert.equal(post.channel, "C1");
      assert.equal(post.threadTs, "200.1");
      assert.equal(post.text, "Deployed.");
      const context = JSON.stringify(post.blocks);
      assert.include(context, "posted by AI bot · on behalf of Ada &lt;L&gt;");
      assert.include(context, "https://t3.acme.test/env-1/thread-1");
    }),
  ),
);

it.effect("asks Yes/No with buttons only the asker can answer, and links secrets to T3", () =>
  run(({ slack, send, posts, answers, ephemeral, sql }) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
        VALUES ('bot-1', 'slack', 'slack:C1:200.1', 'thread-1', '{}', '2026-12-09T00:00:00.000Z')
      `;
      const asker = { channel: "slack", id: "person-ada", displayName: "Ada" };
      yield* slack.channel.askApproval({
        botId: "bot-1" as never,
        asker,
        threadId: "thread-1" as never,
        request: { id: "req-1", kind: "command" } as never,
        summary: "Bash: deploy",
      });
      const buttons = (posts[0]!.blocks as Array<{ type: string; elements?: Array<any> }>).find(
        (block) => block.type === "actions",
      )!.elements!;
      assert.deepEqual(
        buttons.map((button) => button.text.text),
        ["Yes", "No"],
      );
      const press = (user: string, index: number) =>
        send({
          type: "interactive",
          payload: {
            type: "block_actions",
            user: { id: user },
            channel: { id: "C1" },
            message: { ts: "1.0", thread_ts: "200.1" },
            actions: [buttons[index]],
          },
        });
      yield* press("UBOB", 0);
      yield* press("UADA", 0);
      assert.deepEqual(
        answers.map((answer) => [answer.requestId, answer.asker.id, answer.decision]),
        [["req-1", "person-ada", "accept"]],
      );
      assert.deepEqual(
        ephemeral.map((entry) => entry.user),
        ["UBOB"],
      );

      yield* slack.channel.askApproval({
        botId: "bot-1" as never,
        asker,
        threadId: "thread-1" as never,
        request: { id: "req-2", kind: "user_input" } as never,
        summary: undefined,
      });
      const secret = JSON.stringify(posts[1]!.blocks);
      assert.notInclude(secret, '"actions"');
      assert.include(secret, "https://t3.acme.test/env-1/thread-1");
    }),
  ),
);

it.effect("posts a routine's Slack output with its hop count in the message metadata", () =>
  run(({ targets, posts }) =>
    Effect.gen(function* () {
      yield* targets.get().slackPost!({
        botId: "bot-1",
        channel: "C9",
        threadTs: "5.5",
        text: "Nightly report",
        hops: 2,
        threadId: "thread-9",
      });
      assert.deepEqual(posts[0]!.metadata, {
        event_type: "t3_routine",
        event_payload: { hops: 2 },
      });
      assert.equal(posts[0]!.threadTs, "5.5");
      assert.include(JSON.stringify(posts[0]!.blocks), "posted by AI bot");
    }),
  ),
);

const viaTrusphere = { botToken: "xoxb-1", appToken: "xapp-1", trusphereBotId: "hb1" };

it.effect(
  "takes TruSphere's inbox through the same handler, and stops Socket Mode only at completed",
  () =>
    run(({ slack, send, trusphere, listeners, wakes, routed, targets, posts }) =>
      Effect.gen(function* () {
        trusphere.enabled = true;
        trusphere.receiver = Option.some({ receiver: "trusphere_http", cutover: "testing" });
        yield* slack.configure("bot-1" as never, viaTrusphere);
        const dm = (eventId: string, ts: string): SlackEnvelope => ({
          type: "events_api",
          payload: {
            event_id: eventId,
            event: { type: "message", channel: "D1", channel_type: "im", ts, user: "UADA" },
          },
        });
        // During the cutover both receivers hear the same event; it wakes the bot once.
        yield* send(dm("Ev1", "1.1"));
        trusphere.queued.push(dm("Ev1", "1.9"), dm("Ev2", "1.2"));
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(
          wakes.map((wake) => wake.wakeId),
          ["slack:D1:1.1", "slack:D1:1.2"],
        );
        assert.deepEqual(
          routed.map((message) => message.ts),
          ["1.1", "1.2"],
        );
        assert.isTrue(listeners.has("xoxb-1"));

        trusphere.receiver = Option.some({ receiver: "trusphere_http", cutover: "completed" });
        yield* slack.configure("bot-1" as never, viaTrusphere);
        assert.isFalse(listeners.has("xoxb-1"));
        // TruSphere not answering keeps the cutover: no Socket Mode, and the inbox still drains.
        trusphere.receiver = Option.none();
        trusphere.calls.length = 0;
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(listeners.has("xoxb-1"));
        assert.include(trusphere.calls, "receiver hb1");
        assert.include(trusphere.calls, "drain hb1");
        // Replies still go out with the bot's own token.
        yield* targets.get().slackPost!({
          botId: "bot-1",
          channel: "C9",
          text: "still here",
          hops: 0,
          threadId: "thread-9",
        });
        assert.lengthOf(posts, 1);
      }),
    ),
);

it.effect("with the setting off, never asks TruSphere and keeps Socket Mode", () =>
  run(({ slack, trusphere, listeners }) =>
    Effect.gen(function* () {
      trusphere.receiver = Option.some({ receiver: "trusphere_http", cutover: "completed" });
      yield* slack.configure("bot-1" as never, viaTrusphere);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(trusphere.calls, []);
      assert.isTrue(listeners.has("xoxb-1"));
    }),
  ),
);
