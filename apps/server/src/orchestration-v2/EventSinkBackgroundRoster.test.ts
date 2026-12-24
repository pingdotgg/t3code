import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.5" };
const task = (taskId: string) => ({ taskId, kind: "command" as const });

const makeFixture = Effect.fn("EventSinkBackgroundRoster.makeFixture")(function* (name: string) {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
  const run = (ordinal: number, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
    id: RunId.make(`run:${name}:${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`message:${name}:${ordinal}`),
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make(`attempt:${name}:${ordinal}`),
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerThread = (
    overrides: Partial<OrchestrationV2ProviderThread>,
  ): OrchestrationV2ProviderThread => ({
    id: providerThreadId,
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
  const runCreated = (payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:${payload.id}`),
    type: "run.created",
    threadId,
    runId: payload.id,
    occurredAt: now,
    payload,
  });
  const providerThreadUpdated = (
    suffix: string,
    payload: OrchestrationV2ProviderThread,
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make(`event:${name}:${suffix}`),
    type: "provider-thread.updated",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload,
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${name}:thread`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project"),
          title: name,
          createdBy: "user",
          creationSource: "web",
          providerInstanceId,
          modelSelection,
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
    ],
  });
  const stored = projections
    .getThreadProjection(threadId)
    .pipe(Effect.map((projection) => projection.providerThreads[0]));
  return {
    sink,
    now,
    threadId,
    providerThreadId,
    run,
    providerThread,
    runCreated,
    providerThreadUpdated,
    stored,
  };
});

it.effect("stores only the older run's roster, and only until the newer turn exists", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture("roster-before-turn");
    const oldRun = f.run(1, "completed");
    const newRun = f.run(2, "running");
    const claimed = f.providerThread({
      lastRunOrdinal: 2,
      pendingBackgroundTasks: [task("build")],
    });
    yield* f.sink.write({
      events: [
        f.runCreated(oldRun),
        f.runCreated(newRun),
        f.providerThreadUpdated("claimed", claimed),
      ],
    });
    const writeFromOldRun = (
      suffix: string,
      pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ) =>
      f.sink.writeIfProviderThreadOwner({
        providerThreadId: f.providerThreadId,
        runId: oldRun.id,
        activeAttemptId: oldRun.activeAttemptId!,
        expectedLastRunOrdinal: 1,
        events: [
          f.providerThreadUpdated(suffix, {
            ...claimed,
            status: "idle",
            lastRunOrdinal: 1,
            pendingBackgroundTasks,
          }),
        ],
      });

    assert.isTrue((yield* writeFromOldRun("clear", [])).committed);
    const cleared = yield* f.stored;
    assert.deepEqual(cleared?.pendingBackgroundTasks, []);
    assert.equal(cleared?.lastRunOrdinal, 2);
    assert.equal(cleared?.status, "active");

    yield* f.sink.write({
      events: [
        {
          id: EventId.make("event:roster-before-turn:turn"),
          type: "provider-turn.updated",
          threadId: f.threadId,
          runId: newRun.id,
          occurredAt: f.now,
          payload: {
            id: ProviderTurnId.make("provider-turn:roster-before-turn"),
            providerThreadId: f.providerThreadId,
            nodeId: NodeId.make("node:roster-before-turn"),
            runAttemptId: newRun.activeAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: f.now,
            completedAt: null,
          },
        },
      ],
    });
    assert.isFalse((yield* writeFromOldRun("late", [task("build")])).committed);
    assert.deepEqual((yield* f.stored)?.pendingBackgroundTasks, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("applies what the provider load found and dropped to the stored roster", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture("roster-load");
    const run = f.run(1, "starting");
    const storedThread = f.providerThread({
      pendingBackgroundTasks: [task("kept"), task("dropped"), task("reported-since")],
    });
    yield* f.sink.write({
      events: [f.runCreated(run), f.providerThreadUpdated("stored", storedThread)],
    });
    const writeStarting = (
      suffix: string,
      loadedFromBackgroundTasks: ReadonlyArray<ReturnType<typeof task>>,
      pendingBackgroundTasks: ReadonlyArray<ReturnType<typeof task>>,
    ) =>
      f.sink.writeIfRunCurrent({
        threadId: f.threadId,
        runId: run.id,
        activeAttemptId: run.activeAttemptId!,
        expectedStatus: "starting",
        loadedFromBackgroundTasks,
        events: [f.providerThreadUpdated(suffix, { ...storedThread, pendingBackgroundTasks })],
      });
    const rosterIds = f.stored.pipe(
      Effect.map((thread) => thread?.pendingBackgroundTasks?.map((entry) => entry.taskId)),
    );

    const written = yield* writeStarting(
      "running",
      [task("kept"), task("dropped"), task("ended-since")],
      [task("kept"), task("ended-since"), task("found")],
    );
    assert.isTrue(written.committed);
    assert.deepEqual(yield* rosterIds, ["kept", "reported-since", "found"]);

    yield* writeStarting("empty", [], []);
    assert.deepEqual(yield* rosterIds, ["kept", "reported-since", "found"]);
  }).pipe(Effect.provide(layer)),
);
