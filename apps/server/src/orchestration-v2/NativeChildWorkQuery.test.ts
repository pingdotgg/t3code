import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  describeAntigravitySubagentLaunches,
} from "../provider/acp/AntigravityChildWork.ts";
import {
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
} from "../provider/acp/AntigravityChildWork.testkit.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as NativeChildWorkQuery from "./NativeChildWorkQuery.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const modelSelection = { instanceId, model: "antigravity-model" };
const parentThreadId = ThreadId.make("thread-parent");
const childThreadId = ThreadId.make("thread-child");
const oldChildThreadId = ThreadId.make("thread-old");
const newSubagentId = NodeId.make("subagent-new");
const oldSubagentId = NodeId.make("subagent-old");
const runRootId = RunId.make("run-root");
const runRootEarlierId = RunId.make("run-root-earlier");
const runOtherId = RunId.make("run-other");
const attemptRootId = RunAttemptId.make("attempt-root");
const attemptRootEarlierId = RunAttemptId.make("attempt-root-earlier");
const providerRootId = ProviderThreadId.make("provider-root");
const providerOtherId = ProviderThreadId.make("provider-other");
const launch = describeAntigravitySubagentLaunches([LAUNCH]);

// A permission-prompt batch in session ROOT, plus an older batch with no launch text in `olderRun`.
// `rootThreadSession` is where the root provider thread points now; a rollback moves it.
function seedEvents(
  now: DateTime.Utc,
  olderRun: RunId,
  rootThreadSession: string,
): Array<OrchestrationV2DomainEvent> {
  const parentNodeId = NodeId.make("node:parent-root");
  return [
    threadCreatedEvent(
      "native-child:parent",
      makeThread(parentThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        activeProviderThreadId: providerRootId,
      }),
      now,
    ),
    threadCreatedEvent(
      "native-child:child",
      makeThread(childThreadId, now, {
        providerInstanceId: instanceId,
        modelSelection,
        createdBy: "agent",
        creationSource: "provider",
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
        },
        forkedFrom: { type: "node", nodeId: newSubagentId },
      }),
      now,
    ),
    providerThreadUpdatedEvent(
      "native-child:provider-root",
      makeProviderThread(parentThreadId, providerRootId, now, {
        driver,
        providerInstanceId: instanceId,
        nativeThreadRef: { driver, nativeId: rootThreadSession, strength: "strong" },
      }),
      now,
    ),
    providerThreadUpdatedEvent(
      "native-child:provider-other",
      makeProviderThread(parentThreadId, providerOtherId, now, {
        driver,
        providerInstanceId: instanceId,
        nativeThreadRef: {
          driver,
          nativeId: "00000000-0000-4000-8000-000000000000",
          strength: "strong",
        },
      }),
      now,
    ),
    runEvent(
      "native-child:run-root",
      "run.created",
      makeRun(parentThreadId, runRootId, now, {
        ordinal: 3,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: providerRootId,
        activeAttemptId: attemptRootId,
      }),
      now,
    ),
    runEvent(
      "native-child:run-root-earlier",
      "run.created",
      makeRun(parentThreadId, runRootEarlierId, now, {
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: providerRootId,
        activeAttemptId: attemptRootEarlierId,
      }),
      now,
    ),
    runEvent(
      "native-child:run-other",
      "run.created",
      makeRun(parentThreadId, runOtherId, now, {
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: providerOtherId,
        activeAttemptId: null,
      }),
      now,
    ),
    {
      id: EventId.make("native-child:attempt-root"),
      type: "run-attempt.created",
      threadId: parentThreadId,
      runId: runRootId,
      occurredAt: now,
      payload: {
        id: attemptRootId,
        runId: runRootId,
        attemptOrdinal: 1,
        rootNodeId: parentNodeId,
        providerInstanceId: instanceId,
        providerThreadId: providerRootId,
        providerTurnId: null,
        nativeThreadId: ROOT,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("native-child:attempt-root-earlier"),
      type: "run-attempt.created",
      threadId: parentThreadId,
      runId: runRootEarlierId,
      occurredAt: now,
      payload: {
        id: attemptRootEarlierId,
        runId: runRootEarlierId,
        attemptOrdinal: 1,
        rootNodeId: parentNodeId,
        providerInstanceId: instanceId,
        providerThreadId: providerRootId,
        providerTurnId: null,
        nativeThreadId: ROOT,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("native-child:subagent-new"),
      type: "subagent.updated",
      threadId: parentThreadId,
      nodeId: newSubagentId,
      occurredAt: now,
      payload: {
        id: newSubagentId,
        threadId: parentThreadId,
        runId: runRootId,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: { driver, nativeId: "35bea692fa95447fbdae6333fec5515f", strength: "strong" },
        ...launch,
        model: null,
        status: "completed",
        result: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    },
    {
      id: EventId.make("native-child:subagent-old"),
      type: "subagent.updated",
      threadId: parentThreadId,
      nodeId: oldSubagentId,
      occurredAt: now,
      payload: {
        id: oldSubagentId,
        threadId: parentThreadId,
        runId: olderRun,
        parentNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId: oldChildThreadId,
        nativeTaskRef: { driver, nativeId: "0ld", strength: "strong" },
        title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
        prompt: "Running",
        model: null,
        status: "completed",
        result: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    },
  ];
}

const readChildren = (olderRun: RunId, rootThreadSession = ROOT) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "native-child-work-query" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
    );
    const layer = Layer.mergeAll(
      runtime,
      NativeChildWorkQuery.layer.pipe(
        Layer.provide(Layer.mergeAll(runtime, Layer.succeed(ServerConfig.ServerConfig, config))),
      ),
    );
    return yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: seedEvents(now, olderRun, rootThreadSession) });
      const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
      return (yield* query.getNativeChildWork({ threadId: childThreadId })).children;
    }).pipe(Effect.provide(layer));
  });

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "native-child-work-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("NativeChildWorkQuery", (it) => {
  it.effect("weighs only batches from the same agent session", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
      yield* makeProfile({
        profile,
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const fromOtherSession = yield* readChildren(runOtherId);
      expect(fromOtherSession.map((child) => child.conversationId)).toEqual([CHILD]);
      // An earlier run in the same session may own the only record.
      expect(yield* readChildren(runRootEarlierId)).toEqual([]);
      // After a rollback, kept batches still read the session they ran in.
      const rolledBack = "1a7f8b0c-3c55-4c1e-9a43-5d0e2b6f9c11";
      expect(
        (yield* readChildren(runOtherId, rolledBack)).map((child) => child.conversationId),
      ).toEqual([CHILD]);
      expect(yield* readChildren(runRootEarlierId, rolledBack)).toEqual([]);
    }),
  );
});
