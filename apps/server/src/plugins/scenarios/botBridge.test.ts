import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  PayloadInvalidError,
  RunId,
  botHomeProjectId,
  type Bot,
  type BotRun,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type TopicMessage,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { BotDatabase } from "../../bots/BotDatabase.ts";
import * as Bots from "../../bots/contract/services.ts";
import * as ServerConfig from "../../config.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as PluginHost from "../host/PluginHost.ts";
import * as HostVersion from "../hostVersion.ts";
import { installPlugin } from "../installer/installer.ts";
import * as PluginTextGeneration from "../textGeneration/PluginTextGeneration.ts";
import * as PluginThreads from "../threads/PluginThreads.ts";
import * as PluginTools from "../tools/PluginTools.ts";

const pluginId = "fixture.bot-bridge";
const pluginSource = { kind: "plugin", pluginId } as const;
const user = { kind: "user" } as const;
const manual = { kind: "manual", by: "user" } as const;
const topic = "demo.ping";
const page = { limit: 100 };
const time = DateTime.makeUnsafe("2026-12-09T12:00:00.000Z");
const isPayloadInvalid = Schema.is(PayloadInvalidError);

const withFixture = <A, E, R>(
  test: (fixture: {
    readonly baseDir: string;
    readonly completeThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly warnings: readonly unknown[];
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "dd788-bot-bridge-" });
    yield* TestClock.setTime(DateTime.toEpochMillis(time));

    const completions = new Map<ThreadId, Deferred.Deferred<OrchestrationV2Run>>();
    const runs = new Map<ThreadId, OrchestrationV2Run>();
    const dependencies = Layer.mergeAll(
      Layer.mock(ManagedProjectFolders)({
        namedProjectsRoot: baseDir,
        ensureBotHomeProject: (id) =>
          Effect.gen(function* () {
            const homeDir = path.join(baseDir, "bots", id);
            yield* fs.makeDirectory(homeDir, { recursive: true }).pipe(Effect.orDie);
            return { projectId: botHomeProjectId(id), homeDir };
          }),
      }),
      Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.undefined }),
      Layer.mock(ThreadLaunchService)({
        launch: (input) =>
          Effect.gen(function* () {
            const threadId = input.threadId!;
            const run: OrchestrationV2Run = {
              id: RunId.make(`fixture:${threadId}`),
              ordinal: 1,
              threadId,
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
              providerThreadId: null,
              rootNodeId: null,
              activeAttemptId: null,
              userMessageId: input.initialMessage?.messageId ?? MessageId.make("fixture"),
              status: "running",
              requestedAt: time,
              startedAt: time,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            };
            completions.set(threadId, yield* Deferred.make<OrchestrationV2Run>());
            runs.set(threadId, run);
            return {
              threadId,
              resumed: false,
              projection: { runs: [run] } as unknown as OrchestrationV2ThreadProjection,
            };
          }),
      }),
      Layer.mock(ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.sync(() =>
            runs.has(id) ? ({ id, deletedAt: null } as OrchestrationV2ThreadShell) : null,
          ),
        getThreadTitles: (ids) =>
          Effect.sync(() =>
            Object.fromEntries(ids.filter((id) => runs.has(id)).map((id) => [id, "Fixture Bot"])),
          ),
        waitForThread: ({ threadId }) =>
          Deferred.await(completions.get(threadId)!).pipe(
            Effect.map((run) => ({ threadId, run, timedOut: false })),
          ),
      }),
    );
    const runtime = PluginHost.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          HostVersion.layer("0.1.0"),
          PluginThreads.layerOffline,
          PluginTextGeneration.layerOffline,
          PluginTools.layer,
        ),
      ),
      Layer.provideMerge(Bots.layer.pipe(Layer.provide(dependencies))),
      Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    );

    const warnings: unknown[] = [];
    const completeThread = (id: ThreadId) =>
      Effect.gen(function* () {
        const completedAt = yield* DateTime.now;
        yield* Deferred.succeed(completions.get(id)!, {
          ...runs.get(id)!,
          status: "completed",
          completedAt,
        });
      });

    const logger = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn" || logLevel === "Error") warnings.push(message);
      }),
    ]);
    return yield* test({ baseDir, completeThread, warnings }).pipe(
      Effect.provide(runtime.pipe(Layer.provideMerge(logger))),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const install = Effect.fnUntraced(function* (baseDir: string) {
  const host = yield* PluginHost.PluginHost;
  const path = yield* Path.Path;
  yield* installPlugin(
    {
      kind: "local",
      path: path.join(import.meta.dirname, "../fixtures/bot-bridge-plugin"),
      link: true,
    },
    { hostVersion: "0.1.0" },
    baseDir,
  );
  yield* host.refresh;
});

const bindRoute = Effect.fnUntraced(function* (name: string) {
  const host = yield* PluginHost.PluginHost;
  const route = yield* host.findRoute(pluginId, name);
  expect(route, name).toBeDefined();
  return <T>(body: unknown = null) =>
    Effect.tryPromise({
      try: async () => {
        const request = new Request(`http://fixture.invalid/${name}`, {
          method: "POST",
          body: JSON.stringify(body),
        });
        return (await (await route!.handler(request, route!.match)).json()) as T;
      },
      catch: (error) => (isPayloadInvalid(error) ? error : new Cause.UnknownError(error)),
    });
});

const call = <T>(name: string, body?: unknown) =>
  bindRoute(name).pipe(Effect.flatMap((route) => route<T>(body)));

it.effect("S10 reads deduplicated Run history and delivers only live commits to a new plugin", () =>
  withFixture(({ baseDir, warnings }) =>
    Effect.gen(function* () {
      const registry = yield* Bots.BotRegistry;
      const runs = yield* Bots.BotRunService;
      const bus = yield* Bots.TopicBus;
      const bot = yield* registry.create(
        {
          name: "Run history",
          from: { kind: "manual", prompt: "Fixture" },
          allowedTopics: [topic],
        },
        user,
      );
      const run = yield* runs.trigger(bot.id, manual);
      const emit = (payload: number) =>
        bus.emit(
          { kind: "bot_run", botRunId: run.id, botId: bot.id },
          { topic, payload, dedupeKey: "history" },
        );
      const first = yield* emit(0);
      expect(first.duplicate).toBe(false);
      expect(yield* emit(1)).toEqual({ message: first.message, duplicate: true });
      const repeats = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, i) => i + 2),
        emit,
        { concurrency: "unbounded" },
      );
      expect(repeats).toEqual(
        Array.from({ length: 10 }, () => ({ message: first.message, duplicate: true })),
      );
      expect(yield* bus.read(topic, page)).toEqual([first.message]);

      yield* install(baseDir);
      expect(yield* call("read")).toEqual([first.message]);
      const publish = (payload: unknown, dedupeKey: string) =>
        call<TopicMessage>("publish", { payload, dedupeKey });
      const live = yield* publish("throw", "history");
      expect(live).toMatchObject({ source: pluginSource, payload: "throw" });
      expect(yield* publish("duplicate", "history")).toEqual(live);
      const rejected = yield* publish("reject", "async-handler");
      const last = yield* publish("still listening", "last");
      expect(yield* Effect.flip(publish("x".repeat(64 * 1024), "oversize"))).toMatchObject({
        _tag: "PayloadInvalidError",
      });
      yield* TestClock.adjust(0);
      expect(yield* call("received")).toEqual([live, rejected, last]);
      expect(warnings).toHaveLength(2);
      expect(yield* call("read", { afterSeq: first.message.seq, limit: 1 })).toEqual([live]);
      expect(yield* bus.read(topic, page)).toEqual([first.message, live, rejected, last]);

      yield* call("unsubscribe");
      yield* publish("after unsubscribe", "unsubscribed");
      yield* TestClock.adjust(0);
      expect(yield* call("received")).toEqual([live, rejected, last]);
    }),
  ),
);

it.effect("S16 releases subscriptions through the M1a lifecycle and preserves Bot data", () =>
  withFixture(({ baseDir, completeThread, warnings }) =>
    Effect.gen(function* () {
      const host = yield* PluginHost.PluginHost;
      const bus = yield* Bots.TopicBus;
      const runs = yield* Bots.BotRunService;
      const templates = yield* Bots.TemplateLoader;
      const sql = yield* BotDatabase;
      const snapshots = Effect.gen(function* () {
        return {
          bots: yield* sql`SELECT * FROM bots ORDER BY id`,
          schedules: yield* sql`SELECT * FROM bot_schedules ORDER BY id`,
          runs: yield* sql`SELECT * FROM bot_runs ORDER BY id`,
          messages: yield* bus.read(topic, page),
        };
      });

      yield* install(baseDir);
      const template = yield* call<{ id: string }>("import");
      const bot = yield* call<Bot>("create", {
        from: { kind: "template", templateId: template.id },
      });
      expect(bot.createdBy).toEqual(pluginSource);
      expect(bot.schedules).toMatchObject([
        { cron: "0 9 * * *", prompt: "Send a ping", enabled: false },
      ]);
      expect(yield* call("enable", bot.id)).toMatchObject({ id: bot.id, status: "enabled" });
      const conversation = yield* call<{ threadId: ThreadId }>("conversation", bot.id);
      expect(yield* call("conversation", bot.id)).toEqual(conversation);
      expect(yield* call("list")).toMatchObject([
        { id: bot.id, conversationThreadId: conversation.threadId },
      ]);
      const first = yield* call<BotRun>("run", { id: bot.id, input: "sent from the plugin" });
      expect(first).toMatchObject({ trigger: pluginSource, input: "sent from the plugin" });

      const finish = Effect.fnUntraced(function* (run: BotRun, payload: string) {
        yield* runs.start(run.id);
        const { message } = yield* bus.emit(
          { kind: "bot_run", botRunId: run.id, botId: bot.id },
          { topic, payload },
        );
        yield* runs.finish(run.id, payload);
        yield* completeThread(run.threadId!);
        expect(yield* runs.awaitOutcome(run.id)).toMatchObject({
          outcome: { status: "succeeded" },
          outputCount: 1,
        });
        return message;
      });

      const fromRun = yield* finish(first, "first Run emit");
      expect(yield* call("get-run", first.id)).toMatchObject({ outcome: { status: "succeeded" } });
      const notify = (payload: string) =>
        bus.emit(user, { topic, payload }).pipe(Effect.map(({ message }) => message));
      const original = yield* bindRoute("received");
      expect(yield* original()).toEqual([fromRun]);
      const beforeDisable = yield* snapshots;
      yield* host.setEnabled(pluginId, false);
      expect(yield* snapshots).toEqual(beforeDisable);
      yield* notify("disabled");
      yield* TestClock.adjust(0);
      expect(yield* original()).toEqual([fromRun]);

      yield* host.setEnabled(pluginId, true);
      const secondActivation = yield* bindRoute("received");
      const enabled = yield* notify("enabled again");
      yield* TestClock.adjust(0);
      expect(yield* secondActivation()).toEqual([enabled]);
      const activationId = (yield* host.list).plugins[0]!.activationId!;
      const beforeSafeMode = yield* snapshots;
      yield* host.reportRenderFailure(pluginId, {
        activationId,
        message: "Fixture render failure",
      });
      expect((yield* host.list).plugins).toMatchObject([{ status: "safe_disabled" }]);
      expect(yield* snapshots).toEqual(beforeSafeMode);
      yield* notify("safe mode");
      yield* TestClock.adjust(0);
      expect(yield* secondActivation()).toEqual([enabled]);

      yield* host.setEnabled(pluginId, true);
      const beforeReload = yield* bindRoute("received");
      const beforeReactivation = yield* snapshots;
      yield* host.config(pluginId, { label: "reactivated" });
      expect(yield* snapshots).toEqual(beforeReactivation);
      const reloaded = yield* bindRoute("received");
      const afterReload = yield* notify("reloaded");
      yield* TestClock.adjust(0);
      expect(yield* beforeReload()).toEqual([]);
      expect(yield* reloaded()).toEqual([afterReload]);
      expect(yield* secondActivation()).toEqual([enabled]);
      expect(yield* original()).toEqual([fromRun]);

      const beforeRemove = yield* snapshots;
      expect(yield* host.uninstall(pluginId, baseDir)).toMatchObject({ removed: true });
      expect(yield* host.findRoute(pluginId, "received")).toBeUndefined();
      expect(yield* snapshots).toEqual(beforeRemove);
      expect(yield* templates.load(template.id)).toMatchObject({ manifest: template });

      const second = yield* runs.trigger(bot.id, manual);
      const afterRemove = yield* finish(second, "manual Run emit after uninstall");
      expect(yield* bus.read(topic, { afterSeq: afterReload.seq, limit: 10 })).toEqual([
        afterRemove,
      ]);
      expect(
        (yield* runs.listForBot(bot.id, { limit: 10 })).map(({ id }) => id).toSorted(),
      ).toEqual([first.id, second.id].toSorted());
      yield* TestClock.adjust(0);
      expect(yield* reloaded()).toEqual([afterReload]);
      expect(warnings).toEqual([]);
    }),
  ),
);
