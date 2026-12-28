import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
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
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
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
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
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

const makeLayer = (
  instances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> = ProviderInstanceRegistry.layerEmpty,
) => {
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
        instances,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};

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
    }).pipe(Effect.provide(makeLayer())),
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
      }).pipe(Effect.provide(makeLayer())),
  );
});

describe("ProviderEventIngestor hub usage limits", () => {
  const hubOrigin = "http://127.0.0.1:8317";
  const resetAt = "2033-05-19T07:20:00.000Z";
  const observedAt = DateTime.makeUnsafe("2026-12-18T00:05:00.000Z");
  const driver = ProviderDriverKind.make("codex");

  // An instance whose requests go to a CLIProxyAPI hub, as its provider probe reports it.
  const layerHubInstance = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...registry,
        getInstance: () =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed({
                auth: { status: "authenticated", type: "apiKey", endpoint: hubOrigin },
              }),
            },
          } as unknown as ProviderInstance),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

  const layerHub = (unread: boolean) => {
    const checkedAt = "2026-12-18T00:00:00.000Z";
    const hubs = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "hub",
        origin: hubOrigin,
        checkedAt,
        accounts: [
          {
            id: "codex.json",
            driver,
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "session" as const,
                  label: "5h",
                  usedPercent: 100,
                  resetsAt: resetAt,
                },
              ],
            },
          },
        ],
      },
    ];
    return UsageLimitSources.layerResetFallback.pipe(
      Layer.provide(
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed(hubs),
            refresh: Effect.void,
            readOrigin: () => Effect.succeed(unread ? undefined : hubs),
            streamChanges: Stream.empty,
            consumeResetCredit: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  };

  // regression: #59429 a hub's stalled 429 is a usage limit, but #54372 only with fresh proof
  const reportedResetAt = "2033-11-11T18:38:00.000Z";
  it.effect.each([
    { name: "429 from a spent hub", rateLimited: true, expectedResetAt: resetAt },
    { name: "other failure on a spent hub" },
    { name: "429 from a spent hub that cannot be read again", rateLimited: true, unread: true },
    {
      name: "usage limit from a spent hub that cannot be read again",
      class: "usage_limit" as const,
      rateLimited: true,
      unread: true,
      expectedResetAt: resetAt,
    },
    {
      name: "usage limit with its own resetAt keeps it even when rateLimited",
      class: "usage_limit" as const,
      rateLimited: true,
      reportedResetAt,
      unread: true,
      expectedResetAt: reportedResetAt,
    },
  ])("classifies a failed turn by its hub's pool ($name)", (testCase) =>
    Effect.gen(function* () {
      yield* createThread;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const events = yield* ingestor.normalize({
        providerSessionId: ProviderSessionId.make("provider-session:hub-limit"),
        providerInstanceId: instanceId,
        threadId,
        runId: originRunId,
        observedAt,
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId: ProviderThreadId.make("provider-thread:hub-limit"),
          providerTurnId: ProviderTurnId.make("provider-turn:hub-limit"),
          runOrdinal: 1,
          failureItemOrdinal: 1,
          status: "failed",
          ...(testCase.rateLimited ? { rateLimited: true } : {}),
          failure: {
            class: testCase.class ?? "provider_error",
            code: "responseStreamDisconnected",
            message: "exceeded retry limit, last status: 429 Too Many Requests",
            retryable: false,
            ...(testCase.reportedResetAt ? { resetAt: testCase.reportedResetAt } : {}),
          },
          threadDisposition: "reusable",
        },
      });
      const failures = events.flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "error"
          ? [{ failure: event.payload.failure, occurredAt: event.occurredAt }]
          : [],
      );
      assert.deepEqual(
        failures.map(({ failure, occurredAt }) => [
          failure.class,
          failure.resetAt,
          DateTime.formatIso(occurredAt),
        ]),
        [
          testCase.expectedResetAt
            ? ["usage_limit", testCase.expectedResetAt, DateTime.formatIso(observedAt)]
            : ["provider_error", undefined, DateTime.formatIso(observedAt)],
        ],
      );
    }).pipe(
      Effect.provide(
        makeLayer(layerHubInstance).pipe(Layer.provide(layerHub(testCase.unread === true))),
      ),
    ),
  );
});
