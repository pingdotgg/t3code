import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor reference steer updates", () => {
  it.effect(
    "does not reopen a reference steer acknowledged between normalize and commit, while still moving a pending one",
    () => {
      let beforeWrite: Effect.Effect<void> | undefined;
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const git = GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-steer-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const rawEventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const hookedEventSink = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...sink,
            write: (input) =>
              Effect.suspend(() => {
                const hook = beforeWrite;
                beforeWrite = undefined;
                return hook === undefined
                  ? sink.write(input)
                  : hook.pipe(Effect.andThen(sink.write(input)));
              }),
          });
        }),
      ).pipe(Layer.provide(rawEventSink));
      const testLayer = ProviderEventIngestor.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            database,
            stores,
            hookedEventSink,
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            ProviderInstanceRegistry.layerEmpty,
          ).pipe(Layer.provideMerge(git)),
        ),
      );

      return Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const driver = ProviderDriverKind.make("codex");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.000Z");
        const completedAt = DateTime.makeUnsafe("2026-03-01T10:00:01.000Z");

        const seedSteer = (messageId: MessageId) =>
          Effect.gen(function* () {
            const itemId = idAllocator.derive.userTurnItem({ messageId });
            const item: OrchestrationV2TurnItem = {
              type: "user_message",
              createdBy: "agent",
              creationSource: "mcp",
              id: itemId,
              threadId,
              runId: originRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "pending",
              title: null,
              messageId,
              inputIntent: "steer",
              reference: true,
              text: "Read this steer",
              attachments: [],
              startedAt,
              completedAt: null,
              updatedAt: startedAt,
            };
            const reply: OrchestrationV2TurnItem = {
              type: "assistant_message",
              id: TurnItemId.make(`item:reply:${messageId}`),
              threadId,
              runId: originRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              messageId: MessageId.make(`reply:${messageId}`),
              text: "Working",
              streaming: false,
              startedAt,
              completedAt: startedAt,
              updatedAt: startedAt,
            };
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "turn-item.updated",
                  threadId,
                  runId: originRunId,
                  occurredAt: startedAt,
                  payload: item,
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId }),
                  type: "turn-item.updated",
                  threadId,
                  runId: originRunId,
                  occurredAt: startedAt,
                  payload: reply,
                },
              ],
            });
            const stored = yield* projections.getTurnItem({ threadId, itemId });
            assert(stored?.type === "user_message");
            return { itemId, stored };
          });

        // 1. A still-pending reference steer legitimately moves to prompt start.
        const pendingMessageId = MessageId.make("steer:pending-move");
        const pendingSeed = yield* seedSteer(pendingMessageId);
        const movedEvents = yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make("provider-session:ingest-steer"),
          providerInstanceId: instanceId,
          threadId,
          runId: originRunId,
          event: {
            type: "steer.updated",
            driver,
            threadId,
            runId: originRunId,
            messageId: pendingMessageId,
            status: "pending",
            atPromptStart: true,
          },
        });
        assert.equal(movedEvents.length, 1);
        const moved = yield* projections.getTurnItem({ threadId, itemId: pendingSeed.itemId });
        assert.equal(moved?.status, "pending");
        assert.isAbove(moved?.ordinal ?? -1, pendingSeed.stored.ordinal);

        // 2. If notification.delivery.accept completes the steer between normalize and write
        //    (even when keepLaterEnd is also set), the stale pending event must not reopen it.
        for (const [slug, keepLaterEnd] of [
          ["direct", false],
          ["delayed", true],
        ] as const) {
          const messageId = MessageId.make(`steer:acked-race:${slug}`);
          const seeded = yield* seedSteer(messageId);
          const ackEventId = yield* idAllocator.allocate.event({ threadId });
          beforeWrite = eventSink
            .write({
              events: [
                {
                  id: ackEventId,
                  type: "turn-item.updated",
                  threadId,
                  runId: originRunId,
                  occurredAt: completedAt,
                  payload: {
                    ...seeded.stored,
                    status: "completed",
                    completedAt,
                    updatedAt: completedAt,
                  },
                },
              ],
            })
            .pipe(Effect.asVoid, Effect.orDie);
          const stored = yield* ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-steer"),
            providerInstanceId: instanceId,
            threadId,
            runId: originRunId,
            ...(keepLaterEnd ? { keepLaterEnd: true } : {}),
            event: {
              type: "steer.updated",
              driver,
              threadId,
              runId: originRunId,
              messageId,
              status: "pending",
              atPromptStart: true,
            },
          });
          assert.deepEqual(stored, []);
          const finalItem = yield* projections.getTurnItem({ threadId, itemId: seeded.itemId });
          assert.equal(finalItem?.status, "completed");
          assert.equal(finalItem?.ordinal, seeded.stored.ordinal);
        }
      }).pipe(Effect.provide(testLayer));
    },
  );
});
