import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  BotId,
  clientRpcRequiredScopes,
  WS_METHODS,
  BotNotImplementedError,
  BotRunId,
  ProjectId,
  ThreadId,
  type CreateBotInput,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect, it } from "@effect/vitest";

import * as ServerConfig from "../../config.ts";
import * as BotDatabase from "../BotDatabase.ts";
import * as Contract from "./services.ts";

const botId = BotId.make("bot");
const runId = BotRunId.make("run");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const create: CreateBotInput = { from: { kind: "manual", prompt: "Fixture" } };
const by = { kind: "user" } as const;
const page = { limit: 1 };
const topic = "example.topic";

// DD-781
const botBusLayer = Contract.layer.pipe(
  Layer.provide(ServerConfig.layerTest(".", { prefix: "dd781-topic-bus-" })),
  Layer.provide(NodeServices.layer),
);
const runSource = { kind: "bot_run", botId, botRunId: runId } as const;
const seedRun = Effect.fn("TopicBusTest.seedRun")(function* (allowedTopics: readonly string[]) {
  const sql = yield* BotDatabase.BotDatabase;
  yield* sql`
    INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
      credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
    VALUES (${botId}, 'Fixture', '{}', ${projectId}, '{}', '[]', ${JSON.stringify(allowedTopics)},
      '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
  `;
  yield* sql`
    INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
    VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', ${threadId},
      '2026-12-09T00:00:00.000Z', 'running')
  `;
});

it.effect("calls every frozen server signature through the service layer", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const templates = yield* Contract.TemplateLoader;
    const runs = yield* Contract.BotRunService;
    const desk = yield* Contract.BuiltInDesk;
    const conversations = yield* Contract.BotConversations;
    const guard = yield* Contract.BotThreadGuard;

    const stubs = {
      // DD-780
      "BotRegistry.list": registry.list(),
      "BotRegistry.create": registry.create(create, by),
      "BotRegistry.update": registry.update(botId, { name: "Renamed" }),
      "BotRegistry.setEnabled": registry.setEnabled(botId, true),
      "BotRegistry.remove": registry.remove(botId),
      "BotRegistry.subscribe": Stream.runHead(registry.subscribe()),
      "TemplateLoader.list": templates.list(),
      "TemplateLoader.load": templates.load("template"),
      "TemplateLoader.importDir": templates.importDir("template"),
      parseCredentialRef: Effect.sync(() => Contract.parseCredentialRef("FIXTURE_REF")),
      // DD-782
      "BotRunService.trigger": runs.trigger(botId, { kind: "manual", by: "user" }),
      "BotRunService.start": runs.start(runId),
      "BotRunService.finish": runs.finish(runId, "Finished"),
      "BotRunService.get": runs.get(runId),
      botRunEnvForThread: Effect.sync(() => Contract.botRunEnvForThread(threadId)),
      // DD-783
      ensureBotHomeProject: Contract.ensureBotHomeProject(botId, "Example"),
      isBotHomeProject: Effect.sync(() => Contract.isBotHomeProject(projectId)),
      "BotConversations.open": conversations.open(botId),
      "BotConversations.listForBot": conversations.listForBot(botId),
      // DD-784
      "BotRunService.listForBot": runs.listForBot(botId, page),
      "BotRunService.subscribe": Stream.runHead(runs.subscribe(botId)),
      // DD-785
      "BotThreadGuard.actingBot": guard.actingBot(threadId),
      "BotThreadGuard.check": guard.check(botId, threadId, "end"),
      "BotThreadGuard.recordLaunched": guard.recordLaunched(botId, threadId),
      "BotThreadGuard.handTo": guard.handTo(botId, threadId, by),
      // DD-786
      "BuiltInDesk.listActivity": desk.listActivity({}, page),
      "BuiltInDesk.undo": desk.undo("message"),
      // DD-787
      "BuiltInDesk.listInbox": desk.listInbox("pending", page),
      "BuiltInDesk.decide": desk.decide("message", { kind: "adopted" }),
      "BuiltInDesk.pendingInboxCount": Stream.runHead(desk.pendingInboxCount()),
      "BuiltInDesk.sourceOf": desk.sourceOf("message"),
    };

    type Stub = (typeof stubs)[keyof typeof stubs];
    const calls = yield* Effect.forEach(Object.entries(stubs), ([method, call]) =>
      Effect.exit<Effect.Success<Stub>, Effect.Error<Stub>, never>(call).pipe(
        Effect.map((exit) => ({ method, exit })),
      ),
    );
    for (const { method, exit } of calls) {
      if (exit._tag !== "Failure") throw new Error(`${method} returned successfully`);
      expect(exit.cause.reasons, method).toEqual(Cause.die(BotNotImplementedError.stub).reasons);
    }
  }).pipe(Effect.provide(botBusLayer)),
);

// DD-781
it.effect(
  "S10 deduplicates sequential and concurrent emits, and subscribes only to live commits",
  () =>
    Effect.gen(function* () {
      yield* seedRun([topic, "other.topic"]);
      const bus = yield* Contract.TopicBus;
      const first = yield* bus.emit(runSource, { topic, payload: 1, dedupeKey: "sequential" });
      expect(first.duplicate).toBe(false);
      expect(yield* bus.emit(runSource, { topic, payload: 2, dedupeKey: "sequential" })).toEqual({
        message: first.message,
        duplicate: true,
      });

      const raced = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, payload) => payload),
        (payload) => bus.emit(runSource, { topic, payload, dedupeKey: "concurrent" }),
        { concurrency: "unbounded" },
      );
      const inserted = raced.filter(({ duplicate }) => !duplicate);
      expect(inserted).toHaveLength(1);
      const concurrent = inserted[0]!.message;
      expect(raced.map(({ message }) => message)).toEqual(
        Array.from({ length: 10 }, () => concurrent),
      );
      expect(concurrent.seq).toBeGreaterThan(first.message.seq);
      expect(yield* bus.read(topic, { limit: 10 })).toEqual([first.message, concurrent]);
      expect(yield* bus.read(topic, { afterSeq: first.message.seq, limit: 1 })).toEqual([
        concurrent,
      ]);

      const subscriber = yield* bus.subscribe(topic).pipe(
        Stream.tap((message) =>
          bus
            .read(topic, { afterSeq: concurrent.seq, limit: 10 })
            .pipe(
              Effect.tap((history) => Effect.sync(() => expect(history).toContainEqual(message))),
            ),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* bus.emit(runSource, { topic, payload: 3, dedupeKey: "sequential" });
      const otherTopic = yield* bus.emit(runSource, {
        topic: "other.topic",
        payload: 3,
        dedupeKey: "sequential",
      });
      expect(otherTopic.duplicate).toBe(false);
      const live = yield* bus.emit(runSource, { topic, payload: 4, dedupeKey: "live" });
      expect(yield* Fiber.join(subscriber)).toEqual(Option.some(live.message));
      const otherSource = yield* bus.emit(by, { topic, payload: 5, dedupeKey: "sequential" });
      expect(otherSource.duplicate).toBe(false);
    }).pipe(Effect.provide(botBusLayer)),
);

it.effect(
  "S12 allows only the Bot's configured topics and reserves internal topics for the host",
  () =>
    Effect.gen(function* () {
      yield* seedRun(["refresh.activity", "refresh.inbox"]);
      const sql = yield* BotDatabase.BotDatabase;
      const bus = yield* Contract.TopicBus;
      const finding = "vos.health.finding";
      const reserved = ["refresh.activity.undone", "refresh.secret"];

      for (const denied of [finding, ...reserved]) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
          topic: denied,
        });
        expect(yield* bus.read(denied, page)).toEqual([]);
      }

      yield* sql`
      UPDATE bots SET allowed_topics_json = ${JSON.stringify([finding, ...reserved])} WHERE id = ${botId}
    `;
      expect((yield* bus.emit(runSource, { topic: finding, payload: null })).duplicate).toBe(false);
      for (const denied of reserved) {
        expect(
          yield* Effect.flip(bus.emit(runSource, { topic: denied, payload: null })),
        ).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
        expect(yield* Effect.flip(bus.emit(by, { topic: denied, payload: null }))).toMatchObject({
          _tag: "TopicNotAllowedError",
        });
      }
      const notification = yield* bus.emit(
        { kind: "host" },
        {
          topic: "refresh.activity.undone",
          payload: { by: "user" },
        },
      );
      expect(yield* bus.read("refresh.activity.undone", page)).toEqual([notification.message]);
    }).pipe(Effect.provide(botBusLayer)),
);

it.effect("S17 counts a Run output once when canonical JSON is emitted again", () =>
  Effect.gen(function* () {
    yield* seedRun([topic]);
    const sql = yield* BotDatabase.BotDatabase;
    const bus = yield* Contract.TopicBus;
    const first = yield* bus.emit(runSource, { topic, payload: { b: [2, 3], a: 1 } });
    expect(yield* bus.emit(runSource, { topic, payload: { a: 1, b: [2, 3] } })).toEqual({
      message: first.message,
      duplicate: true,
    });
    expect(yield* bus.read(topic, { limit: 2 })).toEqual([first.message]);
    expect(yield* sql`SELECT output_count FROM bot_runs WHERE id = ${runId}`).toEqual([
      { output_count: 1 },
    ]);
  }).pipe(Effect.provide(botBusLayer)),
);

it.effect("validates the JSON byte limit and Desk payload schemas before storing messages", () =>
  Effect.gen(function* () {
    const bus = yield* Contract.TopicBus;
    const activity = "refresh.activity";
    const inbox = "refresh.inbox";
    const utf8Limit = "é".repeat(32_767);
    for (const [name, payload] of [
      [topic, { invalid: undefined }],
      [topic, `${utf8Limit}é`],
      [activity, { summary: "Updated", undo: { hint: "Restore" } }],
      [inbox, { title: "Choose", detail: "Details", basis: "Evidence" }],
    ] as const) {
      expect(yield* Effect.flip(bus.emit(by, { topic: name, payload }))).toMatchObject({
        _tag: "PayloadInvalidError",
      });
      expect(yield* bus.read(name, page)).toEqual([]);
    }
    expect((yield* bus.emit(by, { topic, payload: utf8Limit })).message.payload).toBe(utf8Limit);
    expect(
      (yield* bus.emit(by, { topic: activity, payload: { summary: "Updated", basis: "Evidence" } }))
        .duplicate,
    ).toBe(false);
    expect(
      (yield* bus.emit(by, {
        topic: inbox,
        payload: {
          title: "Choose",
          detail: "Details",
          basis: "Evidence",
          proposedAction: "Accept",
        },
      })).duplicate,
    ).toBe(false);
  }).pipe(Effect.provide(botBusLayer)),
);

// DD-788
it("rejects all reserved plugin capability calls with the same error", async () => {
  const { bus, bots } = Contract.pluginBotCapabilities();
  expect(() => bus.subscribe(topic, () => {})).toThrow(BotNotImplementedError);
  const calls = [
    bus.publish(topic, null),
    bus.read(topic),
    bots.list(),
    bots.openConversation(botId),
    bots.importTemplate("template"),
    bots.create(create),
    bots.setEnabled(botId, true),
    bots.runNow(botId),
    bots.getRun(runId),
  ];
  expect(await Promise.allSettled(calls)).toEqual(
    calls.map(() => ({ status: "rejected", reason: BotNotImplementedError.stub })),
  );
});

it("reserves authorization for Bot RPC writes before handlers ship", () => {
  expect(clientRpcRequiredScopes(WS_METHODS.botsOpenConversation, { botId })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botInboxDecide, { kind: "adopted" })).toEqual([
    AuthOrchestrationOperateScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botTemplatesImport, { dir: "/templates" })).toEqual([
    AuthSettingsWriteScope,
  ]);
  expect(clientRpcRequiredScopes(WS_METHODS.botsList, {})).toEqual([]);
});
