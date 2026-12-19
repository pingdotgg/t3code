import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ApprovalReasonReactor from "./ApprovalReasonReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

type TurnItemUnchangedInput = Parameters<
  EventSink.EventSinkV2["Service"]["writeIfTurnItemUnchanged"]
>[0];

const MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const makeHarness = Effect.fn("makeApprovalReasonReactorHarness")(function* (options: {
  readonly generateApprovalReason: TextGeneration.TextGeneration["Service"]["generateApprovalReason"];
  readonly beforeWrite?: (
    input: TurnItemUnchangedInput,
    sink: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<void, EventSink.EventSinkV2Error>;
}) {
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const writes = yield* Queue.unbounded<{
    readonly committed: boolean;
    readonly input: TurnItemUnchangedInput;
  }>();

  const layerSql = Sqlite.layerMemory;
  const layerProjectionStoreBase = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerSql),
  );
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerSql));
  const layerEventStore = EventStore.layer.pipe(Layer.provide(layerSql));
  const layerRealSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSql, layerEventStore, layerProjectionStoreBase)),
  );

  const layerWrappedSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      writeIfTurnItemUnchanged: Effect.fn("TestEventSink.writeIfTurnItemUnchanged")(function* (
        input: TurnItemUnchangedInput,
      ) {
        if (options.beforeWrite !== undefined) {
          yield* options.beforeWrite(input, sink);
        }
        const result = yield* sink.writeIfTurnItemUnchanged(input);
        yield* Queue.offer(writes, { committed: result.committed, input });
        return result;
      }),
    })),
  ).pipe(Layer.provide(layerRealSink));

  const orchestratorStub: Orchestrator.OrchestratorV2["Service"] = {
    resumeQueuedRuns: Effect.die("unused"),
    recoverDelegatedTasks: Effect.die("unused"),
    recoverDelegatedTask: () => Effect.die("unused"),
    cancelDelegatedTask: () => Effect.die("unused"),
    delegatedTaskResultPending: () => Effect.die("unused"),
    interruptRunFollowingRestart: () => Effect.die("unused"),
    restartContinuationPending: () => Effect.die("unused"),
    awaitRestartContinuation: () => Effect.die("unused"),
    dispatch: () => Effect.die("unused"),
    autoArmLimitRecovery: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    searchThread: () => Effect.die("unused"),
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("unused"),
    getMessageCount: () => Effect.die("unused"),
    getRunCount: () => Effect.die("unused"),
    getMessagesById: () => Effect.die("unused"),
    getTranscriptByteFloor: () => Effect.die("unused"),
    getTurnItem: () => Effect.die("unused"),
    getThreadRecords: () => Effect.die("unused"),
    getWorkspaceMoveBlocker: () => Effect.die("unused"),
    hasUnsettledCheckpointCapture: () => Effect.die("unused"),
    hasUnreadSteer: () => Effect.die("unused"),
    awaitActiveSteerDelivery: () => Effect.die("unused"),
    listAppOwnedChildThreadIds: () => Effect.die("unused"),
    findAppOwnedTaskThreadId: () => Effect.die("unused"),
    getThreadProjection: () => Effect.die("unused"),
    getCheckpointContext: () => Effect.die("unused"),
    getThreadSnapshot: () => Effect.die("unused"),
    getThreadSnapshotWindow: () => Effect.die("unused"),
    getPullRequestSnapshot: () => Effect.die("unused"),
    getAgentAwarenessSnapshot: () => Effect.die("unused"),
    getShellSnapshot: () => Effect.die("unused"),
    listActiveSubagentThreadIds: () => Effect.die("unused"),
    countThreads: () => Effect.die("unused"),
    listActiveShellIndex: () => Effect.die("unused"),
    listActiveThreads: () => Effect.die("unused"),
    listOlderSettledThreads: () => Effect.die("unused"),
    readShellSnapshot: () => Effect.die("unused"),
    getThreadShell: () => Effect.die("unused"),
    findGuestShareThreadId: () => Effect.die("unused"),
    getThreadLinkMetadata: () => Effect.die("unused"),
    getThreadTitles: () => Effect.die("unused"),
    getThreadEventSequence: () => Effect.die("unused"),
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: Stream.fromQueue(domainEvents),
    streamDomainEventsFrom: () => Stream.empty,
  };

  const layerDeps = Layer.mergeAll(
    layerWrappedSink,
    layerProjectionStoreBase,
    layerProjectStore,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    ServerSettings.layerTest(),
    Layer.succeed(Orchestrator.OrchestratorV2, orchestratorStub),
    Layer.succeed(
      TextGeneration.TextGeneration,
      TextGeneration.TextGeneration.of({
        ...TextGenerationOperations.fromRunner("Test", (request) =>
          Effect.fail(
            new TextGenerationError({
              operation: request.operation,
              detail: `Test runner does not handle ${request.operation}.`,
            }),
          ),
        ),
        generateApprovalReason: options.generateApprovalReason,
      }),
    ),
    FileSystem.layerNoop({
      exists: () => Effect.succeed(false),
    }),
  );

  return {
    domainEvents,
    writes,
    layer: ApprovalReasonReactor.layer.pipe(Layer.provideMerge(layerDeps)),
  };
});

const seedApproval = Effect.fn("seedApproval")(function* (input: {
  readonly key: string;
  readonly prompt: string;
  readonly reason?: string;
  readonly threadTitle?: string;
  readonly withContext?: boolean;
}) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const projectId = ProjectId.make(`project:${input.key}`);
  const threadId = ThreadId.make(`thread:${input.key}`);
  const runId = RunId.make(`run:${input.key}`);
  const messageId = MessageId.make(`message:${input.key}`);
  const nodeId = NodeId.make(`node:${input.key}`);
  const itemId = TurnItemId.make(`item:${input.key}`);
  const requestId = RuntimeRequestId.make(`request:${input.key}`);

  yield* projects
    .apply({
      sequence: 0,
      eventId: EventId.make(`event:project:${input.key}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: nowIso,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: `Project ${input.key}`,
        workspaceRoot: `/workspace/${input.key}`,
        defaultModelSelection: MODEL_SELECTION,
        scripts: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    })
    .pipe(Effect.orDie);

  const contextEvents: Array<OrchestrationV2DomainEvent> = input.withContext
    ? [
        {
          id: EventId.make(`event:message:${input.key}:user`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Upgrade the database schema before restarting the staging server",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:run:${input.key}`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: PositiveInt.make(1),
            providerInstanceId: MODEL_SELECTION.instanceId,
            modelSelection: MODEL_SELECTION,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`event:turn-item:${input.key}:reasoning`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${input.key}:reasoning`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "reasoning",
            status: "completed",
            title: null,
            text: "Database schema mismatch requires applying pending Prisma migrations",
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:turn-item:${input.key}:cmd`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${input.key}:cmd`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "command_execution",
            input: "pnpm db:status",
            description: "Check migration status",
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ]
    : [];

  const approvalItem: ApprovalRequestTurnItem = {
    id: itemId,
    threadId,
    runId: input.withContext ? runId : null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.withContext ? 3 : 1,
    type: "approval_request",
    status: "waiting",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    requestId,
    requestKind: "command",
    prompt: input.prompt,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };

  const runtimeRequest: OrchestrationV2RuntimeRequest = {
    id: requestId,
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: {
      type: "live",
      providerSessionId: ProviderSessionId.make(`session:${input.key}`),
    },
    createdAt: now,
    resolvedAt: null,
  };

  const itemEvent: OrchestrationV2DomainEvent = {
    id: EventId.make(`event:turn-item:${input.key}:waiting`),
    type: "turn-item.updated",
    threadId,
    ...(input.withContext ? { runId } : {}),
    occurredAt: now,
    payload: approvalItem,
  };

  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:thread:${input.key}`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId,
          title: input.threadTitle ?? `Thread ${input.key}`,
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: MODEL_SELECTION.instanceId,
          modelSelection: MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastVisitedAt: null,
        },
      },
      ...contextEvents,
      {
        id: EventId.make(`event:runtime-request:${input.key}:pending`),
        type: "runtime-request.updated",
        threadId,
        runId,
        nodeId,
        occurredAt: now,
        payload: runtimeRequest,
      },
      itemEvent,
    ],
  });

  return {
    threadId,
    itemId,
    runtimeRequest,
    approvalItem,
    itemEvent,
  };
});

describe("ApprovalReasonReactor", () => {
  it.effect(
    "sets reasonGenerating, persists generated reason, clears reasonGenerating, and ignores self-emitted updates",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const harness = yield* makeHarness({
          generateApprovalReason: () => {
            calls += 1;
            return Effect.succeed({
              reason: "Applies pending database migrations before restarting the server.",
            });
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({ key: "basic", prompt: "pnpm db:migrate" });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

          const startWrite = yield* Queue.take(harness.writes);
          assert.isTrue(startWrite.committed);
          const startEvent = startWrite.input.events[0];
          assert.equal(startEvent?.type, "turn-item.updated");
          if (
            startEvent?.type === "turn-item.updated" &&
            startEvent.payload.type === "approval_request"
          ) {
            assert.isTrue(startEvent.payload.reasonGenerating);
          }

          const finalWrite = yield* Queue.take(harness.writes);
          yield* reactor.drain;
          assert.isTrue(finalWrite.committed);
          assert.equal(calls, 1);

          // Self-emitted turn-item.updated events must not trigger duplicate LLM calls.
          for (const event of [...startWrite.input.events, ...finalWrite.input.events]) {
            yield* Queue.offer(harness.domainEvents, event as OrchestrationV2DomainEvent);
          }
          yield* reactor.drain;
          assert.equal(calls, 1);
          assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.equal(
              persisted.reason,
              "Applies pending database migrations before restarting the server.",
            );
            assert.isUndefined(persisted.reasonGenerating);
            assert.equal(persisted.prompt, "pnpm db:migrate");
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("skips generation when the provider already supplied a reason", () =>
    Effect.gen(function* () {
      let calls = 0;
      const harness = yield* makeHarness({
        generateApprovalReason: () => {
          calls += 1;
          return Effect.succeed({ reason: "Should not overwrite provider reason" });
        },
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* reactor.start();

        const seeded = yield* seedApproval({
          key: "provider-reason",
          prompt: "pnpm db:migrate",
          reason: "Provider supplied explanation",
        });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);
        yield* reactor.drain;

        assert.equal(calls, 0);
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

        const persisted = yield* projections.getTurnItem({
          threadId: seeded.threadId,
          itemId: seeded.itemId,
        });
        assert.equal(persisted?.type, "approval_request");
        if (persisted?.type === "approval_request") {
          assert.equal(persisted.reason, "Provider supplied explanation");
          assert.isUndefined(persisted.reasonGenerating);
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("clears reasonGenerating when reason generation fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        generateApprovalReason: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateApprovalReason",
              detail: "Model request failed",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* reactor.start();

        const seeded = yield* seedApproval({ key: "failure", prompt: "pnpm db:migrate" });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

        const startWrite = yield* Queue.take(harness.writes);
        assert.isTrue(startWrite.committed);

        const clearWrite = yield* Queue.take(harness.writes);
        yield* reactor.drain;
        assert.isTrue(clearWrite.committed);

        const persisted = yield* projections.getTurnItem({
          threadId: seeded.threadId,
          itemId: seeded.itemId,
        });
        assert.equal(persisted?.type, "approval_request");
        if (persisted?.type === "approval_request") {
          assert.isUndefined(persisted.reason);
          assert.isUndefined(persisted.reasonGenerating);
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("forwards threadTitle and recent run context from ProjectionStore", () =>
    Effect.gen(function* () {
      const capturedInputs: Array<TextGeneration.ApprovalReasonGenerationInput> = [];
      const harness = yield* makeHarness({
        generateApprovalReason: (input) => {
          capturedInputs.push(input);
          return Effect.succeed({ reason: "Applies pending Prisma schema migrations." });
        },
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
        yield* reactor.start();

        const seeded = yield* seedApproval({
          key: "context",
          prompt: "pnpm db:migrate",
          threadTitle: "Staging schema upgrade",
          withContext: true,
        });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

        yield* Queue.take(harness.writes);
        yield* Queue.take(harness.writes);
        yield* reactor.drain;

        assert.equal(capturedInputs.length, 1);
        const input = capturedInputs[0]!;
        assert.equal(input.threadTitle, "Staging schema upgrade");
        assert.isDefined(input.recentContext);
        assert.isTrue(
          input.recentContext?.includes("Upgrade the database schema before restarting") ?? false,
        );
        assert.isTrue(input.recentContext?.includes("Agent reasoning:") ?? false);
        assert.isTrue(
          input.recentContext?.includes(
            "Previous command: Check migration status: pnpm db:status",
          ) ?? false,
        );
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("cancels in-flight generation when runtime-request.updated resolves the request", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<TextGeneration.ApprovalReasonGenerationResult>();

      const harness = yield* makeHarness({
        generateApprovalReason: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* reactor.start();

        const seeded = yield* seedApproval({ key: "cancel", prompt: "rm -rf /tmp" });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

        const startWrite = yield* Queue.take(harness.writes);
        assert.isTrue(startWrite.committed);
        yield* Deferred.await(started);

        const now = yield* DateTime.now;
        const resolvedEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("event:runtime-request:cancel:resolved"),
          type: "runtime-request.updated",
          threadId: seeded.threadId,
          occurredAt: now,
          payload: { ...seeded.runtimeRequest, status: "resolved", resolvedAt: now },
        };
        yield* sink.write({ events: [resolvedEvent] });
        yield* Queue.offer(harness.domainEvents, resolvedEvent);

        yield* Deferred.await(interrupted);
        yield* reactor.drain;
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

        const persisted = yield* projections.getTurnItem({
          threadId: seeded.threadId,
          itemId: seeded.itemId,
        });
        assert.equal(persisted?.type, "approval_request");
        if (persisted?.type === "approval_request") {
          assert.isUndefined(persisted.reason);
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "skips persisting an obsolete reason when the runtime request resolves before commit without a cancellation event",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<TextGeneration.ApprovalReasonGenerationResult>();

        const harness = yield* makeHarness({
          generateApprovalReason: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({
            key: "resolved-race",
            prompt: "docker system prune",
          });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

          const startWrite = yield* Queue.take(harness.writes);
          assert.isTrue(startWrite.committed);
          yield* Deferred.await(started);

          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:runtime-request:resolved-race:resolved"),
                type: "runtime-request.updated",
                threadId: seeded.threadId,
                occurredAt: now,
                payload: { ...seeded.runtimeRequest, status: "resolved", resolvedAt: now },
              },
            ],
          });

          yield* Deferred.succeed(gate, { reason: "Obsolete reason" });
          yield* reactor.drain;
          assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.isUndefined(persisted.reason);
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "cancels stale generation and reschedules when turn-item.updated refreshes fields",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const firstInterrupted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<TextGeneration.ApprovalReasonGenerationResult>();
        const prompts: Array<string> = [];

        const harness = yield* makeHarness({
          generateApprovalReason: (input) => {
            prompts.push(input.prompt ?? "");
            if (input.prompt === "git status") {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(firstGate)),
                Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
              );
            }
            return Effect.succeed({ reason: "Overwrites remote main branch history." });
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({ key: "refresh", prompt: "git status" });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

          yield* Queue.take(harness.writes);
          yield* Deferred.await(firstStarted);

          const now = yield* DateTime.now;
          const refreshedEvent: OrchestrationV2DomainEvent = {
            id: EventId.make("event:turn-item:refresh:updated"),
            type: "turn-item.updated",
            threadId: seeded.threadId,
            occurredAt: now,
            payload: {
              ...seeded.approvalItem,
              prompt: "git push --force origin main",
              updatedAt: now,
            },
          };
          yield* sink.write({ events: [refreshedEvent] });
          yield* Queue.offer(harness.domainEvents, refreshedEvent);

          yield* Deferred.await(firstInterrupted);
          const refreshStartWrite = yield* Queue.take(harness.writes);
          assert.isTrue(refreshStartWrite.committed);
          const refreshFinalWrite = yield* Queue.take(harness.writes);
          yield* reactor.drain;
          assert.isTrue(refreshFinalWrite.committed);
          assert.deepEqual(prompts, ["git status", "git push --force origin main"]);

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.equal(persisted.prompt, "git push --force origin main");
            assert.equal(persisted.reason, "Overwrites remote main branch history.");
            assert.isUndefined(persisted.reasonGenerating);
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "recovers from an eventSink.writeIfTurnItemUnchanged conflict and writes only the refreshed reason",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<TextGeneration.ApprovalReasonGenerationResult>();
        let injectedConflict = false;

        const harness = yield* makeHarness({
          generateApprovalReason: (input) => {
            if (input.prompt === "ls -la") {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(firstGate)),
              );
            }
            return Effect.succeed({ reason: "Grants world-writable permissions under /tmp/app." });
          },
          beforeWrite: Effect.fn("beforeWriteConflict")(function* (input, sink) {
            if (injectedConflict || input.expected.type !== "approval_request") return;
            const isFinalReasonWrite = input.events.some(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "approval_request" &&
                event.payload.reason !== undefined,
            );
            if (!isFinalReasonWrite) return;
            injectedConflict = true;
            const now = yield* DateTime.now;
            const { reasonGenerating: _omit, ...expectedBase } = input.expected;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:turn-item:cas:conflict"),
                  type: "turn-item.updated",
                  threadId: input.expected.threadId,
                  occurredAt: now,
                  payload: {
                    ...expectedBase,
                    prompt: "chmod -R 777 /tmp/app",
                    updatedAt: now,
                  },
                },
              ],
            });
          }),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalReasonReactor.ApprovalReasonReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({ key: "cas", prompt: "ls -la" });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

          const initialStartWrite = yield* Queue.take(harness.writes);
          assert.isTrue(initialStartWrite.committed);
          yield* Deferred.await(firstStarted);
          yield* Deferred.succeed(firstGate, { reason: "Lists directory contents." });

          const conflictedWrite = yield* Queue.take(harness.writes);
          assert.isFalse(conflictedWrite.committed);

          const retryStartWrite = yield* Queue.take(harness.writes);
          assert.isTrue(retryStartWrite.committed);

          const retryFinalWrite = yield* Queue.take(harness.writes);
          yield* reactor.drain;
          assert.isTrue(retryFinalWrite.committed);

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.equal(persisted.prompt, "chmod -R 777 /tmp/app");
            assert.equal(persisted.reason, "Grants world-writable permissions under /tmp/app.");
            assert.isUndefined(persisted.reasonGenerating);
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
