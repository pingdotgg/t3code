import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeManagedMcpConfig } from "../fork/claudeMcpWall.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as WorkflowThreads from "./WorkflowThreads.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

let ordinal = 0;
const turn = (over: Partial<OrchestrationV2ProviderTurn>): OrchestrationV2ProviderTurn => {
  ordinal += 1;
  return {
    id: ProviderTurnId.make(`turn-${ordinal}`),
    providerThreadId: ProviderThreadId.make("provider-thread"),
    nodeId: NodeId.make("node"),
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal,
    status: "completed",
    startedAt: null,
    completedAt: null,
    ...over,
  };
};
const used = (
  inputTokens: number,
  outputTokens: number,
  more: Partial<NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>> = {},
) =>
  ({
    usageScope: "main_agent",
    hasSubagents: false,
    usageStatus: "complete",
    inputTokens,
    outputTokens,
    ...more,
  }) as NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>;
// A dollar a token for "priced", nothing listed for the rest.
const price = (model: string, totals: { readonly uncachedInputTokens: number }) =>
  Effect.succeed(model === "priced" ? totals.uncachedInputTokens : null);

it.effect(
  "adds up a thread's turns, prices each by its own model, and counts what nothing prices",
  () =>
    Effect.gen(function* () {
      const usage = yield* WorkflowThreads.sumUsage(
        [
          // Input counts its cache reads and writes; only the rest is priced as input.
          turn({
            model: "priced",
            turnTokenUsage: used(1000, 50, { cachedInputTokens: 200, cacheCreationTokens: 100 }),
          }),
          // The model's only report is the usage's own; one the table lacks leaves its tokens unpriced.
          turn({ turnTokenUsage: used(400, 20, { models: ["unlisted"] }) }),
          // Two models and no root one: no single rate fits.
          turn({ turnTokenUsage: used(10, 1, { models: ["priced", "other"] }) }),
          // Subagents' tokens come with no model.
          turn({
            model: "priced",
            turnTokenUsage: used(5, 2, { otherUsage: { inputTokens: 80, outputTokens: 7 } }),
          }),
          // A local command's counters aren't model work.
          turn({ model: "priced", turnTokenUsage: used(9_999, 9_999, { localCommand: true }) }),
          turn({
            model: "priced",
            turnTokenUsage: {
              usageScope: "main_agent",
              hasSubagents: false,
              usageStatus: "partial",
              outputTokens: 3,
            },
          }),
          turn({ status: "running" }),
        ],
        price,
      );
      assert.deepStrictEqual(usage, {
        turns: 7,
        inputTokens: 700 + 400 + 10 + 5 + 80,
        cachedInputTokens: 200,
        cacheCreationTokens: 100,
        outputTokens: 50 + 20 + 1 + 2 + 7 + 3,
        reasoningTokens: 0,
        incompleteTurns: 2,
        costUsd: null,
        pricedUsd: 700 + 5,
        unpricedTokens: 420 + 11 + 87,
      });
    }),
);

it.effect(
  "never reads usage it couldn't see or price as $0, and keeps what it could price apart",
  () =>
    Effect.gen(function* () {
      const seen = turn({ model: "priced", turnTokenUsage: used(30, 1) });
      const unseen = yield* WorkflowThreads.sumUsage(
        [
          turn({
            model: "priced",
            turnTokenUsage: {
              usageScope: "main_agent",
              hasSubagents: false,
              usageStatus: "unavailable",
            },
          }),
          turn({ model: "priced" }),
        ],
        price,
      );
      assert.include(unseen, { incompleteTurns: 2, costUsd: null, pricedUsd: 0 });
      const partly = yield* WorkflowThreads.sumUsage(
        [seen, turn({ model: "priced", turnTokenUsage: used(12, 1, { usageStatus: "partial" }) })],
        price,
      );
      assert.include(partly, { incompleteTurns: 1, costUsd: null, pricedUsd: 42 });
      const unpriced = yield* WorkflowThreads.sumUsage(
        [seen, turn({ model: "unlisted", turnTokenUsage: used(5, 1) })],
        price,
      );
      assert.include(unpriced, { incompleteTurns: 0, costUsd: null, pricedUsd: 30 });
      const whole = yield* WorkflowThreads.sumUsage([seen], price);
      assert.include(whole, { costUsd: 30, pricedUsd: 30 });
    }),
);

it.effect(
  "counts a turn that ended without a token of model work, as when its agent couldn't sign in, as $0, known",
  () =>
    Effect.gen(function* () {
      // As Claude Code records a turn the API refused (an invalid key), here and on inv2a: failed, no model, every
      // count 0, "partial", and its provider thread still pending, as no native session was ever established.
      const ids = yield* IdAllocator.IdAllocatorV2.pipe(
        Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      );
      const pendingThread = ids.derive.providerThread({
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeThreadId: "pending:run:thread:workflow:abc:ordinal:1",
      });
      const refused = turn({
        status: "failed",
        providerThreadId: pendingThread,
        turnTokenUsage: {
          usageScope: "main_agent",
          hasSubagents: false,
          usageStatus: "partial",
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        },
      });
      const alone = yield* WorkflowThreads.sumUsage([refused], price);
      assert.include(alone, { incompleteTurns: 0, costUsd: 0, pricedUsd: 0, unpricedTokens: 0 });
      const after = yield* WorkflowThreads.sumUsage(
        [turn({ model: "priced", turnTokenUsage: used(30, 1) }), refused],
        price,
      );
      assert.include(after, { incompleteTurns: 0, costUsd: 30 });
      // Still running, it may yet spend; with no report at all, nothing says it didn't: both stay unknown.
      const running = yield* WorkflowThreads.sumUsage([{ ...refused, status: "running" }], price);
      assert.include(running, { incompleteTurns: 1, costUsd: null });
      const unreported = yield* WorkflowThreads.sumUsage([turn({ status: "failed" })], price);
      assert.include(unreported, { incompleteTurns: 1, costUsd: null });
      // On a native session that was established, a turn that ran may have lost its usage: that stays unknown too.
      const ranThenLost = yield* WorkflowThreads.sumUsage(
        [
          {
            ...refused,
            providerThreadId: ids.derive.providerThread({
              driver: ProviderDriverKind.make("claudeAgent"),
              nativeThreadId: "aa730fec-0bdb-40eb-a79b-151e1b012794",
            }),
          },
        ],
        price,
      );
      assert.include(ranThenLost, { incompleteTurns: 1, costUsd: null });
      // A turn that completed did its work: one reporting "partial" zeros may be an adapter that lost its counts, so it
      // stays unknown rather than slipping past the caps as free.
      const completedZeros = yield* WorkflowThreads.sumUsage(
        [{ ...refused, status: "completed" }],
        price,
      );
      assert.include(completedZeros, { incompleteTurns: 1, costUsd: null });
    }),
);

it.effect("reads a thread's turns through the server, and says so when it can't", () =>
  Effect.gen(function* () {
    const service = yield* WorkflowThreads.make;
    const usage = yield* service.usage("thread-1");
    assert.strictEqual(usage.costUsd, 2);
    const missing = yield* Effect.flip(service.usage("gone"));
    assert.include(missing.reason, "The thread can't be read");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: (threadId: string) =>
            threadId === "thread-1"
              ? Effect.succeed({
                  providerTurns: [turn({ model: "priced", turnTokenUsage: used(2, 1) })],
                } as never)
              : Effect.fail(new Error("no such thread") as never),
        }),
        Layer.mock(UsageService.UsageService)({
          priceTokens: ({ model, totals }) =>
            Effect.succeed(model === "priced" ? totals.uncachedInputTokens : null),
        }),
        Layer.mock(EventSink.EventSinkV2)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect(
  "posts run-less user and assistant messages idempotently via EventSink without starting turns",
  () =>
    Effect.gen(function* () {
      const written: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
      const storedMessageIds = new Set<string>();
      const service = yield* WorkflowThreads.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId: string) =>
                Effect.succeed(
                  threadId === "room-1"
                    ? ({ id: threadId, deletedAt: null } as never)
                    : threadId === "deleted-room"
                      ? ({ id: threadId, deletedAt: "2026-12-09T00:00:00.000Z" } as never)
                      : null,
                ),
              getMessagesById: (_threadId, ids) =>
                Effect.succeed(
                  new Map(
                    ids.filter((id) => storedMessageIds.has(id)).map((id) => [id, { id } as never]),
                  ),
                ),
            }),
            Layer.mock(UsageService.UsageService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getNextTurnItemOrdinal: () => Effect.succeed(written.length + 1),
              getMessagesById: (_threadId, ids) =>
                Effect.succeed(
                  new Map(
                    ids.filter((id) => storedMessageIds.has(id)).map((id) => [id, { id } as never]),
                  ),
                ),
            }),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              write: (input) =>
                Effect.gen(function* () {
                  if (input.onlyIf !== undefined && !(yield* input.onlyIf)) {
                    return [];
                  }
                  written.push(input.events);
                  for (const event of input.events) {
                    if (event.type === "message.updated") storedMessageIds.add(event.payload.id);
                  }
                  return [];
                }),
            }),
            NodeCrypto.layer,
          ),
        ),
      );

      yield* service.post({
        threadId: "room-1",
        key: "room-run-1/owner",
        text: "@docs check setup",
        role: "user",
      });
      // Re-posting the same key is a no-op (deterministic idempotency on retry).
      yield* service.post({
        threadId: "room-1",
        key: "room-run-1/owner",
        text: "@docs check setup",
        role: "user",
      });
      yield* service.post({
        threadId: "room-1",
        key: "bot-run-1/report",
        text: "[bot report] @docs: Looks good. · /workflows?run=bot-run-1",
        role: "assistant",
      });

      assert.strictEqual(written.length, 2);
      const [ownerBatch, reportBatch] = written;
      assert.strictEqual(ownerBatch?.[0]?.type, "message.updated");
      assert.strictEqual(ownerBatch?.[1]?.type, "turn-item.updated");
      if (ownerBatch?.[0]?.type === "message.updated") {
        assert.strictEqual(ownerBatch[0].payload.role, "user");
        assert.strictEqual(ownerBatch[0].payload.createdBy, "user");
        assert.strictEqual(ownerBatch[0].payload.runId, null);
        assert.strictEqual(ownerBatch[0].payload.text, "@docs check setup");
      }
      if (ownerBatch?.[1]?.type === "turn-item.updated") {
        assert.strictEqual(ownerBatch[1].payload.type, "user_message");
        assert.strictEqual(ownerBatch[1].payload.runId, null);
      }
      if (reportBatch?.[0]?.type === "message.updated") {
        assert.strictEqual(reportBatch[0].payload.role, "assistant");
        assert.strictEqual(reportBatch[0].payload.createdBy, "agent");
        assert.strictEqual(reportBatch[0].payload.runId, null);
        assert.include(reportBatch[0].payload.text, "[bot report] @docs:");
      }
      if (reportBatch?.[1]?.type === "turn-item.updated") {
        assert.strictEqual(reportBatch[1].payload.type, "assistant_message");
        assert.strictEqual(reportBatch[1].payload.runId, null);
      }

      const missing = yield* Effect.flip(
        service.post({ threadId: "gone", key: "k", text: "hi", role: "assistant" }),
      );
      assert.include(missing.reason, "no longer exists");
      const deleted = yield* Effect.flip(
        service.post({ threadId: "deleted-room", key: "k", text: "hi", role: "assistant" }),
      );
      assert.include(deleted.reason, "no longer exists");
      const blank = yield* Effect.flip(
        service.post({ threadId: "room-1", key: "k", text: "   ", role: "assistant" }),
      );
      assert.include(blank.reason, "empty");
    }),
);

it.effect(
  "allocates sequential turn-item ordinals across multiple posts against real EventSink/ProjectionStore and surfaces onlyIf read errors",
  () =>
    Effect.gen(function* () {
      const database = SqlitePersistence.layerMemory;
      const eventStore = EventStore.layer.pipe(Layer.provideMerge(database));
      const projectionStore = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(database),
      );
      const positionStore = TurnItemPositionStore.layer.pipe(Layer.provideMerge(database));
      const stores = Layer.mergeAll(database, eventStore, projectionStore, positionStore);
      const sinkLayer = EventSink.layer.pipe(Layer.provideMerge(stores));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("bot-room:real-sink");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const thread: OrchestrationV2AppThread = {
          id: threadId,
          projectId: ProjectId.make("proj-real"),
          title: "Room",
          providerInstanceId: instanceId,
          modelSelection: {
            instanceId,
            model: "claude-sonnet-4-5",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            rootThreadId: threadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          forkedFrom: null,
          createdBy: "system",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("seed-room-thread"),
              type: "thread.created",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: thread,
            },
          ],
        });

        let failGetMessages = false;
        let failProjectionGetMessages = false;
        let insideEventSinkWrite = false;
        const observedOrdinals: Array<number> = [];
        const observingProjection = ProjectionStore.ProjectionStoreV2.of({
          ...projection,
          getMessagesById: (id, ids) =>
            Effect.suspend(() =>
              failProjectionGetMessages
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: id,
                      cause: "projection read failed inside onlyIf",
                    }) as never,
                  )
                : projection.getMessagesById(id, ids),
            ),
        });
        const observingSink = EventSink.EventSinkV2.of({
          ...sink,
          write: (input) => {
            for (const event of input.events) {
              if (event.type === "turn-item.updated") observedOrdinals.push(event.payload.ordinal);
            }
            return Effect.acquireUseRelease(
              Effect.sync(() => {
                insideEventSinkWrite = true;
              }),
              () => sink.write(input),
              () =>
                Effect.sync(() => {
                  insideEventSinkWrite = false;
                }),
            );
          },
        });
        const service = yield* WorkflowThreads.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: (id) =>
                  projection
                    .getThreadShell(id)
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
                      ),
                    ),
                getMessagesById: (id, ids) =>
                  Effect.suspend(() =>
                    insideEventSinkWrite
                      ? Effect.fail(
                          new Orchestrator.OrchestratorProjectionError({
                            threadId: id,
                            cause:
                              "deadlock: threads.getMessagesById called inside eventSink.write",
                          }),
                        )
                      : failGetMessages
                        ? Effect.fail(
                            new Orchestrator.OrchestratorProjectionError({
                              threadId: id,
                              cause: "sqlite busy",
                            }),
                          )
                        : projection.getMessagesById(id, ids).pipe(
                            Effect.mapError(
                              (cause) =>
                                new Orchestrator.OrchestratorProjectionError({
                                  threadId: id,
                                  cause,
                                }),
                            ),
                          ),
                  ),
              }),
              Layer.mock(UsageService.UsageService)({}),
              Layer.succeed(EventSink.EventSinkV2, observingSink),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, observingProjection),
              Layer.succeed(TurnItemPositionStore.TurnItemPositionStoreV2, positions),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    instanceId: ProviderInstanceId.make("managed-inv"),
                  } as never,
                  {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    instanceId: ProviderInstanceId.make("local-inv"),
                  } as never,
                ]),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  providerInstances: {
                    [ProviderInstanceId.make("managed-inv")]: {
                      driver: ProviderDriverKind.make("acpRegistry"),
                      config: { source: "registry", agentId: "invincible-agent" },
                    },
                    [ProviderInstanceId.make("local-inv")]: {
                      driver: ProviderDriverKind.make("acpRegistry"),
                      config: { source: "local", agentId: "invincible-agent" },
                    },
                  },
                }),
              }),
              NodeCrypto.layer,
            ),
          ),
        );

        yield* service.post({
          threadId,
          key: "msg-1",
          text: "@docs check setup",
          role: "user",
        });
        yield* service.post({
          threadId,
          key: "msg-1",
          text: "@docs check setup",
          role: "user",
        });
        yield* service.post({
          threadId,
          key: "msg-2",
          text: "[bot report] @docs: First report.",
          role: "assistant",
        });
        yield* service.post({
          threadId,
          key: "msg-3",
          text: "[bot report] @docs: Second report.",
          role: "assistant",
        });

        const records = yield* projection.getThreadRecords(threadId, ["messages", "turnItems"]);
        assert.strictEqual(records.messages.length, 3);
        assert.deepStrictEqual(
          records.turnItems.map((item) => item.ordinal),
          [1, 2, 3],
        );
        // Duplicate msg-1 fast-pathed before EventSink.write; unique posts allocated sequential ordinals.
        assert.deepStrictEqual(observedOrdinals, [1, 2, 3]);

        // Pre-check read error fails with WorkflowThreadError rather than swallowing the post.
        failGetMessages = true;
        const precheckFailed = yield* Effect.flip(
          service.post({
            threadId,
            key: "msg-4",
            text: "[bot report] @docs: Must not swallow pre-check failure.",
            role: "assistant",
          }),
        );
        assert.include(precheckFailed.reason, "Could not verify thread post state");
        assert.include(precheckFailed.reason, "Failed to load orchestration projection");

        // An onlyIf read error inside EventSink.write (via ProjectionStoreV2) must also fail with WorkflowThreadError.
        failGetMessages = false;
        failProjectionGetMessages = true;
        const readFailed = yield* Effect.flip(
          service.post({
            threadId,
            key: "msg-4",
            text: "[bot report] @docs: Must not swallow failure.",
            role: "assistant",
          }),
        );
        assert.include(readFailed.reason, "Could not verify thread post state");
        failProjectionGetMessages = false;

        // Posting to a thread that already has a completed run appends after its run-band items (1_000_001 -> 1_000_002).
        const keeperThreadId = ThreadId.make("bot-room:keeper-thread");
        const runId = RunId.make("run-keeper-1");
        yield* sink.write({
          events: [
            {
              id: EventId.make("seed-keeper-thread"),
              type: "thread.created",
              threadId: keeperThreadId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...thread,
                id: keeperThreadId,
                lineage: {
                  rootThreadId: keeperThreadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
              },
            },
            {
              id: EventId.make("seed-keeper-run"),
              type: "run.created",
              threadId: keeperThreadId,
              runId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId: keeperThreadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection: thread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("keeper-open-user"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                queuePosition: null,
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              } satisfies OrchestrationV2Run,
            },
            {
              id: EventId.make("seed-keeper-item"),
              type: "turn-item.updated",
              threadId: keeperThreadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("keeper-open-item"),
                threadId: keeperThreadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1_000_001,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("keeper-open-msg"),
                text: "Room is open.",
                streaming: false,
              },
            },
          ],
        });
        yield* service.post({
          threadId: keeperThreadId,
          key: "keeper-post-1",
          text: "@docs check setup · /workflows?run=room-1",
          role: "user",
        });
        const keeperRecords = yield* projection.getThreadRecords(keeperThreadId, ["turnItems"]);
        assert.deepStrictEqual(
          keeperRecords.turnItems.map((item) => item.ordinal),
          [1_000_001, 1_000_002],
        );

        // provider() resolves managed acpRegistry agentId while treating local commands as unmanaged.
        const providerOn = (instanceId: string, managedMcpConfig: boolean) =>
          service
            .provider(instanceId)
            .pipe(Effect.provideService(ClaudeManagedMcpConfig, () => managedMcpConfig));
        assert.deepStrictEqual(yield* providerOn("managed-inv", false), {
          driver: "acpRegistry",
          acpAgentId: "invincible-agent",
          managedMcpConfig: false,
        });
        assert.deepStrictEqual(yield* providerOn("local-inv", false), {
          driver: "acpRegistry",
          acpAgentId: null,
          managedMcpConfig: false,
        });
        // It carries this server's host fact on administrator-managed Claude MCP config, which enforcesTools reads.
        assert.strictEqual((yield* providerOn("managed-inv", true))?.managedMcpConfig, true);
        assert.strictEqual(yield* service.provider("missing"), null);
      }).pipe(Effect.provide(sinkLayer));
    }),
);
