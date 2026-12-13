import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerTestDatabase));

const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerEmptyInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
  getInstance: () => Effect.undefined,
});
const makeLayerTest = <E>(
  ingestorEventSink: Layer.Layer<EventSink.EventSinkV2, E>,
  instances = layerEmptyInstances,
) =>
  Layer.mergeAll(
    instances,
    layerTestDatabase,
    layerTestStores,
    layerTestEventSink,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
    ThreadCommandExecutor.layer,
    layerGit,
    ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          instances,
          layerTestStores,
          ingestorEventSink,
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          ThreadCommandExecutor.layer,
          layerGit,
        ),
      ),
    ),
  );
const layerTest = makeLayerTest(layerTestEventSink);

// EventSink reports a lock that outlasted busy_timeout at BEGIN IMMEDIATE this way.

/** The ingestor's next sink writes of `events` fail with `errors`, in order; the rest go through. */

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

function threadCreatedEvent(
  now: DateTime.Utc,
): Effect.Effect<
  OrchestrationV2DomainEvent,
  IdAllocator.IdAllocatorV2Error,
  IdAllocator.IdAllocatorV2
> {
  return Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({
      fixtureName: "provider-event-ingestor",
    });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: "provider-event-ingestor",
      projectId,
    });
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: "Provider event ingestor",
      providerInstanceId: modelSelection.instanceId,
      modelSelection: modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      branchPullRequest: null,
      activeOrderKey: null,
      activeProviderThreadId: providerThreadId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    };
  });
}

const layer = it.layer(layerTest);

layer("ProviderEventIngestorV2", (it) => {
  it.effect("reconciles a recovered background command with its original native identity", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const allocator = yield* IdAllocator.IdAllocatorV2;
      const created = yield* threadCreatedEvent(now);
      const driver = ProviderDriverKind.make("opencode");
      const providerSessionId = yield* allocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: created.threadId,
      });
      const command = {
        id: TurnItemId.make("original-shell-call"),
        threadId: created.threadId,
        runId: RunId.make("original-shell-run"),
        nodeId: NodeId.make("original-shell-node"),
        providerThreadId: ProviderThreadId.make("shell-session"),
        providerTurnId: ProviderTurnId.make("original-shell-turn"),
        nativeItemRef: { driver, nativeId: "sh_background", strength: "strong" as const },
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: "Background shell",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution" as const,
        input: "sleep 600",
      } satisfies OrchestrationV2TurnItem;
      const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: created.threadId,
          event,
        });
      yield* sink.write({ events: [created] });
      yield* ingest({ type: "turn_item.updated", driver, turnItem: command });
      for (const status of ["running", "completed"] as const) {
        yield* ingest({
          type: "turn_item.updated",
          driver,
          sessionScoped: true,
          turnItem: {
            ...command,
            id: TurnItemId.make("recovered-shell-id"),
            runId: null,
            nodeId: null,
            providerTurnId: null,
            ordinal: 0,
            status,
            completedAt: status === "completed" ? now : null,
            output: "retained output",
          },
        });
      }
      const { turnItems } = yield* projections.getThreadRecords(created.threadId, ["turnItems"]);
      assert.lengthOf(turnItems, 1);
      assert.deepEqual(turnItems[0], {
        ...command,
        status: "completed",
        completedAt: now,
        output: "retained output",
      });
    }),
  );

  it.effect("hides a withdrawn steer and keeps it out of later steer updates", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: threadEvent.threadId,
      });
      const runId = RunId.make("run:steer-withdrawn");
      const item = (id: string, ordinal: number): OrchestrationV2TurnItem => ({
        id: idAllocator.derive.userTurnItem({ messageId: MessageId.make(id) }),
        threadId: threadEvent.threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(id),
        inputIntent: ordinal === 1 ? "turn_start" : "steer",
        text: id,
        attachments: [],
      });
      const prompt = item("message:prompt", 1);
      const steer = item("message:steer-withdrawn", 2);
      yield* eventSink.write({ events: [threadEvent] });
      const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: modelSelection.instanceId,
          threadId: threadEvent.threadId,
          event,
        });
      const steerUpdated = (status: "pending" | "completed" | "withdrawn") =>
        ingest({
          type: "steer.updated",
          driver: CODEX_DRIVER,
          threadId: threadEvent.threadId,
          runId,
          messageId: steer.type === "user_message" ? steer.messageId : MessageId.make(""),
          status,
        });
      yield* ingest({ type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: prompt });
      yield* ingest({ type: "turn_item.updated", driver: CODEX_DRIVER, turnItem: steer });
      yield* steerUpdated("pending");
      yield* steerUpdated("withdrawn");
      yield* steerUpdated("completed");
      assert.deepInclude(
        yield* projectionStore.getTurnItem({ threadId: steer.threadId, itemId: steer.id }),
        { status: "cancelled", withdrawn: true },
      );
      const full = yield* projectionStore.getThreadSnapshot(steer.threadId);
      const window = yield* projectionStore.getThreadSnapshotWindow(steer.threadId, {
        rowLimit: 10,
      });
      for (const { projection } of [full, window]) {
        assert.deepEqual(
          projection.visibleTurnItems.map((row) => row.sourceItemId),
          [prompt.id],
        );
      }
    }),
  );
});

// Neither guard matches a stored run, so a guarded write correctly commits nothing.
