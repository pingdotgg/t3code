import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import { makePersistenceLayers, makeProviderSession } from "../../testkit/PersistenceFixtures.ts";

const threadId = ThreadId.make("thread:control-reads");
const providerThreadId = ProviderThreadId.make("provider-thread:control-reads");
const providerTurnId = ProviderTurnId.make("provider-turn:control-reads");
const providerSessionId = ProviderSessionId.make("session:control-reads");
const attemptId = RunAttemptId.make("attempt:control-reads");
const runId = RunId.make("run:control-reads");
const messageId = MessageId.make("message:control-reads");
const requestId = RuntimeRequestId.make("request:control-reads");
const nodeId = NodeId.make("node:control-reads");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-6" };

function fixtureEvents(now: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> {
  const common = { threadId, occurredAt: now };
  return [
    {
      ...common,
      id: EventId.make("control:thread"),
      type: "thread.created",
      payload: {
        id: threadId,
        projectId: ProjectId.make("project:control-reads"),
        title: "Control reads",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/workspace",
        activeProviderThreadId: providerThreadId,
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
    {
      ...common,
      id: EventId.make("control:provider-thread"),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-control-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "native-control-turn", strength: "strong" },
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:message"),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Use the smaller fix.",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:request"),
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "command",
        status: "resolved",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: now,
      },
    },
  ];
}

const { layerAll: layerPersistence } = makePersistenceLayers();

function makeControlSession(
  now: DateTime.Utc,
  calls: Array<string>,
): ProviderAdapter.ProviderAdapterSessionRuntime {
  const unsupported = () => Effect.die("Unexpected session call in ProjectionControlReads");
  return {
    instanceId: providerInstanceId,
    driver,
    providerSessionId,
    providerSession: makeProviderSession(providerSessionId, now, { status: "ready" }),
    events: Stream.empty,
    ensureThread: unsupported,
    resumeThread: unsupported,
    startTurn: unsupported,
    steerTurn: (input) =>
      Effect.sync(() => {
        assert.equal(input.runId, runId);
        calls.push(input.message.text);
      }),
    interruptTurn: () =>
      Effect.sync(() => {
        calls.push("interrupt");
      }),
    respondToRuntimeRequest: () =>
      Effect.sync(() => {
        calls.push("reply");
      }),
    unloadThread: () => Effect.void,
    readThreadSnapshot: unsupported,
    rollbackThread: unsupported,
    forkThread: unsupported,
  };
}

it.effect("finds the active root turn without an attempt reverse link", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const events = fixtureEvents(now).map((event) =>
      event.type === "run-attempt.created"
        ? { ...event, payload: { ...event.payload, providerTurnId: null } }
        : event,
    );
    yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
    const running = yield* store.getRunningTurnContext(threadId);
    assert.equal(running.providerTurn?.id, providerTurnId);
    const turnEvent = events.find((event) => event.type === "provider-turn.updated")!;
    yield* store.apply({
      ...turnEvent,
      payload: { ...turnEvent.payload, status: "completed", completedAt: now },
    });
    assert.isUndefined((yield* store.getRunningTurnContext(threadId)).providerTurn);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("controls and replies read only their exact durable targets", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const events = fixtureEvents(now);
    yield* eventSink.write({ events });
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('message:unrelated-obsolete', ${threadId}, ${runId}, ${nodeId}, 'assistant', 0,
        ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":"transcript"}')`;
    assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
    const queryPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT payload_json FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND node_id = ${nodeId}
        AND type IN ('approval_request', 'user_input_request')
        AND json_extract(payload_json, '$.requestId') = ${requestId}
      ORDER BY ordinal ASC LIMIT 1`;
    assert.isTrue(queryPlan.some((row) => row.detail.includes("turn_items_node_ordinal_idx")));

    const tracedStatements: Array<string> = [];
    const sqlTracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") tracedStatements.push(query);
        };
        return span;
      },
    });
    const running = yield* store.getRunningTurnContext(threadId).pipe(Effect.withTracer(sqlTracer));
    assert.deepEqual(
      yield* store.getHeldQueuedRuns(threadId).pipe(Effect.withTracer(sqlTracer)),
      [],
    );
    assert.deepEqual(
      yield* store
        .getInheritedBackgroundTurnItems({
          threadId,
          currentProviderThreadId: providerThreadId,
          currentRunOrdinal: 2,
        })
        .pipe(Effect.withTracer(sqlTracer)),
      [],
    );
    for (const [needle, index] of [
      ["status = 'running'", "orchestration_v2_projection_runs_thread_status_idx"],
      ["status = 'queued'", "orchestration_v2_projection_runs_thread_status_idx"],
      [
        "orchestration_v2_projection_turn_items AS item",
        "orchestration_v2_projection_turn_items_active_ordinal_idx",
      ],
    ] as const) {
      const statement = tracedStatements.find((query) => query.includes(needle));
      assert.isDefined(statement);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${statement}`,
      );
      assert.isTrue(plan.some((row) => row.detail.includes(index)));
    }
    assert.equal(running.run?.id, runId);
    assert.equal(running.providerThread?.id, providerThreadId);
    assert.equal(running.providerTurn?.id, providerTurnId);
    const providerContext = yield* store.getThreadProviderContext(threadId, providerInstanceId);
    assert.equal(providerContext.thread.id, threadId);
    assert.deepEqual(
      providerContext.providerThreads.map((thread) => thread.id),
      [providerThreadId],
    );
    const responseContext = yield* store.getRuntimeResponseContext(threadId, requestId);
    assert.equal(responseContext.request?.id, requestId);
    const target = { providerThreadId, providerTurnId, attemptId, messageId };
    const context = yield* store.getProviderControlContext(threadId, target);
    assert.equal(context.providerThread?.id, providerThreadId);
    assert.equal(context.providerTurn?.id, providerTurnId);
    assert.equal(context.attempt?.id, attemptId);
    assert.equal(context.message?.text, "Use the smaller fix.");
    assert.equal(context.run?.id, runId);
    assert.equal((yield* store.getRuntimeRequest(threadId, requestId))?.status, "resolved");
    assert.isUndefined(
      yield* store.getRuntimeRequest(threadId, RuntimeRequestId.make("request:missing")),
    );
    const absent = yield* store.getProviderControlContext(threadId, {
      providerThreadId: ProviderThreadId.make("provider-thread:missing"),
      providerTurnId: ProviderTurnId.make("provider-turn:missing"),
    });
    assert.isUndefined(absent.providerThread);
    assert.isUndefined(absent.providerTurn);
    const missingThread = yield* store
      .getRuntimeRequest(ThreadId.make("thread:missing"), requestId)
      .pipe(Effect.flip);
    assert.instanceOf(missingThread, ProjectionStore.ProjectionStoreThreadNotFoundError);

    const calls: string[] = [];
    const controlSession = makeControlSession(now, calls);
    const layerSessions = Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        checkCompatible: () => Effect.void,
        open: () => Effect.die("Unexpected open in ProjectionControlReads"),
        get: () => Effect.succeedSome(controlSession),
        isLive: () => Effect.succeed(true),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => Effect.void,
        detach: () => Effect.void,
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        holdForTurnStart: (_input, effect) => effect,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    );
    // Each pull is announced, so a second pull proves Stop evaluated the first event and kept waiting.
    const pulls = yield* Queue.unbounded<void>();
    const layerEvents = Layer.succeed(
      EventSink.EventSinkV2,
      EventSink.EventSinkV2.of({
        ...eventSink,
        stream: (input) =>
          Stream.unwrap(
            Effect.map(
              Stream.toQueue(eventSink.stream(input), { capacity: "unbounded" }),
              (queue) =>
                Stream.fromEffectRepeat(
                  Queue.offer(pulls, undefined).pipe(
                    Effect.andThen(Queue.take(queue)),
                    Effect.catchIf(Cause.isDone, () => Effect.never),
                  ),
                ),
            ),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      const reply = yield* RuntimeRequestService.RuntimeRequestServiceV2;
      const interrupt = control.interrupt({
        threadId,
        providerThreadId,
        providerTurnId,
        providerSessionId,
      });
      // The provider never reports the turn settled, so Stop returns at the bound.
      const unconfirmed = yield* Effect.forkChild(interrupt);
      yield* Queue.take(pulls);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(unconfirmed);
      yield* control.steer({
        threadId,
        providerThreadId,
        providerTurnId,
        providerSessionId,
        messageId,
      });
      yield* reply.respond({ threadId, providerSessionId, requestId, decision: "accept" });
      assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply"]);
      const wrongSession = ProviderSessionId.make("session:wrong");
      assert.equal(
        (yield* Effect.exit(
          control.interrupt({
            threadId,
            providerThreadId,
            providerTurnId,
            providerSessionId: wrongSession,
          }),
        ))._tag,
        "Failure",
      );
      assert.equal(
        (yield* Effect.exit(
          reply.respond({
            threadId,
            providerSessionId: wrongSession,
            requestId,
            decision: "accept",
          }),
        ))._tag,
        "Failure",
      );
      assert.lengthOf(calls, 3);
      const confirmed = yield* Effect.forkChild(interrupt);
      yield* Queue.take(pulls);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("control:turn-completed"),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: { ...context.providerTurn!, status: "completed", completedAt: now },
          },
        ],
      });
      // A settled provider turn is not enough; Stop must pull again rather than finishing early.
      const outcome = yield* Effect.raceFirst(
        Queue.take(pulls).pipe(Effect.as("kept-waiting" as const)),
        Fiber.await(confirmed).pipe(Effect.as("finished-early" as const)),
      );
      assert.equal(outcome, "kept-waiting");
      assert.isUndefined(confirmed.pollUnsafe());
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("control:attempt-completed"),
            type: "run-attempt.updated",
            threadId,
            occurredAt: now,
            payload: { ...context.attempt!, status: "completed", completedAt: now },
          },
        ],
      });
      yield* Fiber.join(confirmed);
      yield* interrupt;
      assert.deepEqual(calls, [
        "interrupt",
        "Use the smaller fix.",
        "reply",
        "interrupt",
        "interrupt",
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(ProviderTurnControlService.layer, RuntimeRequestService.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProjectionStore.ProjectionStoreV2, store),
              layerSessions,
              layerEvents,
              McpAppModelContext.layerEmpty,
              // Only a title rename reaches these, and these tests do not rename.
              Layer.succeed(
                ProviderAdapterRegistry.ProviderAdapterRegistryV2,
                {} as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"],
              ),
              Layer.succeed(
                RuntimePolicy.RuntimePolicyV2,
                {} as RuntimePolicy.RuntimePolicyV2["Service"],
              ),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("opens the session of an agent that owns its titles to apply a rename", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* Effect.forEach(fixtureEvents(now), (event) => store.apply(event), { discard: true });
    const opened: Array<string | undefined> = [];
    const renamed: Array<string | undefined> = [];
    const session = {
      ...makeControlSession(now, []),
      applyThreadTitle: ({
        providerThread,
        title,
      }: {
        readonly providerThread: {
          readonly nativeThreadRef: { readonly nativeId: string | null } | null;
        };
        readonly title: string;
      }) =>
        Effect.sync(
          () => void renamed.push(`${providerThread.nativeThreadRef?.nativeId}:${title}`),
        ),
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
    yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      yield* control.applyThreadTitle({ threadId, title: "Renamed in T3" });
    }).pipe(
      Effect.provide(
        ProviderTurnControlService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProjectionStore.ProjectionStoreV2, store),
              Layer.succeed(EventSink.EventSinkV2, eventSink),
              McpAppModelContext.layerEmpty,
              Layer.succeed(
                ProviderSessionManager.ProviderSessionManagerV2,
                ProviderSessionManager.ProviderSessionManagerV2.of({
                  shutdown: Effect.void,
                  checkCompatible: () => Effect.void,
                  open: (input) =>
                    Effect.sync(() => {
                      opened.push(input.initialNativeThreadId);
                      return session;
                    }),
                  get: () => Effect.succeedNone,
                  isLive: () => Effect.succeed(false),
                  close: () => Effect.void,
                  closeInstance: () => Effect.void,
                  release: () => Effect.void,
                  detach: () => Effect.void,
                  otherWorkingThreads: () => Effect.succeed([]),
                  releaseUnlessBusy: () => Effect.succeed(true),
                  forgetLoadedProviderThread: () => Effect.void,
                  holdForTurnStart: (_input, effect) => effect,
                  subscribePromptSuggestion: () => Stream.empty,
                }),
              ),
              Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
                get: () =>
                  Effect.succeed({
                    getCapabilities: () => Effect.succeed({ threads: { titlesRootThreads: true } }),
                  } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
                list: () => Effect.succeed([]),
              }),
              Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
                resolve: () => Effect.succeed({} as ProviderAdapter.ProviderAdapterRuntimePolicy),
              } as unknown as RuntimePolicy.RuntimePolicyV2["Service"]),
            ),
          ),
        ),
      ),
    );
    assert.deepEqual(opened, ["native-control-thread"]);
    assert.deepEqual(renamed, ["native-control-thread:Renamed in T3"]);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
