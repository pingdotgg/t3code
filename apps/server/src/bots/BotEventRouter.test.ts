import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type BotRecord,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { runMncodeMigrations } from "../persistence/MncodeMigrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as BotEventRouter from "./BotEventRouter.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const makeTestLayer = (options?: {
  readonly stateDir?: string;
  readonly launches?: Array<{ readonly projectId: ProjectId; readonly threadId?: ThreadId }>;
  readonly threadProjects?: ReadonlyMap<ThreadId, ProjectId>;
  readonly orchestratorEvents?: {
    readonly latestSequence: number;
    readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    readonly onStreamAfterSequence?: (afterSequence: number) => void;
  };
}) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const deps = Layer.mergeAll(
    sqlite,
    Layer.succeed(ServerConfig.ServerConfig, {
      stateDir: options?.stateDir ?? "/tmp/mncode-router-test",
      secretsDir: options?.stateDir ?? "/tmp/mncode-router-test",
    } as ServerConfig.ServerConfig["Service"]),
    NodeCrypto.layer,
    NodeServices.layer,
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          enabled: true,
          models: [{ slug: "gpt-5", isDefault: true }],
        },
      ] as never),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) => {
        options?.launches?.push({
          projectId: input.projectId,
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        });
        const threadId =
          input.threadId ?? ThreadId.make(`launched-${options?.launches?.length ?? 1}`);
        return Effect.succeed({ threadId, resumed: false } as never);
      },
    }),
    ...(options?.threadProjects !== undefined || options?.orchestratorEvents !== undefined
      ? [
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadShell: (threadId) => {
              const projectId = options?.threadProjects?.get(threadId);
              return Effect.succeed(
                projectId === undefined ? null : ({ id: threadId, projectId } as never),
              );
            },
            streamStoredEventsFrom: (input) => {
              const after = input?.afterSequence ?? 0;
              options?.orchestratorEvents?.onStreamAfterSequence?.(after);
              const matching = (options?.orchestratorEvents?.storedEvents ?? []).filter(
                (entry) => entry.sequence > after,
              );
              return Stream.fromIterable(matching);
            },
          }),
        ]
      : []),
    ...(options?.orchestratorEvents !== undefined
      ? [
          Layer.mock(EventStore.EventStoreV2)({
            latestSequence: () => Effect.succeed(options.orchestratorEvents!.latestSequence),
          }),
        ]
      : []),
  );
  const base = Layer.mergeAll(BotStore.layer, BotMemoryService.layer).pipe(
    Layer.provideMerge(deps),
  );
  const serviceLayer = BotService.layer.pipe(Layer.provideMerge(base));
  const handoffs = BotHandoffService.layer.pipe(Layer.provideMerge(serviceLayer));
  return BotEventRouter.layer.pipe(Layer.provideMerge(handoffs));
};

describe("BotEventRouter idempotency, silence contract & coalesced handoffs", () => {
  it.effect(
    "replays events idempotently, suppresses silent runs, and coalesces multi-hop handoffs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* runMncodeMigrations();
          const store = yield* BotStore.BotStore;
          const memory = yield* BotMemoryService.BotMemoryService;
          const handoffs = yield* BotHandoffService.BotHandoffService;
          const router = yield* BotEventRouter.BotEventRouter;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-router-" });
          const nowIso = "2026-11-29T00:00:00.000Z";
          const hash = yield* memory.hashContent("# Bot");

          const projA = ProjectId.make("proj-a");
          const makeBot = (id: string, handle: string): BotRecord => ({
            id: BotId.make(id),
            name: handle,
            handle,
            rolePrompt: "# Bot",
            identityHash: hash,
            avatar: { kind: "monogram", value: "B", color: "blue" },
            preferredModelSelection: null,
            defaultRuntimeMode: null,
            assignedProjectIds: [projA],
            skillNames: [],
            connectedAppIds: [],
            browserProfileId: null,
            mainThreadId: null,
            memoryRoot: path.join(tmpDir, id),
            createdAt: nowIso,
            updatedAt: nowIso,
            archivedAt: null,
          });

          const botA = makeBot("bot-a", "alpha");
          const botB = makeBot("bot-b", "beta");
          const botC = makeBot("bot-c", "gamma");
          yield* store.upsertBot(botA);
          yield* store.upsertBot(botB);
          yield* store.upsertBot(botC);

          const routineThread = ThreadId.make("t-routine");
          yield* store.linkThread({
            threadId: routineThread,
            botId: botA.id,
            kind: "routine",
            parentThreadId: null,
            createdAt: nowIso,
          });

          const approvalEvent: OrchestrationV2DomainEvent = {
            id: EventId.make("ev-1"),
            threadId: routineThread,
            occurredAt: DateTime.makeUnsafe(nowIso),
            type: "runtime-request.updated",
            payload: {
              id: RuntimeRequestId.make("req-1"),
              nodeId: NodeId.make("node-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: DateTime.makeUnsafe(nowIso),
              resolvedAt: null,
            },
          };

          const first = yield* router.handleEvent(approvalEvent, 10);
          assert.isTrue(first.handled);
          const replay = yield* router.handleEvent(approvalEvent, 10);
          assert.isFalse(replay.handled);
          yield* router.handleEvent(approvalEvent);
          assert.equal((yield* store.listInboxItems({ botId: botA.id })).length, 1);

          yield* router.markRunSilent({ threadId: routineThread, runId: RunId.make("run-silent") });
          const silentRunEvent = {
            id: EventId.make("ev-2"),
            threadId: routineThread,
            occurredAt: DateTime.makeUnsafe(nowIso),
            type: "run.updated" as const,
            payload: {
              id: RunId.make("run-silent"),
              threadId: routineThread,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              providerThreadId: null,
              userMessageId: MessageId.make("m-1"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed" as const,
              requestedAt: DateTime.makeUnsafe(nowIso),
              startedAt: DateTime.makeUnsafe(nowIso),
              completedAt: DateTime.makeUnsafe(nowIso),
              checkpointId: null,
              contextHandoffId: null,
            },
          } satisfies Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>;
          const silentRes = yield* router.handleEvent(silentRunEvent, 11);
          assert.isTrue(silentRes.suppressedSilent);
          assert.equal((yield* store.listInboxItems({ botId: botA.id })).length, 1);

          const h1 = yield* handoffs.create({
            fromBotId: botA.id,
            toBotIdOrHandle: "beta",
            sourceThreadId: routineThread,
            prompt: "Step 1",
          });
          const handoffThread1 = h1.targetThreadId!;
          assert.equal(h1.status, "working");

          const h2 = yield* handoffs.create({
            fromBotId: botB.id,
            toBotIdOrHandle: "gamma",
            sourceThreadId: handoffThread1,
            prompt: "Step 2",
            parentHandoffId: h1.id,
          });
          const handoffThread2 = h2.targetThreadId!;
          assert.equal(h2.status, "working");

          const h1Done = yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-3"),
              threadId: handoffThread1,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-h1"),
                threadId: handoffThread1,
              },
            },
            12,
          );
          assert.equal(h1Done.handoffRootSettled, false);
          assert.equal((yield* store.listInboxItems({ botId: botB.id })).length, 0);

          const h2Done = yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-4"),
              threadId: handoffThread2,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-h2"),
                threadId: handoffThread2,
              },
            },
            13,
          );
          assert.equal(h2Done.handoffRootSettled, true);
          assert.equal((yield* store.listInboxItems({ botId: botC.id })).length, 1);
          assert.equal(yield* store.getRouterCursor(BotEventRouter.BOT_ROUTER_CURSOR_KEY), 13);

          // B-05: Unlinked non-bot thread messages are ignored (not cached).
          const unlinkedThread = ThreadId.make("t-unlinked-human");
          const unlinkedRes = yield* router.handleEvent(
            {
              id: EventId.make("ev-5"),
              threadId: unlinkedThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-unlinked"),
                threadId: unlinkedThread,
                runId: null,
                nodeId: null,
                createdBy: "agent",
                creationSource: "server",
                role: "assistant",
                text: "Private sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            14,
          );
          assert.isFalse(unlinkedRes.handled);

          // B-05: Bot inbox summaries redact secrets before persisting to SQLite.
          const secretThread = ThreadId.make("t-secret-bot");
          yield* store.linkThread({
            threadId: secretThread,
            botId: botA.id,
            kind: "managed",
            parentThreadId: null,
            createdAt: nowIso,
          });
          yield* router.handleEvent(
            {
              id: EventId.make("ev-6"),
              threadId: secretThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-secret"),
                threadId: secretThread,
                runId: null,
                nodeId: null,
                createdBy: "agent",
                creationSource: "server",
                role: "assistant",
                text: "Done using sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef and OPENAI_API_KEY=sk-proj-secretvalue1234567890",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            15,
          );
          yield* router.handleEvent(
            {
              ...silentRunEvent,
              id: EventId.make("ev-7"),
              threadId: secretThread,
              payload: {
                ...silentRunEvent.payload,
                id: RunId.make("run-secret"),
                threadId: secretThread,
              },
            },
            16,
          );
          const secretItems = yield* store.listInboxItems({ botId: botA.id });
          const runItem = secretItems.find((item) => item.runId === RunId.make("run-secret"));
          assert.isDefined(runItem);
          assert.isNotNull(runItem?.summary);
          assert.notInclude(runItem!.summary!, "sk-ant-api03-1234567890");
          assert.notInclude(runItem!.summary!, "sk-proj-secretvalue1234567890");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("a user message with @handle creates a handoff and launches the bot's thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-mention-" });
        const launches: Array<{ readonly projectId: ProjectId; readonly threadId?: ThreadId }> = [];
        const projA = ProjectId.make("proj-a");
        const projOther = ProjectId.make("proj-other");
        const botAMain = ThreadId.make("t-bot-a-main");
        const humanThread = ThreadId.make("t-human-chat");
        const threadProjects = new Map<ThreadId, ProjectId>([
          [botAMain, projA],
          [humanThread, projA],
        ]);

        yield* Effect.gen(function* () {
          yield* runMncodeMigrations();
          const store = yield* BotStore.BotStore;
          const bots = yield* BotService.BotService;
          const handoffs = yield* BotHandoffService.BotHandoffService;
          const router = yield* BotEventRouter.BotEventRouter;
          const nowIso = "2026-11-29T00:00:00.000Z";

          const botA = yield* bots.create({
            name: "Planner",
            rolePrompt: "Plans",
            assignedProjectIds: [projA],
          });
          const botB = yield* bots.create({
            name: "Builder",
            rolePrompt: "Builds",
            assignedProjectIds: [projA],
          });
          const botOther = yield* bots.create({
            name: "Other Proj Bot",
            handle: "otherbot",
            rolePrompt: "Other",
            assignedProjectIds: [projOther],
          });

          yield* store.linkThread({
            threadId: botAMain,
            botId: botA.id,
            kind: "main",
            parentThreadId: null,
            createdAt: nowIso,
          });

          // 1. User message in botA's main thread mentioning @builder, unknown @ghost, duplicate @builder, code `@otherbot`, and out-of-project @otherbot.
          const mentionRes = yield* router.handleEvent(
            {
              id: EventId.make("ev-mention-1"),
              threadId: botAMain,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-mention-1"),
                threadId: botAMain,
                runId: null,
                nodeId: null,
                createdBy: "user",
                creationSource: "web",
                role: "user",
                text: "Ask @builder and @builder and @ghost and @otherbot (ignore `@builder`) to fix this.",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            1,
          );
          assert.isTrue(mentionRes.handled);
          assert.equal(launches.length, 1);
          assert.equal(launches[0]?.projectId, projA);
          const createdHandoffs = yield* handoffs.list({ botId: botB.id });
          assert.equal(createdHandoffs.length, 1);
          assert.equal(createdHandoffs[0]?.fromBotId, botA.id);
          assert.equal(createdHandoffs[0]?.toBotId, botB.id);
          assert.equal(createdHandoffs[0]?.status, "working");
          assert.isNotNull(createdHandoffs[0]?.targetThreadId);
          assert.equal((yield* handoffs.list({ botId: botOther.id })).length, 0);

          // 2. Bot-originated message with @builder must NOT trigger another handoff/launch.
          yield* router.handleEvent(
            {
              id: EventId.make("ev-mention-bot"),
              threadId: botAMain,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-mention-bot"),
                threadId: botAMain,
                runId: null,
                nodeId: null,
                createdBy: "agent",
                creationSource: "server",
                role: "user",
                text: "Ping @builder again",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            2,
          );
          assert.equal(launches.length, 1);

          // 3. Human message in an unlinked human thread mentioning @builder launches builder's thread.
          const humanMentionRes = yield* router.handleEvent(
            {
              id: EventId.make("ev-mention-human"),
              threadId: humanThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "message.updated",
              payload: {
                id: MessageId.make("m-mention-human"),
                threadId: humanThread,
                runId: null,
                nodeId: null,
                createdBy: "user",
                creationSource: "web",
                role: "user",
                text: "Hey @builder please look at this PR.",
                attachments: [],
                streaming: false,
                createdAt: DateTime.makeUnsafe(nowIso),
                updatedAt: DateTime.makeUnsafe(nowIso),
              },
            },
            3,
          );
          assert.isTrue(humanMentionRes.handled);
          assert.equal(launches.length, 2);
          assert.equal((yield* bots.listThreads(botB.id)).length, 2);
        }).pipe(Effect.provide(makeTestLayer({ stateDir: tmpDir, launches, threadProjects })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "initializes router cursor at current max event sequence on first boot, skipping historical events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-cursor-" });
          const nowIso = "2026-11-29T00:00:00.000Z";
          const botThread = ThreadId.make("t-cursor-bot");
          const observedAfterSequences: Array<number> = [];

          const historicalEvent: OrchestrationV2StoredEvent = {
            sequence: 10,
            commandId: null,
            event: {
              id: EventId.make("ev-hist-10"),
              threadId: botThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "runtime-request.updated",
              payload: {
                id: RuntimeRequestId.make("req-hist-10"),
                nodeId: NodeId.make("node-1"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: DateTime.makeUnsafe(nowIso),
                resolvedAt: null,
              },
            },
          };
          const liveEvent: OrchestrationV2StoredEvent = {
            sequence: 43,
            commandId: null,
            event: {
              id: EventId.make("ev-live-43"),
              threadId: botThread,
              occurredAt: DateTime.makeUnsafe(nowIso),
              type: "runtime-request.updated",
              payload: {
                id: RuntimeRequestId.make("req-live-43"),
                nodeId: NodeId.make("node-2"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: DateTime.makeUnsafe(nowIso),
                resolvedAt: null,
              },
            },
          };

          yield* Effect.gen(function* () {
            yield* runMncodeMigrations();
            const store = yield* BotStore.BotStore;
            const bots = yield* BotService.BotService;
            const router = yield* BotEventRouter.BotEventRouter;

            const bot = yield* bots.create({ name: "Watcher", rolePrompt: "Watches." });
            yield* store.linkThread({
              threadId: botThread,
              botId: bot.id,
              kind: "managed",
              parentThreadId: null,
              createdAt: nowIso,
            });

            // Confirm no cursor row exists yet before first boot.
            assert.isNull(yield* store.findRouterCursor(BotEventRouter.BOT_ROUTER_CURSOR_KEY));

            yield* router.start();
            // Let forked stream fiber drain the iterable.
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            assert.deepEqual(observedAfterSequences, [42]);
            assert.equal(yield* store.getRouterCursor(BotEventRouter.BOT_ROUTER_CURSOR_KEY), 43);
            const items = yield* store.listInboxItems({ botId: bot.id });
            assert.equal(items.length, 1);
            assert.equal(items[0]?.runtimeRequestId, "req-live-43");
          }).pipe(
            Effect.provide(
              makeTestLayer({
                stateDir: tmpDir,
                orchestratorEvents: {
                  latestSequence: 42,
                  storedEvents: [historicalEvent, liveEvent],
                  onStreamAfterSequence: (after) => observedAfterSequences.push(after),
                },
              }),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
