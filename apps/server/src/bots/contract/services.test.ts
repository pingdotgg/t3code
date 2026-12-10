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
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "@effect/vitest";

import * as Contract from "./services.ts";

const botId = BotId.make("bot");
const runId = BotRunId.make("run");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const create: CreateBotInput = { from: { kind: "manual", prompt: "Fixture" } };
const by = { kind: "user" } as const;
const page = { limit: 1 };
const topic = "example.topic";

it.effect("calls every frozen server signature through the service layer", () =>
  Effect.gen(function* () {
    const registry = yield* Contract.BotRegistry;
    const templates = yield* Contract.TemplateLoader;
    const runs = yield* Contract.BotRunService;
    const bus = yield* Contract.TopicBus;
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
      // DD-781
      "TopicBus.emit": bus.emit(by, { topic, payload: { example: true } }),
      "TopicBus.read": bus.read(topic, page),
      "TopicBus.subscribe": Stream.runHead(bus.subscribe(topic)),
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
  }).pipe(Effect.provide(Contract.layer)),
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
