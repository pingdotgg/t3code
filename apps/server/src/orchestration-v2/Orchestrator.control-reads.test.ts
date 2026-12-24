import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  MessageId,
  EventId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  PlanId,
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
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import {
  orchestrationCommandDuration,
  orchestrationCommandsTotal,
} from "../observability/Metrics.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
  testAdapter = adapter,
  ...otherAdapters: ReadonlyArray<typeof adapter>
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "control-reads" },
      ProviderAdapterRegistry.layerFromAdapters([testAdapter, ...otherAdapters]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
      },
    ),
  );
const layerTest = makeTestLayer();
const liveSessionAdapter: typeof adapter = {
  ...adapter,
  openSession: ({ providerSessionId, runtimePolicy }) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: adapter.driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: runtimePolicy.cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
        }) as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ),
};
const layerLiveSessionTest = makeTestLayer(undefined, liveSessionAdapter);

it.effect.each(
  (["provider.switch", "thread.model-selection.set"] as const).flatMap((type) =>
    [
      { active: true, selectionChange: "instance" },
      { active: false, selectionChange: "instance" },
      { active: true, selectionChange: "next-turn" },
      { active: true, selectionChange: "restart" },
    ].map((scenario) => ({ type, ...scenario })),
  ),
)("$type $selectionChange ($active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:instance-switch");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:instance-switch");
    const providerThreadId = ProviderThreadId.make("provider-thread:instance-switch");
    const runId = RunId.make("run:instance-switch");
    const nodeId = NodeId.make("node:instance-switch");
    const attemptId = RunAttemptId.make("attempt:instance-switch");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-instance-switch"),
      threadId,
      projectId: ProjectId.make("project:instance-switch"),
      title: "Instance switch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: "native:instance-switch",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    if (active) {
      yield* projections.apply({
        id: EventId.make("instance-switch:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:instance-switch"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("instance-switch:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:instance-switch"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    const before = yield* projections.getThreadProjection(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = CommandId.make("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* orchestrator
      .dispatch({
        type,
        commandId,
        threadId,
        modelSelection: target,
      })
      .pipe(Effect.result);
    const after = yield* projections.getThreadProjection(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.deepEqual(
        after,
        before,
        "a refused switch must preserve the turn, session and selection",
      );
      assert.deepEqual(
        yield* outbox.listByCommandId(commandId),
        [],
        "a refused switch must not release the provider session",
      );
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.ok(Result.isFailure(outcome));
      assert.instanceOf(outcome.failure, Orchestrator.OrchestratorProviderSelectionBusyError);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "instance-switch" },
          ProviderAdapterRegistry.layerFromAdapters([
            {
              ...adapter,
              planSelectionTransition: () =>
                Effect.succeed(
                  selectionChange === "restart"
                    ? { type: "restart_session" as const }
                    : { type: "apply_on_next_turn" as const },
                ),
            },
            { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  ),
);

it.effect(
  "records approval feedback and targets only its runtime request without dispatching a parent turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:approval-feedback");
      const sessionId = ProviderSessionId.make("session:approval-feedback");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-approval-feedback"),
        threadId,
        projectId: ProjectId.make("project:approval-feedback"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* projections.apply({
        id: EventId.make("session:approval-feedback"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const name of ["child", "other"]) {
        yield* projections.apply({
          id: EventId.make(`request:${name}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(name),
            nodeId: NodeId.make(`node:${name}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: sessionId,
              supportsFeedback: name === "child",
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      yield* projections.apply({
        id: EventId.make("item:project-approval"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:project-approval"),
          threadId,
          runId: null,
          nodeId: NodeId.make("node:child"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "approval_request",
          requestId: RuntimeRequestId.make("child"),
          requestKind: "mcp-elicitation",
          options: [
            { decision: "acceptAlways", label: "Always allow in this project", scope: "project" },
          ],
        },
      });
      const commandId = CommandId.make("respond:approval-feedback");
      const feedback = "Run it in a safer manner.";
      for (const [index, invalid] of [
        { requestId: RuntimeRequestId.make("other"), decision: "decline" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "accept" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "decline" as const, feedback: "  " },
      ].entries()) {
        const rejectedId = CommandId.make(`invalid-feedback:${index}`);
        const rejected = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: rejectedId,
            threadId,
            ...invalid,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(rejected));
        assert.deepEqual(yield* outbox.listByCommandId(rejectedId), []);
      }
      const unauthorized = CommandId.make("respond:remember-without-settings-scope");
      const rememberResult = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: unauthorized,
          threadId,
          requestId: RuntimeRequestId.make("child"),
          decision: "acceptAlways",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(rememberResult));
      assert.deepEqual(yield* outbox.listByCommandId(unauthorized), []);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: RuntimeRequestId.make("child"),
        decision: "decline",
        feedback,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "child")?.feedback,
        feedback,
      );
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "other")?.status,
        "pending",
      );
      assert.equal(projection.messages.at(-1)?.text, feedback);
      const feedbackMessageId = MessageId.make("approval-feedback:child");
      assert.ok(
        projection.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      const history = yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" });
      assert.ok(
        history.items.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      assert.equal(projection.runs.length, 0);
      assert.deepEqual(
        (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request),
        [
          {
            type: "runtime-request.respond",
            providerSessionId: sessionId,
            requestId: RuntimeRequestId.make("child"),
            decision: "decline",
            feedback,
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("marks a never-visited thread's first completion unread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:completion-watermark");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-completion-watermark"),
      threadId,
      projectId: ProjectId.make("project:completion-watermark"),
      title: "Background task",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    assert.isNull((yield* projections.getThreadShell(threadId))?.lastVisitedAt);
    const dispatch = (id: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: "Run in the background",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* TestClock.adjust("1 second");
    const dispatchedAt = yield* DateTime.now;
    yield* dispatch("first-completion-watermark");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-completion-watermark"),
      threadId,
      runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
    });
    // The run ends in the dispatch's millisecond and must still be unread.
    const ended = yield* projections.getThreadShell(threadId);
    assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
    assert.equal(
      DateTime.toEpochMillis(ended.lastVisitedAt),
      DateTime.toEpochMillis(dispatchedAt) - 1,
    );
    assert.isAbove(
      DateTime.toEpochMillis(ended.latestRunCompletedAt),
      DateTime.toEpochMillis(ended.lastVisitedAt),
    );

    yield* TestClock.adjust("1 second");
    yield* dispatch("second-completion-watermark");
    assert.deepEqual(
      (yield* projections.getThreadShell(threadId))?.lastVisitedAt,
      ended.lastVisitedAt,
    );
  }).pipe(Effect.provide(layerTest)),
);

const completeAndSnoozeThread = Effect.fn("test.completeAndSnoozeThread")(function* (
  name: string,
  snoozeMinutes: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${name}`),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title: "Snoozed completion",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`dispatch-${name}`),
    threadId,
    messageId: MessageId.make(`dispatch-${name}`),
    text: "Run in the background",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* orchestrator.dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(`interrupt-${name}`),
    threadId,
    runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
  });
  const completedAt = (yield* projections.getThreadProjection(threadId)).runs.at(-1)?.completedAt;
  assert.ok(completedAt);
  yield* TestClock.adjust("1 second");
  const snoozedUntil = DateTime.add(yield* DateTime.now, { minutes: snoozeMinutes });
  yield* orchestrator.dispatch({
    type: "thread.snooze",
    commandId: CommandId.make(`snooze-${name}`),
    threadId,
    snoozedUntil: DateTime.formatIso(snoozedUntil),
  });
  return { threadId, completedAt, snoozedUntil };
});

it.effect("mark unread retires an expired snooze so a dismissed wake stays dismissed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, completedAt, snoozedUntil } = yield* completeAndSnoozeThread(
      "mark-unread-expired-snooze",
      1,
    );
    yield* TestClock.adjust("2 minutes");
    yield* orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("dismiss-woke"),
      threadId,
      visitedAt: DateTime.formatIso(snoozedUntil),
    });
    const dismissed = yield* projections.getThread(threadId);
    assert.deepEqual(dismissed.lastVisitedAt, snoozedUntil);

    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("mark-unread-expired-snooze"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...dismissed,
      lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
      snoozedUntil: null,
      snoozedAt: null,
      lastSnoozeWakeAt: snoozedUntil,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("mark unread leaves a future snooze untouched", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, completedAt } = yield* completeAndSnoozeThread(
      "mark-unread-future-snooze",
      60,
    );
    yield* TestClock.adjust("1 minute");
    yield* orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("visit-snoozed"),
      threadId,
      visitedAt: DateTime.formatIso(yield* DateTime.now),
    });
    const visited = yield* projections.getThread(threadId);
    assert.isNotNull(visited.snoozedUntil);

    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("mark-unread-future-snooze"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...visited,
      lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dispatches metadata, queue resume and request controls without hydrating unrelated history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:control-dispatch");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-control"),
        threadId,
        projectId: ProjectId.make("project:control-dispatch"),
        title: "Before",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      for (const enabled of [false, true]) {
        yield* orchestrator.dispatch({
          type: "thread.auto-settle.set",
          commandId: CommandId.make(`auto-settle-${enabled}`),
          threadId,
          enabled,
        });
        const updated = yield* projections.getThreadProjection(threadId);
        assert.equal(updated.thread.autoSettleDisabledAt == null, enabled);
        const shell = yield* projections.getThreadShell(threadId);
        assert.ok(shell);
        assert.equal(shell.autoSettleDisabledAt == null, enabled);
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(projections.getThreadProjection(threadId)))._tag, "Failure");
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty-queue"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-control"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("mode-control"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model-control"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
      const sessionId = ProviderSessionId.make("session:control-dispatch");
      yield* projections.apply({
        id: EventId.make("attach-control"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-6",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const mode of ["live", "message"] as const) {
        const requestId = RuntimeRequestId.make(`request:${mode}`);
        yield* projections.apply({
          id: EventId.make(`request:${mode}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make(`node:${mode}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability:
              mode === "live"
                ? { type: "live", providerSessionId: sessionId }
                : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const nodeId = NodeId.make(`node:${mode}`);
        yield* projections.apply({
          id: EventId.make(`node:${mode}`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`item:${mode}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${mode}`),
            threadId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: mode === "live" ? 1 : 2,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            // "invalid" keeps the value checks below from failing on the key instead.
            questions: ["text", "list", "codex", "invalid"].map((id) => ({
              id,
              header: id,
              question: id,
              options: [],
            })),
          },
        });
        const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
        const normalizedAnswers = { ...answers, codex: ["Green"] };
        if (mode === "live") {
          const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          for (const [index, value] of [
            null,
            42,
            { choice: "Blue" },
            ["Blue", 42],
            { answers: [42] },
          ].entries()) {
            const commandId = CommandId.make(`invalid-answer:${index}`);
            const result = yield* orchestrator
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId,
                requestId,
                answers: { ...answers, invalid: value },
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(result));
            assert.deepEqual(
              yield* projections.getRuntimeResponseContext(threadId, requestId),
              pending,
            );
            assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
            assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          }
        }
        if (mode === "live") {
          yield* orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze-live-control"),
            threadId,
            snoozedUntil: "2099-07-25T09:00:00.000Z",
          });
        }
        yield* orchestrator.dispatch(
          mode === "live"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
                answers,
              }
            : {
                type: "thread.user-input.dismiss",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
              },
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "resolved",
        );
        const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
        assert.equal(response.item?.status, mode === "live" ? "completed" : "cancelled");
        if (mode === "live") {
          assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
          assert.isNull((yield* projections.getThread(threadId)).snoozedAt);
          assert.deepEqual(response.request?.answers, normalizedAnswers);
          assert.equal(response.item?.type, "user_input_request");
          if (response.item?.type === "user_input_request") {
            assert.deepEqual(response.item.questionAnswer?.answers, normalizedAnswers);
          }
          const effects = yield* outbox.listByCommandId(CommandId.make(`respond:${mode}`));
          assert.deepEqual(
            effects.map((effect) => effect.request),
            [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalizedAnswers,
              },
            ],
          );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("workspace-control"),
        threadId,
        worktreePath: "/new-repo",
      });
      const thread = yield* projections.getThread(threadId);
      assert.equal(thread.title, "After");
      assert.equal(thread.modelSelection.model, "gpt-6");
      assert.equal(thread.runtimeMode, "approval-required");
      assert.deepEqual(
        (yield* projections.getThreadProviderContext(threadId)).providerSessions,
        [],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          type, status, ordinal, updated_at, payload_json)
        VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL,
          'command_execution', 'completed', 900, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
        VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs
        (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json)
        VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'old-provider-thread', 'full_thread_summary', 'ready', ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      for (const status of [
        "resolved_native",
        "resolved_portable",
        "failed",
        "consumed",
        "superseded",
      ]) {
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
          (context_transfer_id, source_thread_id, target_thread_id, target_run_id,
            type, status, updated_at, payload_json)
          VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL,
            'merge_back', ${status}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      }
      assert.equal(
        (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
        "Failure",
      );
      // A delegated task that ended and handed its result over.
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'codex', 'obsolete-task-thread',
          'old-child', 'app_owned', 'completed', ${DateTime.formatIso(now)}, '{"obsolete":true}',
          'delivered')`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'subagent', 'completed',
          '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('obsolete-task-thread', 'old-child', 'codex', 'idle', ${DateTime.formatIso(now)},
          '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-with-old-history"),
        threadId,
        messageId: MessageId.make("fresh-input"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const fresh = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
      });
      assert.isAbove(fresh.turnItems.at(-1)!.ordinal, 900);
      // Archive and deletion read transfer history to find side chats.
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE target_thread_id = ${threadId}`;
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-with-old-history"),
        threadId,
      });
      // Deletion still reads the thread's tasks.
      yield* sql`DELETE FROM orchestration_v2_projection_subagents
        WHERE subagent_id = 'obsolete-task'`;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-with-old-history"),
        threadId,
      });
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the store's read failure as the cause when a command projection fails", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const unreadableMessage = ThreadId.make("thread:control-unreadable-message");
    const unreadableRequest = ThreadId.make("thread:control-unreadable-request");
    for (const threadId of [unreadableMessage, unreadableRequest]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:control-unreadable"),
        title: "Unreadable",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete-user', ${unreadableMessage}, NULL, NULL, 'user', 0, ${now}, ${now}, '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request:unreadable', ${unreadableRequest}, 'node:unreadable', 'user-input', 'pending', ${now}, '{}')`;
    for (const command of [
      {
        type: "queue.resume",
        commandId: CommandId.make("resume-unreadable"),
        threadId: unreadableMessage,
      },
      {
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("dismiss-unreadable"),
        threadId: unreadableRequest,
        requestId: RuntimeRequestId.make("request:unreadable"),
      },
    ] as const) {
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.instanceOf(failure, Orchestrator.OrchestratorProjectionError);
      assert.instanceOf(failure.cause, ProjectionStore.ProjectionStoreReadError);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("implements a proposed plan that the command projection leaves out", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:implement-plan");
    const planId = PlanId.make("plan:implement-plan");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-implement-plan"),
      threadId,
      projectId: ProjectId.make("project:implement-plan"),
      title: "Plan",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("plan:implement-plan"),
      type: "plan.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: planId,
        threadId,
        runId: null,
        nodeId: NodeId.make("node:implement-plan"),
        kind: "proposed_plan",
        status: "active",
        markdown: "# Plan\n\n1. Do the thing.",
      },
    });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("implement-plan"),
      threadId,
      messageId: MessageId.make("implement-plan-input"),
      text: "Implement the plan.",
      attachments: [],
      sourcePlanRef: { threadId, planId },
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    assert.equal((yield* projections.getPlan(threadId, planId))?.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles only the stopped run's background work, once", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-binding");
    const providerThreadId = ProviderThreadId.make("provider-thread:settle-binding");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-binding"),
      threadId,
      projectId: ProjectId.make("project:settle-binding"),
      title: "Settle binding",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("settle-binding:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const commandItem = (ordinal: number) => TurnItemId.make(`turn-item:settle-binding:${ordinal}`);
    for (const ordinal of [1, 2]) {
      const runId = RunId.make(`run:settle-binding:${ordinal}`);
      const attemptId = RunAttemptId.make(`attempt:settle-binding:${ordinal}`);
      const nodeId = NodeId.make(`node:settle-binding:${ordinal}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:settle-binding:${ordinal}`);
      yield* projections.apply({
        id: EventId.make(`settle-binding:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:settle-binding:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:attempt:${ordinal}`),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:turn:${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: commandItem(ordinal),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 10,
          status: "running",
          title: `Background command ${ordinal}`,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: `sleep ${ordinal}`,
        },
      });
    }
    const itemStatuses = Effect.map(projections.getThreadProjection(threadId), (projection) =>
      projection.turnItems
        .flatMap((item) => (item.type === "command_execution" ? [`${item.id}:${item.status}`] : []))
        .toSorted(),
    );
    const settle = {
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-run-1:background-work-settled"),
      threadId,
      providerThreadId,
      providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
    } as const;
    yield* orchestrator.dispatch(settle);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
    ]);

    const emptySettle = {
      ...settle,
      commandId: CommandId.make("stop-run-1-again:background-work-settled"),
    };
    const first = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(first.storedEvents, 0);
    yield* projections.apply({
      id: EventId.make("settle-binding:item:late"),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make("run:settle-binding:1"),
      occurredAt: now,
      payload: {
        id: commandItem(3),
        threadId,
        runId: RunId.make("run:settle-binding:1"),
        nodeId: NodeId.make("node:settle-binding:1"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 30,
        status: "running",
        title: "Late background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 3",
      },
    });
    const replayed = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(replayed.storedEvents, 0);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
      `${commandItem(3)}:running`,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps delegated child pull-request links independent of the parent", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:parent-pr");
    const projectId = ProjectId.make("project:parent-pr");
    const parentPullRequest = {
      projectId,
      repository: "pingdotgg/t3code",
      number: 123,
      url: "https://github.com/pingdotgg/t3code/pull/123",
    };
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-parent-pr"),
      threadId: parentThreadId,
      projectId,
      title: "Parent with a linked PR",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature/parent-pr",
      worktreePath: "/repo-worktree",
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("link-parent-pr"),
      threadId: parentThreadId,
      linkedPullRequest: parentPullRequest,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-parent-pr"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:parent-pr"),
      text: "Delegate a review",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parent = yield* projections.getThreadProjection(parentThreadId);
    const parentRun = parent.runs[0]!;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-parent-pr"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review the changes",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.withTracer(tracer));
    // The child thread is created by this command; a failed span here reads as an error in traces.
    assert.deepEqual(failedSpans, []);
    const updatedParent = yield* projections.getThreadProjection(parentThreadId);
    assert.deepEqual(updatedParent.subagents[0]!.modelSelection, modelSelection);
    const childThreadId = updatedParent.subagents[0]!.childThreadId!;
    const child = yield* projections.getThreadProjection(childThreadId);
    assert.isNull(child.thread.linkedPullRequest);
    assert.deepEqual(child.thread.pullRequests, []);
    assert.equal(child.thread.branch, parent.thread.branch);
    assert.equal(child.thread.worktreePath, parent.thread.worktreePath);
    assert.equal(child.thread.lineage.parentThreadId, parentThreadId);

    const childPullRequest = {
      ...parentPullRequest,
      number: 456,
      url: "https://github.com/pingdotgg/t3code/pull/456",
    };
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("link-child-pr"),
      threadId: childThreadId,
      linkedPullRequest: childPullRequest,
    });
    const linkedChild = yield* projections.getThreadProjection(childThreadId);
    assert.deepEqual(linkedChild.thread.linkedPullRequest, childPullRequest);
    assert.deepEqual(
      linkedChild.thread.pullRequests?.map((link) => link.number),
      [456],
    );
    const parentAfterChildLink = yield* projections.getThreadProjection(parentThreadId);
    assert.deepEqual(parentAfterChildLink.thread.linkedPullRequest, parentPullRequest);
    assert.deepEqual(parentAfterChildLink.thread.pullRequests, parent.thread.pullRequests);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop ends a stuck native subagent that shares the parent's live session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const threadId = ThreadId.make("thread:stuck-native");
    const childThreadId = ThreadId.make("thread:stuck-native-child");
    const sessionId = ProviderSessionId.make("session:stuck-native");
    const providerThreadId = ProviderThreadId.make("provider-thread:stuck-native");
    const childProviderThreadId = ProviderThreadId.make("provider-thread:stuck-native-child");
    const providerTurnId = ProviderTurnId.make("provider-turn:stuck-native");
    const runId = RunId.make("run:stuck-native");
    const attemptId = RunAttemptId.make("attempt:stuck-native");
    const nodeId = NodeId.make("node:stuck-native");
    const subagentId = NodeId.make("node:stuck-native-subagent");
    const now = yield* DateTime.now;
    const providerInstanceId = instanceId;
    const { driver } = adapter;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stuck-native"),
      threadId,
      projectId: ProjectId.make("project:stuck-native"),
      title: "Stuck native subagent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* providerSessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    const base = { threadId, occurredAt: now };
    for (const [id, appThreadId] of [
      [providerThreadId, threadId],
      [childProviderThreadId, childThreadId],
    ] as const) {
      yield* projections.apply({
        ...base,
        id: EventId.make(`stuck-native:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId,
          providerSessionId: sessionId,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("message:stuck-native"),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:attempt"),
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
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    const subagent = {
      threadId,
      runId,
      origin: "provider_native",
      driver,
      providerInstanceId,
      providerThreadId: childProviderThreadId,
      childThreadId,
      prompt: "",
      title: "worker",
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:subagent"),
      type: "subagent.updated",
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: nodeId,
        createdBy: "agent",
        nativeTaskRef: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:item"),
      type: "turn-item.updated",
      runId,
      payload: {
        ...subagent,
        id: TurnItemId.make("turn-item:stuck-native"),
        type: "subagent",
        subagentId,
        nodeId: subagentId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-stuck-native"),
      threadId,
      providerThreadId,
      providerTurnId,
    });
    const { turnItems } = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
      ["interrupted"],
    );
  }).pipe(Effect.provide(layerLiveSessionTest)),
);

it.effect("wakes the parent once when its delegated task asks a question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:question-parent"),
      text: "Delegate the research",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const requestEvent = (
      eventId: string,
      requestId: string,
      responseCapability: "live" | "message" = "message",
      kind: "user_input" | "command" = "user_input",
      run = childRun,
    ) =>
      ({
        id: EventId.make(eventId),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(requestId),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability:
            responseCapability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("session:question") }
              : { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const question = requestEvent("event:question", "request:question", "live");
    const asyncQuestion = requestEvent("event:async-question", "request:async-question");
    const answered = requestEvent("event:answered", "request:answered", "live");
    const approval = requestEvent("event:approval", "request:approval", "message", "command");
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [question, asyncQuestion, answered, approval],
    });

    yield* reactor.handle(question);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some(
        (message) => message.notification !== undefined,
      ),
    );
    yield* reactor.handle(asyncQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      1,
    );
    yield* reactor.handle(asyncQuestion);
    yield* reactor.handle(answered);
    yield* eventSink.write({
      events: [
        {
          ...answered,
          id: EventId.make("event:answered-resolved"),
          payload: { ...answered.payload, status: "resolved", resolvedAt: now },
        },
      ],
    });
    yield* reactor.handle(answered);
    yield* reactor.handle(approval);

    const wakes = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.include(wakes[0]?.text, "asked a question and is still working");
    assert.deepEqual(
      wakes.map((message) => message.notification),
      [
        {
          source: {
            kind: "delegated_task",
            taskIds: [task.id],
            childThreadId: task.childThreadId!,
          },
          outcome: "updated",
          summary: 'Delegated task "Research the sources" has a question',
        },
      ],
    );

    const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === wakes[0]!.id,
    )!;
    assert.equal(wakeRun.status, "queued");
    const resolved = {
      ...asyncQuestion,
      id: EventId.make("event:question-resolved"),
      payload: { ...asyncQuestion.payload, status: "resolved" as const, resolvedAt: now },
    };
    yield* eventSink.write({ events: [resolved] });
    yield* reactor.handle(resolved);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === wakeRun.id,
      )?.status,
      "cancelled",
    );
    const parentCompleted = {
      id: EventId.make("event:question-parent-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    for (const status of [
      "preparing",
      "starting",
      "running",
      "queued",
      "cancelled",
      "rolled_back",
      "interrupted",
    ] as const) {
      yield* reactor.handle({ ...parentCompleted, payload: { ...parentRun, status } });
    }
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
      2,
    );
    yield* eventSink.write({ events: [parentCompleted] });
    for (const state of ["disposed", "pending"] as const) {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:question-task-${state}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...task,
              // The child's question can reach the store before the task leaves idle.
              status: "idle",
              completionDelivery: { state, observedByRunId: null },
            },
          },
        ],
      });
      yield* reactor.handle(parentCompleted);
      if (state === "disposed") {
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
          2,
        );
      }
    }
    yield* reactor.handle(parentCompleted);
    const caughtUp = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.equal(caughtUp.length, 2);
    assert.equal(
      caughtUp.filter((message) => message.text.includes(`requestId ${question.payload.id}.`))
        .length,
      1,
    );
    assert.include(caughtUp[1]?.text, "is blocked on a question");
    assert.isFalse(
      caughtUp.some((message) => message.text.includes(`requestId ${answered.payload.id}.`)),
    );
    yield* reactor.handle(question);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      2,
    );
    const terminalQuestion = requestEvent(
      "event:terminal-question",
      "request:terminal-question",
      "live",
    );
    yield* eventSink.write({ events: [terminalQuestion] });
    yield* reactor.handle(terminalQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      3,
    );
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:question-parent-running-again"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "running", completedAt: null },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("terminal-question-wait-ended"),
      parentThreadId,
      taskId: task.id,
      completionWake: "always",
    });
    const upgradedQuestion = requestEvent(
      "event:upgraded-question",
      "request:upgraded-question",
      "live",
    );
    yield* eventSink.write({ events: [upgradedQuestion] });
    yield* reactor.handle(upgradedQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      4,
    );
    const waitDelivered = requestEvent("event:wait-delivered", "request:wait-delivered", "live");
    const waitDeliveredParentCompleted = {
      ...parentCompleted,
      id: EventId.make("event:wait-delivered-parent-completed"),
    };
    yield* eventSink.write({ events: [waitDelivered, waitDeliveredParentCompleted] });
    yield* reactor.handle(waitDeliveredParentCompleted);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some((message) =>
        message.text.includes(`requestId ${waitDelivered.payload.id}.`),
      ),
    );
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:question-followup"),
      events: [
        {
          id: EventId.make("event:question-child-completed"),
          type: "run.updated",
          threadId: task.childThreadId!,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
        {
          id: EventId.make("event:question-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "Sources researched.",
            completedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("question-followup"),
      threadId: task.childThreadId!,
      messageId: MessageId.make("message:question-followup"),
      text: "Check the sources again",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:question-followup",
    )!;
    assert.isDefined(followup.delegatedTaskId);
    assert.notEqual(followup.delegatedTaskId, task.id);
    const followupQuestion = requestEvent(
      "event:followup-question",
      "request:followup-question",
      "live",
      "user_input",
      followup,
    );
    yield* eventSink.write({ events: [followupQuestion] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
      "messages",
    ])).messages.find((message) =>
      message.text.includes(`requestId ${followupQuestion.payload.id}`),
    )!;
    assert.deepEqual(followupWake.notification?.source, {
      kind: "delegated_task",
      taskIds: [followup.delegatedTaskId],
      childThreadId: task.childThreadId!,
    });
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("an interrupted task dismisses only its own question, without reading old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:interrupted-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-interrupted-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:interrupted"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-interrupted-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:interrupted-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-interrupted-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    const threadId = subagents[0]!.childThreadId!;
    const child = yield* projections.getThreadRecords(threadId, ["runs", "nodes"]);
    const run = child.runs[0]!;
    const rootNode = child.nodes.find((node) => node.id === run.rootNodeId)!;
    const earlierRunId = RunId.make("run:earlier");
    const earlierNodeId = NodeId.make("node:earlier");
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { seconds: 1 });
    const question = (id: string, nodeId: NodeId) => ({
      id: RuntimeRequestId.make(id),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: now,
      resolvedAt: null,
    });
    const event = { threadId, occurredAt: now };
    // The run listener skips reconcile commands, so the recovery below finishes the task.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:interrupted"),
      events: [
        {
          ...event,
          id: EventId.make("event:earlier-node"),
          type: "node.updated",
          runId: earlierRunId,
          nodeId: earlierNodeId,
          payload: {
            ...rootNode,
            id: earlierNodeId,
            rootNodeId: earlierNodeId,
            runId: earlierRunId,
            status: "completed",
            completedAt: now,
          },
        },
        {
          ...event,
          id: EventId.make("event:own-question"),
          type: "runtime-request.updated",
          runId: run.id,
          payload: question("request:own", rootNode.id),
        },
        {
          ...event,
          id: EventId.make("event:earlier-question"),
          type: "runtime-request.updated",
          runId: earlierRunId,
          payload: question("request:earlier", earlierNodeId),
        },
        {
          ...event,
          id: EventId.make("event:interrupted"),
          type: "run.updated",
          runId: run.id,
          occurredAt: later,
          payload: { ...run, status: "interrupted", startedAt: now, completedAt: later },
        },
      ],
    });
    // Reading either of these rows fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
      VALUES ('request:obsolete', ${threadId}, ${rootNode.id}, 'command', 'resolved',
        '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('node:obsolete', ${threadId}, ${run.id}, ${rootNode.id}, 'tool_call', 'completed',
        '{"obsolete":true}')`;

    yield* orchestrator.recoverDelegatedTasks;
    const task = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    assert.equal(task.subagents[0]?.status, "interrupted");
    const status = (id: string) =>
      projections
        .getRuntimeRequest(threadId, RuntimeRequestId.make(id))
        .pipe(Effect.map((request) => request?.status));
    assert.equal(yield* status("request:own"), "resolved");
    assert.equal(yield* status("request:earlier"), "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ending a wait on or stopping a subagent does not read old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:ended-wait-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-ended-wait-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:ended-wait"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-ended-wait-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:ended-wait-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-ended-wait-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    // A message of a long-finished run; reading it fails, so a bounded upgrade never does.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
(message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
VALUES ('obsolete-message', ${parentThreadId}, 'old-run', 'assistant', 0,
  '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const childThreadId = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
      .subagents[0]!.childThreadId!;
    const addOldRun = (threadId: ThreadId) =>
      sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${`old-run:${threadId}`}, ${threadId}, 0, 'codex', 'completed',
          '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const removeOldRuns = sql`DELETE FROM orchestration_v2_projection_runs
      WHERE run_id LIKE 'old-run:%'`;
    const stop = (id: string, subagentId: NodeId) =>
      orchestrator
        .dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(id),
          threadId: parentThreadId,
          runId: parentRun.id,
          subagentId,
        })
        .pipe(
          Effect.map(({ storedEvents }) =>
            storedEvents.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
          ),
        );
    const readTask = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents[0]!));
    const endWait = (id: string) =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "delegated_task.wake-policy",
          commandId: CommandId.make(id),
          parentThreadId,
          taskId: (yield* readTask).id,
          completionWake: "always",
        });
        return yield* readTask;
      });
    const running = yield* endWait("end-wait-running-task");
    assert.equal(running.completionWake, "always");
    // The child started for this task, so stopping the child ends it.
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-running-task", running.id), []);
    yield* removeOldRuns;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:ended-wait-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            ...running,
            completionWake: "settled_only",
            status: "completed",
            result: "Proof",
            completedAt: now,
          },
        },
      ],
    });
    const finished = yield* endWait("end-wait-finished-task");
    assert.equal(finished.completionDelivery?.state, "claimed");
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-finished-task", finished.id), ["completed"]);
    yield* removeOldRuns;

    // A follow-up's task is ended by its own run, until the child loses that run's binding.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("follow-up-ended-wait"),
      threadId: childThreadId,
      messageId: MessageId.make("message:ended-wait-follow-up"),
      text: "One more thing",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followUp = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:ended-wait-follow-up",
    )!;
    yield* addOldRun(parentThreadId);
    assert.deepEqual(yield* stop("stop-follow-up", followUp.delegatedTaskId!), []);
    const { delegatedTaskId, ...unboundRun } = followUp;
    const event = { threadId: parentThreadId, runId: parentRun.id, occurredAt: now };
    yield* projections.apply({
      ...event,
      id: EventId.make("event:ended-wait-unbound"),
      type: "run.updated",
      threadId: childThreadId,
      runId: followUp.id,
      payload: unboundRun,
    });
    assert.deepEqual(yield* stop("stop-orphaned-follow-up", delegatedTaskId!), ["cancelled"]);

    // A native stop goes to the latest turn of the provider thread its run used.
    const driver = ProviderDriverKind.make("claudeAgent");
    const providerThreadId = ProviderThreadId.make("provider-thread:native-stop:1");
    const sessionId = ProviderSessionId.make("session:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:run"),
      type: "run.updated",
      payload: { ...parentRun, providerThreadId },
    });
    for (const id of [providerThreadId, ProviderThreadId.make("provider-thread:native-stop:2")]) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: parentThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      for (const ordinal of id === providerThreadId ? [1, 2] : [3]) {
        yield* projections.apply({
          ...event,
          id: EventId.make(`event:${id}:turn:${ordinal}`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${id}:turn:${ordinal}`),
            providerThreadId: id,
            nodeId: parentRun.rootNodeId!,
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
      }
    }
    yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"obsolete":true}'
      WHERE provider_turn_id = ${`${providerThreadId}:turn:1`}`;
    const nativeId = NodeId.make("node:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:subagent"),
      type: "subagent.updated",
      payload: {
        ...running,
        id: nativeId,
        origin: "provider_native",
        driver,
        childThreadId: null,
        nativeTaskRef: { driver, nativeId: "native-task", strength: "strong" },
      },
    });
    assert.deepEqual(yield* stop("stop-native", nativeId), ["running"]);
    assert.deepEqual(
      (yield* outbox.listByCommandId(CommandId.make("stop-native"))).map(({ request }) => request),
      [
        {
          type: "provider-turn.interrupt",
          providerSessionId: sessionId,
          providerThreadId,
          providerTurnId: ProviderTurnId.make(`${providerThreadId}:turn:2`),
          subagent: { id: nativeId, nativeTaskId: "native-task" },
        },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "drops a stale question wake (missed terminal event: %s)",
  (missedEvent) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("thread:stale-question-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-stale-question-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:stale-question"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-stale-question-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:stale-question-parent"),
        text: "Delegate the proof",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-stale-question-task"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Capture the proof",
        completionWake: "settled_only",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
      const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
        .runs[0]!;
      const now = yield* DateTime.now;
      const question = {
        id: EventId.make("event:stale-question"),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stale-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({ events: [question] });
      yield* reactor.handle(question);
      const wake = (yield* projections.getThreadRecords(parentThreadId, [
        "messages",
      ])).messages.find((message) => message.notification !== undefined)!;
      const wakeRun = () =>
        projections
          .getThreadRecords(parentThreadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === wake.id)));
      assert.equal((yield* wakeRun())?.status, "queued");

      // The child finishes without ever resolving its message-capability question.
      const childCompleted = {
        id: EventId.make("event:stale-question-child-completed"),
        type: "run.updated",
        threadId: task.childThreadId!,
        runId: childRun.id,
        occurredAt: now,
        payload: { ...childRun, status: "completed", completedAt: now },
      } satisfies OrchestrationV2DomainEvent;
      const taskCompleted = {
        id: EventId.make("event:stale-question-task-completed"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...task, status: "completed", result: "Proof captured.", completedAt: now },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:stale-question"),
        events: [childCompleted, taskCompleted],
      });
      yield* reactor.handle(childCompleted);
      if (missedEvent) {
        // An acknowledged result drops the task from the parent's command projection.
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("ack-stale-question-task"),
          parentThreadId,
          taskId: task.id,
          observedByRunId: parentRun.id,
        });
        // Persisted terminal state can predate the reactor subscription after restart.
        yield* projections.apply({
          id: EventId.make("event:stale-question-parent-finished"),
          type: "run.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-stale-question"),
          threadId: parentThreadId,
        });
      } else {
        yield* reactor.handle(taskCompleted);
      }
      assert.equal((yield* wakeRun())?.status, "cancelled");
      if (missedEvent) {
        const before = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.length;
        const delayedQuestion = {
          ...question,
          id: EventId.make("event:delayed-question"),
          payload: { ...question.payload, id: RuntimeRequestId.make("request:delayed-question") },
        };
        yield* eventSink.write({ events: [delayedQuestion] });
        yield* reactor.handle(delayedQuestion);
        // A stale delivery is accepted without starting work, not rejected.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("stale-question-redelivery"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:stale-question-redelivery"),
          text: "Answer the delegated question",
          notification: {
            source: {
              kind: "delegated_task",
              taskIds: [task.id],
              childThreadId: task.childThreadId!,
            },
            outcome: "updated",
            summary: "Delegated task has a question",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.length,
          before,
        );
        return;
      }

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("stale-question-followup"),
        threadId: task.childThreadId!,
        messageId: MessageId.make("message:stale-question-followup"),
        text: "Capture another proof",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const followup = (yield* projections.getThreadRecords(task.childThreadId!, [
        "runs",
      ])).runs.find((run) => run.userMessageId === "message:stale-question-followup")!;
      const followupQuestion = {
        ...question,
        id: EventId.make("event:stale-question-followup"),
        runId: followup.id,
        payload: {
          ...question.payload,
          id: RuntimeRequestId.make("request:stale-question-followup"),
          nodeId: followup.rootNodeId!,
        },
      };
      yield* eventSink.write({ events: [followupQuestion] });
      yield* reactor.handle(followupQuestion);
      const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
        "runs",
      ])).runs.find(
        (run) =>
          run.userMessageId ===
          `message:delegated-task-question:${parentThreadId}:${followupQuestion.payload.id}`,
      )!;
      assert.equal(followupWake.status, "queued");
      yield* reactor.handle(taskCompleted);
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.id === followupWake.id,
        )?.status,
        "queued",
      );
      yield* projections.apply({
        id: EventId.make("event:followup-question-parent-finished"),
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parentRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-followup-question"),
        threadId: parentThreadId,
      });
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (run) => run.id === followupWake.id,
        )?.status,
        "starting",
      );
    }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect.each(["after deletion", "concurrently"] as const)(
  "preserves distinct provider-thread records when importing the same native session %s",
  (scenario) =>
    Effect.gen(function* () {
      const firstRead = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const original = ThreadId.make("thread:native-import-original");
      const testLayer =
        scenario === "after deletion"
          ? layerTest
          : makeTestLayer((store) => ({
              ...store,
              hasProviderThread: (threadId, providerThreadId) =>
                store
                  .hasProviderThread(threadId, providerThreadId)
                  .pipe(
                    Effect.tap(() =>
                      threadId === original
                        ? Deferred.succeed(firstRead, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseFirst)),
                          )
                        : Effect.void,
                    ),
                  ),
            }));
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const replacement = ThreadId.make("thread:native-import-replacement");
        const ref = {
          driver: adapter.driver,
          nativeId: "native-reimport",
          strength: "strong",
        } as const;
        const create = (threadId: ThreadId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:native-reimport"),
            title: "Imported session",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            importedNativeThread: { ref },
          });

        let originalProviderThreadId: ProviderThreadId | undefined;
        if (scenario === "after deletion") {
          yield* create(original);
          const beforeDeletion = yield* projections.getThreadRecords(original, ["providerThreads"]);
          originalProviderThreadId = beforeDeletion.providerThreads[0]?.id;
          yield* orchestrator.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete:native-import-original"),
            threadId: original,
          });
          yield* create(replacement);
        } else {
          const first = yield* create(original).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(firstRead);
          const second = yield* create(replacement).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
        }

        const retained = yield* projections.getThreadRecords(original, ["providerThreads"]);
        const imported = yield* projections.getThreadRecords(replacement, ["providerThreads"]);
        assert.lengthOf(retained.providerThreads, 1);
        assert.lengthOf(imported.providerThreads, 1);
        if (scenario === "after deletion") {
          assert.equal(retained.providerThreads[0]?.id, originalProviderThreadId);
        }
        assert.equal(retained.thread.activeProviderThreadId, retained.providerThreads[0]?.id);
        assert.notEqual(imported.providerThreads[0]?.id, retained.providerThreads[0]?.id);
        assert.equal(imported.thread.activeProviderThreadId, imported.providerThreads[0]?.id);
        assert.deepEqual(imported.providerThreads[0]?.nativeThreadRef, ref);
      }).pipe(Effect.provide(testLayer));
    }),
);

it.effect.each([false, true])("rejects thread.create for an existing id (deleted: %s)", (deleted) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:duplicate-create:${deleted}`);
    const create = {
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      importedNativeThread: {
        ref: { driver: adapter.driver, nativeId: "native-original", strength: "strong" },
      },
    } as const;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator.dispatch(create).pipe(Effect.withTracer(tracer));
    // The id check expects a miss; a failed span there reads as an error in Tempo.
    assert.deepEqual(failedSpans, []);
    if (deleted) {
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`delete:${threadId}`),
        threadId,
      });
    }
    const before = yield* projections.getThread(threadId);
    assert.isNotNull(before.activeProviderThreadId);
    assert.equal(before.deletedAt !== null, deleted);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    yield* TestClock.adjust("1 second");
    const duplicate = {
      ...create,
      commandId: CommandId.make(`duplicate:${threadId}`),
      title: "Replacement",
      importedNativeThread: undefined,
    };
    const outcome = yield* orchestrator.dispatch(duplicate).pipe(Effect.result);
    assert.ok(Result.isFailure(outcome), "duplicate create must be rejected");
    const refused = outcome.failure;
    assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
    assert.equal(refused.message, `Thread ${threadId} already exists. Use a new thread id.`);
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
    const retried = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
    assert.equal(retried._tag, "OrchestratorCommandPreviouslyRejectedError");
    assert.include(retried.message, refused.message);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a new thread and delegates work without reading the parent's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:long-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:long-parent"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-long-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:long-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parent = yield* projections.getThreadRecords(parentThreadId, [
      "runs",
      "attempts",
      "providerThreads",
    ]);
    const parentRun = parent.runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-parent");
    const nativeRef = (nativeId: string) => ({
      driver: adapter.driver,
      nativeId,
      strength: "strong" as const,
    });
    for (const event of [
      {
        type: "provider-thread.updated",
        payload: { ...parent.providerThreads[0]!, nativeThreadRef: nativeRef("native:parent") },
      },
      // A steered run: its attempt points at a provider turn that another attempt started.
      {
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId: parentRun.providerThreadId!,
          nodeId: parentRun.rootNodeId!,
          runAttemptId: null,
          nativeTurnRef: nativeRef("native:parent:turn"),
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      { type: "run-attempt.updated", payload: { ...parent.attempts[0]!, providerTurnId } },
    ] as const) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:long-parent:${event.type}`),
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
      });
    }

    // Exclude the recovery work around these operations.
    const measuredSpans = [
      "orchestrationV2.dispatch.delegatedTaskRequest",
      "orchestrationV2.dispatch.createdThreadRecord",
      "Orchestrator.finalizeAppOwnedSubagent",
      "test.followUp",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (measuredSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-long-parent"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(recordStatements);
    const started = yield* projections.getThreadRecords(parentThreadId, ["subagents", "turnItems"]);
    const task = started.subagents[0]!;
    const childThreadId = task.childThreadId!;
    assert.equal(
      started.turnItems.find((item) => item.type === "subagent")?.providerTurnId,
      providerTurnId,
    );
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "contextTransfers"]);
    const spawnPoint = child.contextTransfers[0]?.sourcePoint;
    assert.deepEqual(
      [spawnPoint?.providerThreadRef, spawnPoint?.providerTurnRef],
      [nativeRef("native:parent"), nativeRef("native:parent:turn")],
    );
    const recorded = yield* orchestrator
      .dispatch({
        type: "thread.created.record",
        commandId: CommandId.make("record-created-thread"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        targetThreadId: childThreadId,
        targetRunId: child.runs[0]!.id,
      })
      .pipe(recordStatements);
    assert.deepInclude(recorded.storedEvents[0]?.event.payload, {
      type: "thread_created",
      providerTurnId,
      targetRunId: child.runs[0]!.id,
    });

    // The run listener skips reconcile commands, so the recovery below finishes the task here.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:long-parent"),
      events: [
        {
          id: EventId.make("event:long-parent:child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(recordStatements);
    const finished = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "nodes",
      "turnItems",
      "runs",
    ]);
    assert.deepEqual(
      [
        finished.subagents[0]?.status,
        finished.subagents[0]?.completionDelivery?.state,
        finished.nodes.find((node) => node.id === task.id)?.status,
        finished.turnItems.find((item) => item.type === "subagent")?.status,
        finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
      ],
      ["completed", "claimed", "completed", "completed", [task.id]],
    );

    // A person's follow-up to the finished child binds a new task to the parent's running run.
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up-long-parent"),
        threadId: childThreadId,
        messageId: MessageId.make("message:long-parent:follow-up"),
        text: "One more thing",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.withSpan("test.followUp"), recordStatements);
    const followedUp = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "turnItems",
    ]);
    const followUp = followedUp.subagents.find((candidate) => candidate.id !== task.id);
    assert.deepEqual(
      [
        followUp?.runId,
        followedUp.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === followUp?.id,
        )?.providerTurnId,
      ],
      [parentRun.id, providerTurnId],
    );

    // SQLite VM steps must stay flat as parent history grows. Exclude the counts that number
    // the task and its wake, which walk one index.
    const copyPath = "file:/delegated-task-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const reads = statements.filter(
      ([query]) => /^\s*(SELECT|WITH)\b/.test(query) && !query.includes("COUNT(*)"),
    );
    const readSteps = () =>
      reads.reduce((steps, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return steps + statement.stat("vmStep");
      }, 0);
    const shortSteps = readSteps();
    assert.isAbove(shortSteps, 0);
    const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `CASE WHEN ${column} = '${parentThreadId}' THEN ${column} ELSE ${column} || ':history:' || history.n END`
          : column === "ordinal"
            ? "ordinal + history.n"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 300)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history
        WHERE '${parentThreadId}' IN (${columns.filter((column) => column.endsWith("thread_id")).join(", ")})`);
    };
    addHistory("nodes", "node_id");
    addHistory("turn_items", "turn_item_id", ["node_id"]);
    addHistory("subagents", "subagent_id", ["child_thread_id"]);
    addHistory("context_transfers", "context_transfer_id", [
      "source_thread_id",
      "target_thread_id",
    ]);
    addHistory("runs", "run_id");
    // The history's runs have ended; only the parent's own run is still going.
    copy.exec(`UPDATE orchestration_v2_projection_runs
      SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:history:%'`);
    addHistory("run_attempts", "attempt_id", ["run_id"]);
    addHistory("messages", "message_id");
    addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
    assert.isAtMost(readSteps(), shortSteps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a secret and a link card without reading the thread's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-cards");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-cards"),
      threadId,
      projectId: ProjectId.make("project:long-cards"),
      title: "Cards",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-long-cards"),
      threadId,
      messageId: MessageId.make("message:long-cards"),
      text: "Ask for a token and a link",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-cards");
    yield* projections.apply({
      id: EventId.make("event:long-cards:provider-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const cardSpans = [
      "orchestrationV2.dispatch.secretRequestRecord",
      "orchestrationV2.dispatch.linkRequestRecord",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (cardSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    const card = {
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId!,
      reason: "Needed for the work",
    };
    yield* orchestrator
      .dispatch({
        ...card,
        type: "secret_request.record",
        commandId: CommandId.make("record-long-cards:secret"),
        turnItemId: TurnItemId.make("item:long-cards:secret"),
        label: "Token",
        secretStatus: "pending",
      })
      .pipe(recordStatements);
    yield* orchestrator
      .dispatch({
        ...card,
        type: "link_request.record",
        commandId: CommandId.make("record-long-cards:link"),
        turnItemId: TurnItemId.make("item:long-cards:link"),
        url: "https://example.test",
        linkStatus: "pending",
      })
      .pipe(recordStatements);
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["secret_request", "link_request"],
    });
    assert.deepEqual(
      turnItems.map((item) => [item.type, item.providerTurnId]),
      [
        ["secret_request", providerTurnId],
        ["link_request", providerTurnId],
      ],
    );

    // A card reads its own run, so the rows and VM steps of its reads, which are deterministic,
    // must stay flat on a copy where the thread has thousands of older runs.
    const copyPath = "file:/card-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const replay = () =>
      statements
        .filter(([query]) => /^\s*(SELECT|WITH)\b/.test(query))
        .reduce(
          (total, [query, params]) => {
            const statement = copy.prepare(query);
            const rows = statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return {
              rows: total.rows + rows.length,
              steps: total.steps + statement.stat("vmStep"),
            };
          },
          { rows: 0, steps: 0 },
        );
    const short = replay();
    const history: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
      ["runs", "run_id", []],
      ["run_attempts", "attempt_id", ["run_id"]],
      ["nodes", "node_id", ["run_id"]],
      ["provider_turns", "provider_turn_id", ["run_attempt_id"]],
    ];
    for (const [table, key, renamed] of history) {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `${column} || ':history:' || history.n`
          : column === "ordinal"
            ? "ordinal + history.n"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 2000)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history WHERE thread_id = '${threadId}'`);
    }
    const long = replay();
    assert.equal(long.rows, short.rows);
    assert.isAtMost(long.steps, short.steps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays a thread.create receipt without changing the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:create-receipt-replay");
    const create = {
      type: "thread.create",
      commandId: CommandId.make("create:receipt-replay"),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    } as const;
    const original = yield* orchestrator.dispatch(create);
    const before = yield* projections.getThread(threadId);
    const replayed = yield* orchestrator.dispatch(create);
    assert.equal(replayed.sequence, original.sequence);
    // Marked so client analytics do not count the retry again.
    assert.deepEqual(replayed, { ...original, replayed: true });
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), original.sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("explicit settle clears snooze atomically and stays idempotent after re-snoozing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:settle-snoozed");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-snoozed"),
      threadId,
      projectId: ProjectId.make("project:settle-snoozed"),
      title: "Snoozed thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const now = yield* DateTime.now;
    const settledAt = DateTime.add(now, { seconds: 1 });
    const snoozedUntil = DateTime.add(now, { hours: 1 });
    for (const round of [1, 2]) {
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze-before-settle-${round}`),
        threadId,
        snoozedUntil: DateTime.formatIso(snoozedUntil),
      });
      assert.deepInclude(yield* projections.getThread(threadId), {
        snoozedUntil,
        snoozedAt: yield* DateTime.now,
      });
      yield* TestClock.adjust("1 second");
      const commandId = CommandId.make(`settle-snoozed-${round}`);
      yield* orchestrator.dispatch({ type: "thread.settle", commandId, threadId });
      const expected = {
        settledOverride: "settled",
        settledAt,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt: yield* DateTime.now,
      } as const;
      const committed = yield* events.readByCommandId({ commandId }).pipe(Stream.runCollect);
      assert.lengthOf(committed, 1);
      assert.equal(committed[0]?.event.type, "thread.settled");
      assert.deepInclude(committed[0]?.event.payload, expected);
      const settled = yield* projections.getThreadShell(threadId);
      assert.deepInclude(settled, expected);
      assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, expected);

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-again-${round}`),
        threadId,
      });
      assert.deepEqual(yield* projections.getThreadShell(threadId), settled);
    }
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle-after-snooze"),
      threadId,
      reason: "user",
    });
    const active = {
      settledOverride: "active",
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
    } as const;
    assert.deepInclude(yield* projections.getThreadShell(threadId), active);
    assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, active);

    // Undo of a settle restores the cleared Active anchor instead of stamping a new one.
    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-before-undo-${restoreUnsettledAt}`),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`undo-settle-${restoreUnsettledAt}`),
        threadId,
        reason: "user",
        restoreUnsettledAt,
      });
      assert.deepInclude(yield* projections.getThreadShell(threadId), {
        ...active,
        unsettledAt: restoreUnsettledAt === null ? null : now,
      });
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a snooze when a live question is cancelled or an approval is answered", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    for (const kind of ["user_input", "command"] as const) {
      const threadId = ThreadId.make(`thread:snoozed-live-${kind}`);
      const requestId = RuntimeRequestId.make(`request:snoozed-live-${kind}`);
      const sessionId = ProviderSessionId.make(`session:snoozed-live-${kind}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create-snoozed-live-${kind}`),
        threadId,
        projectId: ProjectId.make("project:snoozed-live"),
        title: "Deferred question",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze-live-${kind}`),
        threadId,
        snoozedUntil: "2099-07-25T09:00:00.000Z",
      });
      const before = yield* projections.getThread(threadId);
      yield* projections.apply({
        id: EventId.make(`attach-snoozed-live-${kind}`),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make(`request-snoozed-live-${kind}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId: NodeId.make(`node:snoozed-live-${kind}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const commandId = CommandId.make(`respond-snoozed-live-${kind}`);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        decision: kind === "user_input" ? "cancel" : "accept",
      });
      const after = yield* projections.getThread(threadId);
      assert.deepEqual(after.snoozedUntil, before.snoozedUntil);
      assert.deepEqual(after.snoozedAt, before.snoozedAt);
      assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "resolved");
      assert.equal(
        (yield* outbox.listByCommandId(commandId))[0]?.request.type,
        "runtime-request.respond",
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("dispatch records the command outcome and its duration", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const successes = Metric.value(
      Metric.withAttributes(orchestrationCommandsTotal, {
        commandType: "thread.create",
        outcome: "success",
      }),
    );
    const durations = Metric.value(
      Metric.withAttributes(orchestrationCommandDuration, { commandType: "thread.create" }),
    );
    const successesBefore = (yield* successes).count;
    const durationsBefore = (yield* durations).count;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-dispatch-metrics"),
      threadId: ThreadId.make("thread:dispatch-metrics"),
      projectId: ProjectId.make("project:dispatch-metrics"),
      title: "Dispatch metrics",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    assert.strictEqual((yield* successes).count - successesBefore, 1);
    assert.strictEqual((yield* durations).count - durationsBefore, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a user message dispatched first stays run 1 when its lineage read is slow", () => {
  const threadId = ThreadId.make("thread:dispatch-order");
  // A file database serves projection reads from a reader worker, so the lineage read a user
  // dispatch makes before taking the thread lock can yield. This gate holds it open instead.
  const lineageReadEntered = Deferred.makeUnsafe<void>();
  const lineageReadRelease = Deferred.makeUnsafe<void>();
  let gateArmed = false;
  const layerGatedLineageRead = ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-order" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getThread: (id) => {
          if (!gateArmed || id !== threadId) return store.getThread(id);
          gateArmed = false;
          return Deferred.succeed(lineageReadEntered, undefined).pipe(
            Effect.andThen(Deferred.await(lineageReadRelease)),
            Effect.andThen(store.getThread(id)),
          );
        },
      }),
    },
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-dispatch-order"),
      threadId,
      projectId: ProjectId.make("project:dispatch-order"),
      title: "Dispatch order",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const message = (id: string, createdBy: "user" | "agent") =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: id,
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy,
        creationSource: createdBy === "user" ? "web" : "server",
      });

    gateArmed = true;
    const user = yield* message("message:user-first", "user").pipe(Effect.forkChild);
    yield* Deferred.await(lineageReadEntered);
    // Agent messages skip the lineage read, so this one would take a free thread lock first.
    const agent = yield* message("message:agent-second", "agent").pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(lineageReadRelease, undefined);
    yield* Fiber.join(agent);
    yield* Fiber.join(user);

    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.userMessageId),
      [MessageId.make("message:user-first"), MessageId.make("message:agent-second")],
    );
  }).pipe(Effect.provide(layerGatedLineageRead));
});

const finishedThreadToSettle = Effect.fn(function* (threadId: ThreadId, queueWake: boolean) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:settle-long-history"),
    title: "Long history",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (name: string, createdBy: "user" | "agent") =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${name}:${threadId}`),
      text: name,
      attachments: [],
      dispatchMode: { type: createdBy === "user" ? "start_immediately" : "queue_after_active" },
      createdBy,
      creationSource: "server",
    });
  yield* send("work", "user");
  if (queueWake) yield* send("wake", "agent");
  const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
  const completedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  yield* projections.apply({
    id: EventId.make(`event:finish:${threadId}`),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: completedAt,
    payload: { ...run, status: "completed", startedAt: completedAt, completedAt },
  });
  // Older than the run above; reading either row fails.
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2025-01-01T00:00:00.000Z',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
    VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  return run;
});

it.effect.each(["thread.settle", "thread.auto-settle"] as const)(
  "%s does not read finished runs or answered requests",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:settle-long-history");
      yield* finishedThreadToSettle(threadId, false);
      const base = { commandId: CommandId.make("settle-long-history"), threadId };
      yield* orchestrator.dispatch(
        type === "thread.settle"
          ? { type, ...base }
          : { type, ...base, snapshotAt: (yield* projections.getThread(threadId)).updatedAt },
      );
      assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("background work blocks settling when an automatic message is queued after it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-under-queue");
    const run = yield* finishedThreadToSettle(threadId, true);
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:settle-under-queue"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:settle-under-queue"),
        threadId,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1000,
        status: "running",
        title: "Background task",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "task",
        input: {},
      },
    });
    const blocked = yield* orchestrator
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-under-queue"),
        threadId,
      })
      .pipe(Effect.flip);
    assert.include(String(blocked.cause), "still running background agents or commands");
    assert.isNull((yield* projections.getThread(threadId)).settledOverride);
  }).pipe(Effect.provide(layerTest)),
);

const checkQueueAndStopReads = (type: "thread.stop" | "run.interrupt") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-history-reads");
    const driver = ProviderDriverKind.make("codex");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-history-reads"),
      threadId,
      projectId: ProjectId.make("project:long-history-reads"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:long-history-reads");
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 4,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const dispatch = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch:long-history-reads:${name}`),
        threadId,
        messageId: MessageId.make(`message:long-history-reads:${name}`),
        // A compacting target lets promote skip it without a live provider session.
        text: name === "active" ? "/compact" : `Request ${name}`,
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
    const nextOrdinal = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly ordinal: number }>`
        SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      return row!.ordinal;
    });
    // Settled history: each run leaves completed leaf nodes, tool output and a reply.
    for (const name of ["1", "2", "3", "active"]) {
      yield* dispatch(name);
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const active = name === "active";
      yield* projections.apply({
        id: EventId.make(`event:long-history-reads:${name}:run`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          providerThreadId,
          status: active ? "running" : "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: active ? null : now,
        },
      });
      if (active) continue;
      for (const kind of ["tool_call", "assistant_message"] as const) {
        const nodeId = NodeId.make(`node:long-history-reads:${name}:${kind}`);
        yield* projections.apply({
          id: EventId.make(`event:${nodeId}`),
          type: "node.updated",
          threadId,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: run.id,
            rootNodeId: run.rootNodeId!,
            parentNodeId: run.rootNodeId,
            kind,
            status: "completed",
            countsForRun: false,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
      }
      const replyId = MessageId.make(`message:long-history-reads:${name}:reply`);
      yield* projections.apply({
        id: EventId.make(`event:${replyId}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: replyId,
          threadId,
          runId: run.id,
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text: `Reply ${name}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const itemBase = {
        threadId,
        runId: run.id,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      for (const item of [
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:command`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:tool_call`),
          ordinal: yield* nextOrdinal,
          title: "command",
          type: "command_execution" as const,
          input: "cat build.log",
        },
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:reply`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          ordinal: yield* nextOrdinal,
          title: null,
          type: "assistant_message" as const,
          messageId: replyId,
          text: `Reply ${name}`,
          streaming: false,
        },
      ]) {
        yield* projections.apply({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          nodeId: item.nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const activeRun = runs.at(-1)!;
    const oldRun = runs[0]!;
    // Stop needs a live provider turn to interrupt.
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:active-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:long-history-reads"),
        providerThreadId,
        nodeId: activeRun.rootNodeId!,
        runAttemptId: activeRun.activeAttemptId!,
        nativeTurnRef: { driver, nativeId: "native:long-history-reads", strength: "strong" },
        ordinal: 4,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const stopReads: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      // Row reads and the message-ordering pass; a MAX(ordinal) probe reads one index entry.
      if (/_(nodes|turn_items)\b/.test(compiled[0]) && /payload_json|GROUP BY/.test(compiled[0])) {
        statements.push(compiled);
      }
      if (
        /^\s*SELECT payload_json\s+FROM orchestration_v2_projection_(runs|messages)\b/.test(
          compiled[0],
        )
      ) {
        stopReads.push(compiled);
      }
      return Effect.succeed(statement);
    };
    const historyWalks = Effect.fnUntraced(function* (commandType: string) {
      const walks: Array<string> = [];
      for (const [query, params] of statements.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        for (const { detail } of plan) {
          // A history-sized read: an ordering pass over every message item for a narrowed
          // message read, or a node/turn-item row search bounded by nothing but the thread.
          // Walking only a covering index's ids reads no payloads.
          if (
            (detail.includes("TEMP B-TREE FOR GROUP BY") && query.includes("json_each")) ||
            (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
              !detail.includes("USING COVERING INDEX") &&
              // Partial index holding only failed errors, or the full message-ordering pass.
              !detail.includes("failed_error_idx") &&
              !(detail.includes("message_ordinal_idx") && !query.includes("json_each"))) ||
            // Every active run in the environment, not only this thread's.
            /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
            // A status-filtered read that fetches every typed row to check its status.
            (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
              query.includes("status IN"))
          ) {
            walks.push(`${commandType}: ${detail}\n  in: ${query.replace(/\s+/g, " ").trim()}`);
          }
        }
      }
      return walks;
    });
    const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Statement.CurrentTransformer, observe));

    const expectBoundedReads = Effect.fnUntraced(function* (commandType: string) {
      const unbounded: Array<string> = [];
      for (const [query, params] of stopReads.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        if (
          plan.some(({ detail }) => /^SEARCH .*(runs|messages) .*\(thread_id=\?\)$/.test(detail))
        ) {
          unbounded.push(query.replace(/\s+/g, " ").trim());
        }
      }
      assert.deepEqual(unbounded, [], `${commandType} read every run or user message`);
    });

    yield* observed(dispatch("queued"));
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(queuedRun.status, "queued");
    stopReads.length = 0;
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:long-history-reads"),
        threadId,
        runId: queuedRun.id,
        text: "Request queued, edited",
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.edit")));
    yield* expectBoundedReads("queued-run.edit");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote:long-history-reads"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
    // The reads after it belong to the interrupt that restarts the run.
    assert.include(
      stopReads.find(([query]) => query.includes("_messages"))?.[0],
      "run_id IN",
      "steering read every user message",
    );
    yield* dispatch("cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(cancelledRun.status, "queued");
    statements.splice(0);
    stopReads.length = 0;
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("reorder:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
        beforeRunId: null,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.reorder")));
    yield* expectBoundedReads("queued-run.reorder");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    yield* expectBoundedReads("queued-run.cancel");
    const commandId = CommandId.make(`${type}:long-history-reads`);
    const result = yield* observed(
      type === "thread.stop"
        ? orchestrator.dispatch({ type, commandId, threadId })
        : orchestrator
            .interruptRunFollowingRestart({
              type,
              commandId,
              threadId,
              runId: activeRun.id,
              holdQueue: true,
            })
            .pipe(Effect.map(({ dispatch }) => dispatch!)),
    );
    assert.isTrue(
      result.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
      ),
    );
    for (const [query, params] of stopReads) {
      const rows = yield* sql.unsafe<{ payload_json: string }>(query, params);
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json);
        assert.notInclude([oldRun.id, oldRun.userMessageId], payload.id, type);
      }
    }
    walks.push(...(yield* historyWalks(type)));

    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.messages.filter((message) => message.role === "user").map((message) => message.text),
      [
        "Request 1",
        "Request 2",
        "Request 3",
        "/compact",
        "Request cancelled",
        "Request queued, edited",
      ],
    );
    assert.deepEqual(
      after.providerThreads.map((providerThread) => providerThread.id),
      [providerThreadId],
    );
    assert.deepEqual(walks, [], walks.join("\n"));
  }).pipe(Effect.provide(layerTest));

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "queue commands and %s do not walk a long thread's history",
  checkQueueAndStopReads,
);

it.effect.each(["stopped", "completed"] as const)(
  "a worktree handoff that lands after its caller %s moves the thread without resuming it",
  (callerEnded) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`thread:handoff-${callerEnded}`);
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create-handoff-${callerEnded}`),
        threadId,
        projectId: ProjectId.make(`project:handoff-${callerEnded}`),
        title: "Worktree handoff",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch-handoff-${callerEnded}`),
        threadId,
        messageId: MessageId.make(`message:handoff-${callerEnded}`),
        text: "Move to a worktree",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = (yield* projections.getThreadProjection(threadId)).runs[0]!;
      if (callerEnded === "stopped") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-handoff-${callerEnded}`),
          threadId,
        });
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:handoff-${callerEnded}`),
              type: "run.updated",
              threadId,
              runId: caller.id,
              occurredAt: now,
              payload: {
                ...caller,
                status: "completed",
                queuePosition: null,
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`bind-handoff-${callerEnded}`),
        threadId,
        worktreePath: "/worktrees/handoff",
        continuation: {
          messageId: MessageId.make(`continue-handoff-${callerEnded}`),
          resumeRunId: caller.id,
        },
      });
      const after = yield* projections.getThreadProjection(threadId);
      assert.equal(after.thread.worktreePath, "/worktrees/handoff");
      assert.lengthOf(after.runs, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a running provider-turn update reads only the thread's queued and running runs", () =>
  Effect.gen(function* () {
    const runsReads = yield* Deferred.make<ReturnType<Statement.Statement<unknown>["compile"]>>();
    let armed = false;
    // The deferred-steer reactor runs in a fiber forked by the layer, so observe at layer level.
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      return armed && /FROM orchestration_v2_projection_runs\b/.test(compiled[0])
        ? Deferred.succeed(runsReads, compiled).pipe(Effect.as(statement))
        : Effect.succeed(statement);
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:deferred-steer-reads");
      const driver = ProviderDriverKind.make("codex");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-deferred-steer-reads"),
        threadId,
        projectId: ProjectId.make("project:deferred-steer-reads"),
        title: "Deferred steer reads",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch:deferred-steer-reads"),
        threadId,
        messageId: MessageId.make("message:deferred-steer-reads"),
        text: "Request",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const providerThreadId = ProviderThreadId.make("provider-thread:deferred-steer-reads");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:deferred-steer-reads:run"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, providerThreadId, status: "running", queuePosition: null },
          },
        ],
      });
      armed = true;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:deferred-steer-reads:turn"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("provider-turn:deferred-steer-reads"),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId!,
              nativeTurnRef: {
                driver,
                nativeId: "native:deferred-steer-reads",
                strength: "strong",
              },
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      const [query, params] = yield* Deferred.await(runsReads);
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      // Every run the thread ever had, when only queued steers and the running run matter.
      assert.isFalse(
        plan.some(({ detail }) => /^SEARCH .*runs.* \(thread_id=\?\)$/.test(detail)),
        `${plan.map(({ detail }) => detail).join("\n")}\n  in: ${query.replace(/\s+/g, " ").trim()}`,
      );
    }).pipe(
      Effect.provide(
        layerTest.pipe(Layer.provide(Layer.succeed(Statement.CurrentTransformer, observe))),
      ),
    );
  }),
);

it.effect(
  "a delegated child's run end reads the parent's runs no matter how many deliveries it has open",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:busy-coordinator");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-busy-coordinator"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:busy-coordinator"),
        title: "Coordinator",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-busy-coordinator"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:busy-coordinator"),
        text: "Delegate the work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-busy-coordinator"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
        .subagents[0]!;
      const childThreadId = task.childThreadId!;
      const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;

      const runReads: Array<string> = [];
      const recordRunReads = Effect.provideService(
        Statement.CurrentTransformer,
        (statement, _make, _fiber, _span) => {
          const [query, params] = statement.compile();
          if (
            query.includes("FROM orchestration_v2_projection_runs") &&
            params.includes(parentThreadId)
          )
            runReads.push(query);
          return Effect.succeed(statement);
        },
      );
      const captureReads = Effect.gen(function* () {
        runReads.length = 0;
        yield* orchestrator
          .recoverDelegatedTask(childThreadId, { completedRunId: childRun.id })
          .pipe(recordRunReads);
        return runReads.length;
      });
      const quietParent = yield* captureReads;

      // Completion wakes queued behind the coordinator's own work, each with a delivery still open.
      for (let index = 0; index < 40; index++) {
        const runId = RunId.make(`run:busy-coordinator:wake:${index}`);
        yield* projections.apply({
          id: EventId.make(`event:busy-coordinator:wake:${index}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId,
          occurredAt: now,
          payload: {
            ...parentRun,
            id: runId,
            ordinal: parentRun.ordinal + index + 1,
            status: "queued",
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: {
                generation: 1,
                messageId: MessageId.make(`message:busy-coordinator:wake:${index}`),
                taskIds: [NodeId.make(`task:busy-coordinator:other:${index}`)],
              },
            },
          },
        });
      }
      assert.equal(yield* captureReads, quietParent);
    }).pipe(Effect.provide(layerTest)),
);

/** A copy of `value` whose `id` getter counts its reads. */
const countingIdReads = <T extends { readonly id: string }>(
  value: T,
  reads: { count: number },
): T =>
  Object.defineProperty({ ...value }, "id", {
    enumerable: true,
    get: () => {
      reads.count += 1;
      return value.id;
    },
  });

// The owner's active attempt is the newest and no provider turn is tagged with it, so the lookup
// falls back to the turn the attempt names. The last two turns are untagged and share one id.
it.each([
  { ownerAttempt: "names no provider turn", providerTurnId: null, findsFirstLegacy: false },
  {
    ownerAttempt: "names a provider turn listed twice",
    providerTurnId: "legacy",
    findsFirstLegacy: true,
  },
  { ownerAttempt: "is missing", providerTurnId: null, findsFirstLegacy: false },
] as const)(
  "finds a run's provider turn in at most 2·(T + A) id reads when its attempt $ownerAttempt",
  ({ ownerAttempt, providerTurnId, findsFirstLegacy }) => {
    const size = 2_000;
    const reads = { count: 0 };
    const providerThreadId = ProviderThreadId.make("provider-thread:lookup");
    const attempts = Array.from({ length: size }, (_, index) =>
      countingIdReads<OrchestrationV2RunAttempt>(
        {
          id: RunAttemptId.make(`attempt:lookup:${index}`),
          runId: RunId.make(`run:lookup:${index}`),
          attemptOrdinal: 1,
          rootNodeId: NodeId.make(`node:lookup:${index}`),
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId:
            index < size - 1
              ? ProviderTurnId.make(`provider-turn:lookup:${index}`)
              : providerTurnId === null
                ? null
                : ProviderTurnId.make(`provider-turn:lookup:${providerTurnId}`),
          reason: "initial",
          status: index < size - 1 ? "completed" : "pending",
          startedAt: null,
          completedAt: null,
        },
        reads,
      ),
    );
    const providerTurns = Array.from({ length: size }, (_, index) => {
      const untagged = index >= size - 2;
      return countingIdReads<OrchestrationV2ProviderTurn>(
        {
          id: ProviderTurnId.make(`provider-turn:lookup:${untagged ? "legacy" : index}`),
          providerThreadId,
          nodeId: NodeId.make(`node:lookup:${index}`),
          runAttemptId: untagged ? null : RunAttemptId.make(`attempt:lookup:${index}`),
          nativeTurnRef: null,
          ordinal: index + 1,
          status: "completed",
          startedAt: null,
          completedAt: null,
        },
        reads,
      );
    });
    const owner: OrchestrationV2Run = {
      id: RunId.make(`run:lookup:${size - 1}`),
      threadId: ThreadId.make("thread:lookup"),
      ordinal: size,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("message:lookup"),
      rootNodeId: NodeId.make(`node:lookup:${size - 1}`),
      activeAttemptId:
        ownerAttempt === "is missing"
          ? RunAttemptId.make("attempt:lookup:missing")
          : RunAttemptId.make(`attempt:lookup:${size - 1}`),
      status: "starting",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };

    const turn = Orchestrator.providerTurnForRun({ attempts, providerTurns }, owner);

    assert.strictEqual(turn, findsFirstLegacy ? providerTurns[size - 2] : undefined);
    assert.isAtMost(reads.count, 2 * (size + size));
  },
);

it.effect(
  "binding a worktree while a run is active does not detach the run's provider session",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:bind-active");
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make("session:bind-active");
      const providerThreadId = ProviderThreadId.make("provider-thread:bind-active");
      const runId = RunId.make("run:bind-active");
      const nodeId = NodeId.make("node:bind-active");
      const attemptId = RunAttemptId.make("attempt:bind-active");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-bind-active"),
        threadId,
        projectId: ProjectId.make("project:bind-active"),
        title: "Bind active",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* projections.apply({
        id: EventId.make("bind-active:session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: adapter.driver,
            nativeId: "native:bind-active",
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:bind-active"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:bind-active"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      // Launch-time worktree preparation binds the worktree after a message already started run 1.
      const commandId = CommandId.make("bind-active:workspace");
      yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          worktreePath: "/repo-worktrees/t3-bind-active",
        })
        .pipe(Effect.result);

      const detaches = (yield* outbox.listByCommandId(commandId)).filter(
        (effect) => effect.request.type === "provider-session.detach",
      );
      assert.deepEqual(
        detaches.map((effect) => effect.request),
        [],
        "the running turn's session must not be unloaded mid-turn; its completion would never arrive",
      );
      const run = (yield* projections.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === runId,
      );
      assert.equal(run?.status, "running");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message waits for the worktree a launch is still preparing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const threadId = ThreadId.make("thread:send-before-bind");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-send-before-bind"),
      threadId,
      projectId: ProjectId.make("project:send-before-bind"),
      title: "Send before bind",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const release = yield* tracker.holdWorkspace(threadId);

    const sent = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-before-bind"),
        threadId,
        messageId: MessageId.make("message:send-before-bind"),
        text: "Run pwd",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).runs, []);

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("send-before-bind:workspace"),
      threadId,
      worktreePath: "/repo-worktrees/t3-send-before-bind",
    });
    yield* release;
    yield* Fiber.join(sent);

    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.worktreePath, "/repo-worktrees/t3-send-before-bind");
    assert.lengthOf(projection.runs, 1);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect("queues a send behind a run whose instance was removed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:removed-instance");
    const providerThreadId = ProviderThreadId.make("provider-thread:removed-instance");
    const removed = ProviderInstanceId.make("removedSeat");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-removed-instance"),
      threadId,
      projectId: ProjectId.make("project:removed-instance"),
      title: "Removed instance",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("removed-instance:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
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
      },
    });
    for (const [ordinal, status, selection] of [
      [1, "running", modelSelection],
      [2, "queued", { instanceId: removed, model: modelSelection.model }],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`removed-instance:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: RunId.make(`run:removed-instance:${ordinal}`),
          threadId,
          ordinal,
          providerInstanceId: selection.instanceId,
          modelSelection: selection,
          providerThreadId,
          userMessageId: MessageId.make(`message:removed-instance:${ordinal}`),
          rootNodeId: NodeId.make(`node:removed-instance:${ordinal}`),
          activeAttemptId: RunAttemptId.make(`attempt:removed-instance:${ordinal}`),
          status,
          queuePosition: status === "queued" ? 1 : null,
          requestedAt: now,
          startedAt: status === "running" ? now : null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }

    const messageId = MessageId.make("message:removed-instance:send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-removed-instance"),
      threadId,
      messageId,
      text: "Report back",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "agent",
      creationSource: "mcp",
    });

    const sent = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === messageId,
    );
    assert.equal(sent?.status, "queued");
    assert.equal(sent?.modelSelection.instanceId, instanceId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a live question answer keyed by an unknown question id", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:unknown-answer-key");
    const sessionId = ProviderSessionId.make("session:unknown-answer-key");
    const requestId = RuntimeRequestId.make("request:unknown-answer-key");
    const nodeId = NodeId.make("node:unknown-answer-key");
    const questionId = "To test the fix live, I need to restart Helium. Should I restart Helium?";
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unknown-answer-key"),
      threadId,
      projectId: ProjectId.make("project:unknown-answer-key"),
      title: "Unknown answer key",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:unknown-answer-key"),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: questionId,
            header: "Helium",
            question: questionId,
            options: [
              { label: "Continue", description: "Continue" },
              { label: "Stop", description: "Stop" },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    const commandId = CommandId.make("respond-unknown-answer-key");
    const result = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        answers: { [`"${questionId}"`]: "Continue" },
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(result));
    assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "pending");
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a live question's answer after the provider reports it resolved", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:live-answer-kept");
    const sessionId = ProviderSessionId.make("session:live-answer-kept");
    const requestId = RuntimeRequestId.make("request:live-answer-kept");
    const nodeId = NodeId.make("node:live-answer-kept");
    const itemId = TurnItemId.make("item:live-answer-kept");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-live-answer-kept"),
      threadId,
      projectId: ProjectId.make("project:live-answer-kept"),
      title: "Live answer kept",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const pendingRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "live" as const, providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const pendingItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request" as const,
      requestId,
      questions: [
        {
          id: "colour",
          header: "Colour",
          question: "Which colour should the button be?",
          options: [
            { label: "Red", description: "Red" },
            { label: "Green", description: "Green" },
          ],
          multiSelect: false,
        },
      ],
    };
    yield* projections.apply({
      id: EventId.make("live-answer-kept:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: pendingRequest,
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: pendingItem,
    });
    const answers = { colour: "Green" };
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("respond-live-answer-kept"),
      threadId,
      requestId,
      answers,
      createdBy: "user",
      creationSource: "web",
    });

    // A live adapter (Pi) reports the resolution from its own copy of the request and item.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("live-answer-kept:provider-request-resolved"),
          type: "runtime-request.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingRequest, status: "resolved", resolvedAt: now },
        },
        {
          id: EventId.make("live-answer-kept:provider-item-completed"),
          type: "turn-item.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingItem, status: "completed", completedAt: now, updatedAt: now },
        },
      ],
    });

    assert.deepEqual((yield* projections.getRuntimeRequest(threadId, requestId))?.answers, answers);
    const projection = yield* projections.getThreadProjection(threadId);
    const reply = projection.messages.find((message) => message.role === "user");
    assert.equal(reply?.text, "Which colour should the button be?\nGreen");
    assert.equal(reply?.createdBy, "user");
    assert.equal(reply?.creationSource, "web");
    assert.isTrue(
      projection.turnItems.some(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.messageId === reply?.id &&
          candidate.createdBy === "user",
      ),
    );
    const item = projection.turnItems.find((candidate) => candidate.id === itemId);
    assert.equal(item?.type, "user_input_request");
    if (item?.type === "user_input_request") {
      assert.deepEqual(item.questionAnswer?.answers, answers);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("deletes a thread without reading its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:delete-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-delete-long-history"),
      threadId,
      projectId: ProjectId.make("project:delete-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Rows of a long-finished run; reading them fails, so a bounded delete never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-tool-call', ${threadId}, 'old-run', 'old-node', 'tool_call', 'completed',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-long-history"),
      threadId,
    });
    assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("snoozes a thread without reading its finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:snooze-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-snooze-long-history"),
      threadId,
      projectId: ProjectId.make("project:snooze-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-snooze-long-history"),
      threadId,
      messageId: MessageId.make("message:snooze-long-history"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    // Older than the run above; reading either row fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze-long-history"),
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
    });
    assert.isNotNull((yield* projections.getThread(threadId)).snoozedUntil);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("control commands do not read finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const sourceProjectId = ProjectId.make("project:control-guards-source");
    const targetProjectId = ProjectId.make("project:control-guards-target");
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    const threadId = ThreadId.make("thread:control-guards-history");
    const workspaceRoot = process.cwd();

    for (const projectId of [sourceProjectId, targetProjectId]) {
      yield* sql`INSERT INTO projection_projects (
          project_id, title, has_custom_title, workspace_root, default_model_selection_json,
          default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
          tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, ${projectId}, 0, ${workspaceRoot}, NULL,
          'local', 0, NULL, NULL, '[]',
          '[]', NULL, NULL, ${nowIso}, ${nowIso}, NULL
        )`;
    }

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-control-guards-history"),
      threadId,
      projectId: sourceProjectId,
      title: "Control guards",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("control-guards-session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderSessionId.make("session:control-guards"),
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: workspaceRoot,
        model: modelSelection.model,
        capabilities: {
          ...CodexProviderCapabilitiesV2,
          sessions: {
            ...CodexProviderCapabilitiesV2.sessions,
            supportsRuntimeModeSwitchInSession: false,
          },
        },
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    // Unfiltered reads decode these rows and fail.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;

    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("runtime-mode-control-guards"),
      threadId,
      runtimeMode: "approval-required",
    });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("model-switch-control-guards"),
      threadId,
      modelSelection: { instanceId: otherInstanceId, model: modelSelection.model },
    });
    yield* orchestrator.dispatch({
      type: "thread.project.adopt-folder",
      commandId: CommandId.make("adopt-folder-control-guards"),
      threadId,
      projectId: targetProjectId,
    });

    const updated = yield* projections.getThread(threadId);
    assert.equal(updated.runtimeMode, "approval-required");
    assert.equal(updated.providerInstanceId, otherInstanceId);
    assert.equal(updated.projectId, targetProjectId);
  }).pipe(
    Effect.provide(
      makeTestLayer(undefined, adapter, {
        ...adapter,
        instanceId: ProviderInstanceId.make("codex-other"),
      }),
    ),
  ),
);

/** A thread whose stable run sits below 25 failed ones. */
const forkSourceThread = Effect.fn(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make("thread:fork-source");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-fork-source"),
    threadId,
    projectId: ProjectId.make("project:fork-source"),
    title: "Fork source",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send-fork-source"),
    threadId,
    messageId: MessageId.make("message:fork-source"),
    text: "Work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs, attempts, providerThreads } = yield* projections.getThreadRecords(threadId, [
    "runs",
    "attempts",
    "providerThreads",
  ]);
  const now = yield* DateTime.now;
  const run = {
    ...runs[0]!,
    status: "completed" as const,
    checkpointId: CheckpointId.make("checkpoint:fork-source"),
    startedAt: now,
    completedAt: now,
  };
  const attempt = attempts[0]!;
  const turnId = ProviderTurnId.make("provider-turn:fork-source");
  yield* projections.apply({
    id: EventId.make("fork-source:run"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: run,
  });
  yield* projections.apply({
    id: EventId.make("fork-source:attempt"),
    type: "run-attempt.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...attempt, providerTurnId: turnId },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      ...providerThreads[0]!,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native:fork", strength: "strong" },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:turn"),
    type: "provider-turn.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: turnId,
      providerThreadId: attempt.providerThreadId,
      nodeId: attempt.rootNodeId,
      runAttemptId: attempt.id,
      nativeTurnRef: { driver: adapter.driver, nativeId: "native:fork-turn", strength: "strong" },
      ordinal: 3,
      status: "completed",
      startedAt: now,
      completedAt: now,
      tokenUsage: { usedTokens: 1234, updatedAt: DateTime.formatIso(now) },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:checkpoint"),
    type: "checkpoint.captured",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: run.checkpointId,
      threadId,
      scopeId: CheckpointScopeId.make("checkpoint-scope:fork-source"),
      runId: run.id,
      nodeId: attempt.rootNodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: run.ordinal,
      ref: CheckpointRef.make("refs/t3/fork-source"),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  yield* sql`WITH RECURSIVE copies(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM copies WHERE i < 25
    )
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    SELECT 'failed-' || i, thread_id, ordinal + i, provider, 'failed', requested_at, completed_at,
      json_set(payload_json, '$.id', 'failed-' || i, '$.ordinal', ordinal + i, '$.status', 'failed')
    FROM copies, orchestration_v2_projection_runs WHERE run_id = ${run.id}`;
  return { threadId, run };
});

it.effect.each<{
  readonly from: "run" | "checkpoint" | "latest_stable";
  readonly sideChat?: boolean;
}>([{ from: "run" }, { from: "checkpoint" }, { from: "latest_stable", sideChat: true }])(
  "forks a long thread from its source run: %j",
  (scenario) => {
    const providerCalls: Array<unknown> = [];
    const layer = makeTestLayer(undefined, {
      ...liveSessionAdapter,
      openSession: (input) =>
        liveSessionAdapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            forkThread: (fork) =>
              Effect.sync(() => {
                providerCalls.push({
                  forkedFromTurnId: fork.providerTurnId,
                  sourceTurnIds: fork.sourceProviderTurns?.map((turn) => turn.id),
                });
                return {
                  ...fork.sourceProviderThread,
                  id: ProviderThreadId.make("provider-thread:forked"),
                  appThreadId: fork.targetThreadId,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver: adapter.driver,
                    nativeId: "native:forked",
                    strength: "strong" as const,
                  },
                };
              }),
            startTurn: (turn) =>
              Effect.sync(() => {
                providerCalls.push({
                  startedText: turn.message.text.split("\n").at(-1),
                  nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId,
                });
              }),
          })),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, run } = yield* forkSourceThread();
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
      SELECT 'before-source', thread_id, provider_thread_id, node_id, 1, status,
        json_set(payload_json, '$.id', 'before-source', '$.ordinal', 1, '$.runAttemptId', NULL)
      FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
      // Older than every run a fork needs, or rolled back; reading any of these fails.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}'),
        ('rolled-back-run', ${threadId}, -1, 'codex', 'rolled_back', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'obsolete-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}'),
        ('rolled-back-attempt', ${threadId}, 'rolled-back-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'rolled_back', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
        payload_json)
      VALUES ('obsolete-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'obsolete-attempt', 0, 'completed', '{"obsolete":true}'),
        ('rolled-back-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'rolled-back-attempt', 2, 'completed', '{"obsolete":true}')`;
      const targetThreadId = ThreadId.make("thread:fork-target");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork-long-thread"),
        sourceThreadId: threadId,
        targetThreadId,
        sourcePoint:
          scenario.from === "run"
            ? { type: "run", runId: run.id }
            : scenario.from === "checkpoint"
              ? { type: "checkpoint", checkpointId: run.checkpointId }
              : { type: "latest_stable" },
        ...(scenario.sideChat ? { sideChat: true } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const { contextTransfers } = yield* projections.getThreadRecords(targetThreadId, [
        "contextTransfers",
      ]);
      assert.lengthOf(contextTransfers, 1);
      assert.deepInclude(contextTransfers[0]?.sourcePoint, {
        threadId,
        runId: run.id,
        checkpointId: run.checkpointId,
        providerTurnRef: {
          driver: adapter.driver,
          nativeId: "native:fork-turn",
          strength: "strong",
        },
      });
      assert.equal(contextTransfers[0]?.sourceTokenUsage?.usedTokens, 1234);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-long-fork"),
        threadId: targetThreadId,
        messageId: MessageId.make("message:long-fork"),
        text: "What changed?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // The source's own start is still queued; only the fork's first turn is under test.
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`;
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(providerCalls, [
        {
          forkedFromTurnId: "provider-turn:fork-source",
          sourceTurnIds: ["before-source", "provider-turn:fork-source"],
        },
        { startedText: "What changed?", nativeThreadId: "native:forked" },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("starts an agent pull request watch without reading runs Stop cannot have reached", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:agent-watch-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-agent-watch-history"),
      threadId,
      projectId: ProjectId.make("project:agent-watch-history"),
      title: "Agent watch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // A run cancelled before it started is never the latest executed run; reading it fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json,
        provider_instance_id)
      VALUES ('never-started', ${threadId}, 1, 'codex', 'cancelled', '2026-12-01T00:00:00.000Z',
        '{"obsolete":true}', 'codex')`;
    const exit = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("agent-watch-history"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      }),
    );
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "checks steering once per running attempt and tolerates nested subagents without projections",
  () => {
    const warnings: Array<unknown> = [];
    const markerThreadId = ThreadId.make("thread:no-projection-marker");
    const endThreadId = ThreadId.make("thread:after-usage");
    const endRead = Deferred.makeUnsafe<void>();
    let markerReads = 0;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (threadId, fields, filter) =>
        store.getThreadRecords(threadId, fields, filter).pipe(
          Effect.ensuring(
            threadId === endThreadId
              ? Deferred.succeed(endRead, undefined)
              : Effect.sync(() => {
                  if (threadId === markerThreadId) markerReads++;
                }),
          ),
        ),
    })).pipe(
      Layer.provideMerge(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-no-projection-marker"),
        threadId: markerThreadId,
        projectId: ProjectId.make("project:no-projection"),
        title: "Marker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const runningTurn = (threadId: ThreadId, name: string) =>
        ({
          id: EventId.make(`event:no-projection:${name}`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`provider-turn:no-projection:${name}`),
            providerThreadId: ProviderThreadId.make(`provider-thread:no-projection:${name}`),
            nodeId: NodeId.make(`node:no-projection:${name}`),
            runAttemptId: RunAttemptId.make(`attempt:no-projection:${name}`),
            nativeTurnRef: {
              driver: adapter.driver,
              nativeId: `native:${name}`,
              strength: "strong",
            },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      // Provider-run subagents started by another subagent get no thread projection.
      yield* eventSink.write({
        events: [runningTurn(ThreadId.make("thread:subagent:nested"), "nested")],
      });
      // A running turn checks for parked messages once. Repeated usage does not
      // need another queue read, but a different attempt on the same thread does.
      const marker = runningTurn(markerThreadId, "marker");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:no-projection:run"),
            type: "run.created",
            threadId: markerThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:marker"),
              threadId: markerThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: marker.payload.providerThreadId,
              userMessageId: MessageId.make("message:marker"),
              rootNodeId: marker.payload.nodeId,
              activeAttemptId: marker.payload.runAttemptId,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          marker,
          {
            ...marker,
            id: EventId.make("event:usage"),
            payload: {
              ...marker.payload,
              tokenUsage: { usedTokens: 123, maxTokens: 1000, updatedAt: DateTime.formatIso(now) },
            },
          },
          runningTurn(markerThreadId, "replacement"),
          runningTurn(endThreadId, "end"),
        ],
      });
      yield* Deferred.await(endRead);
      yield* Effect.yieldNow;
      assert.equal(markerReads, 2);
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a delegated question reads neither the parent's nor the task's old records", () => {
  const parentThreadId = ThreadId.make("thread:answered-question-parent");
  const decodedParentRuns: Array<OrchestrationV2Run["status"]> = [];
  const layer = makeTestLayer((store) => ({
    ...store,
    getThreadRecords: (threadId, parts, filter) =>
      store.getThreadRecords(threadId, parts, filter).pipe(
        Effect.tap((records) =>
          Effect.sync(() => {
            if (threadId === parentThreadId && "runs" in records) {
              const { runs } = records as ProjectionStore.ProjectionRecords<"runs">;
              decodedParentRuns.push(...runs.map((run) => run.status));
            }
          }),
        ),
      ),
  }));
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-answered-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:answered-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-answered-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:answered-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-answered-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:answered-question"),
      type: "runtime-request.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:answered-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    // An older task of the parent and an older step of the child; reading either fails.
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
        completion_delivery_state, payload_json)
      VALUES ('obsolete-task', ${parentThreadId}, 'old-run', 'old-node', 'codex', 'app_owned',
        'completed', '2026-01-01T00:00:00.000Z', 'delivered', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-step', ${task.childThreadId!}, 'old-run', 'old-node', 'tool_call',
        'completed', '{"obsolete":true}')`;
    const wakeStatus = projections
      .getThreadRecords(parentThreadId, ["runs"])
      .pipe(
        Effect.map(
          ({ runs }) =>
            runs.find((run) => run.userMessageId.startsWith("message:delegated-task-question:"))
              ?.status,
        ),
      );
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    assert.equal(yield* wakeStatus, "queued");
    // A question answered before it ever woke the parent has nothing queued to cancel.
    const resolved = {
      ...question,
      id: EventId.make("event:answered-question-resolved"),
      payload: {
        ...question.payload,
        id: RuntimeRequestId.make("request:answered-before-wake"),
        status: "resolved" as const,
        resolvedAt: now,
      },
    };
    yield* eventSink.write({ events: [resolved] });

    decodedParentRuns.length = 0;
    yield* reactor.handle(resolved);
    assert.deepEqual(
      decodedParentRuns.filter((status) => status !== "queued"),
      [],
    );

    // Cancelling the wake reads the parent's tasks itself.
    yield* sql`DELETE FROM orchestration_v2_projection_subagents
      WHERE subagent_id = 'obsolete-task'`;
    const settled = {
      id: EventId.make("event:answered-question-settled"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Proof", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [settled] });
    yield* reactor.handle(settled);
    assert.equal(yield* wakeStatus, "cancelled");
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layer))));
});

it.effect.each(["cancels", "settles"] as const)(
  "keeps a parent run completed while its delivery %s",
  (step) => {
    const parentRead = Deferred.makeUnsafe<void>();
    const releaseRead = Deferred.makeUnsafe<void>();
    const threadId = ThreadId.make("thread:delivery-settlement-race");
    let deliveryRunId: RunId | undefined;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (id, fields, filter) =>
        store
          .getThreadRecords(id, fields, filter)
          .pipe(
            Effect.tap(() =>
              deliveryRunId !== undefined &&
              (step === "cancels"
                ? filter?.subagentRunIds !== undefined
                : filter?.runIds?.includes(deliveryRunId)) &&
              fields.some((field) => field === "subagents")
                ? Deferred.succeed(parentRead, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRead)),
                  )
                : Effect.void,
            ),
          ),
    }));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const completedAt = DateTime.add(now, { seconds: 5 });
      const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const user = { createdBy: "user", creationSource: "web" } as const;
      const message = { type: "message.dispatch", threadId, attachments: [] } as const;
      const runFor = (messageId: MessageId) =>
        projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)!));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:delivery-settlement-race"),
        threadId,
        projectId: ProjectId.make("project:delivery-settlement-race"),
        title: "Parent",
        modelSelection,
        branch: null,
        worktreePath: null,
        ...modes,
        ...user,
      });
      const parentMessageId = MessageId.make("message:delivery-settlement-race:parent");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:parent"),
        messageId: parentMessageId,
        text: "Delegate this",
        dispatchMode: { type: "start_immediately" },
      });
      const parent = yield* runFor(parentMessageId);
      // The second task keeps the cohort open after the first one's wake is cancelled.
      for (const name of ["finished", "running"]) {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate:delivery-settlement-race:${name}`),
          parentThreadId: threadId,
          parentRunId: parent.id,
          parentNodeId: parent.rootNodeId!,
          task: name,
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          ...modes,
        });
      }
      const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"]);
      const task = subagents.find((candidate) => candidate.prompt === "finished")!;
      const deliveryMessageId = MessageId.make("message:delivery-settlement-race:delivery");
      const cohort = {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [task.id] },
      } as const;
      const { delegatedCompletion: _, ...parentLifecycle } = parent;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:running"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: now,
            payload: {
              ...parentLifecycle,
              status: "running",
              startedAt: now,
              delegatedCompletion: cohort,
            },
          },
          {
            id: EventId.make("event:delivery-settlement-race:task"),
            type: "subagent.updated",
            threadId,
            runId: parent.id,
            nodeId: task.id,
            driver: task.driver,
            occurredAt: now,
            payload: {
              ...task,
              status: "completed",
              result: "Done",
              completedAt: now,
              completionDelivery: { state: "claimed", observedByRunId: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        ...message,
        commandId: CommandId.make("send:delivery-settlement-race:delivery"),
        messageId: deliveryMessageId,
        text: "Task finished",
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [task.id] },
      });
      deliveryRunId = (yield* runFor(deliveryMessageId)).id;
      const cancel = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel:delivery-settlement-race"),
          threadId,
          runId: deliveryRunId,
        })
        .pipe(Effect.forkChild);

      const deliverySettled = yield* eventSink
        .stream({ afterSequence: yield* eventSink.latestSequence(), eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === parent.id &&
              event.payload.delegatedCompletion?.delivery === null,
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(parentRead);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:completed"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: completedAt,
            payload: { ...parentLifecycle, status: "completed", startedAt: now, completedAt },
          },
        ],
      });
      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(cancel);
      yield* Fiber.join(deliverySettled);

      const settled = yield* runFor(parentMessageId);
      assert.equal(settled.status, "completed");
      assert.deepEqual(settled.completedAt, completedAt);
      assert.deepEqual(settled.delegatedCompletion, { ...cohort, delivery: null });

      const nextMessageId = MessageId.make("message:delivery-settlement-race:next");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:next"),
        messageId: nextMessageId,
        text: "Next message",
        dispatchMode: { type: "queue_after_active" },
      });
      assert.notEqual((yield* runFor(nextMessageId)).status, "queued");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps a used side chat without reading its history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:close-used-side-chat");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-used-side-chat"),
      threadId,
      projectId: ProjectId.make("project:close-used-side-chat"),
      title: "Side chat",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Decoding this row fails, so the used check must not read it.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('undecodable-message', ${threadId}, 'user', 0, '2026-01-01', '2026-01-01',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("close-used-side-chat"),
      threadId,
      onlyIfUnused: true,
    });
    assert.isNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake reads a delegated child's history only to join an open follow-up", () => {
  const historyReads: Array<ThreadId> = [];
  const layer = makeTestLayer((store) => ({
    ...store,
    getThreadRecords: (id, fields, filter) => {
      if (filter === undefined && fields.join() === "runs,providerThreads") historyReads.push(id);
      return store.getThreadRecords(id, fields, filter);
    },
  }));
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:wake-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-wake-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:wake"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-wake-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:wake-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-wake"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const tasks = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents));
    const original = (yield* tasks)[0]!;
    const childThreadId = original.childThreadId!;
    const closeTask = (task: typeof original) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`event:wake:close:${task.id}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: { ...task, status: "completed", result: "Done", completedAt: now },
          },
        ],
      });
    // The run listener skips reconcile commands, so the run's task stays open.
    const complete = (run: OrchestrationV2Run) =>
      eventSink.write({
        commandId: CommandId.make(`command:runtime-reconcile:${run.id}`),
        events: [
          {
            id: EventId.make(`event:wake:complete:${run.id}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
    const send = Effect.fnUntraced(function* (name: string, sender: "user" | "wake") {
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(sender === "user"
          ? { createdBy: "user", creationSource: "web" }
          : {
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Command finished",
              },
            }),
      });
      return storedEvents
        .flatMap(({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.threadId === childThreadId
            ? [event.payload]
            : [],
        )
        .at(-1)!;
    });
    const child = yield* projections.getThreadRecords(childThreadId, ["providerThreads", "runs"]);
    yield* complete(child.runs[0]!);

    const duringOriginal = yield* send("during-original", "wake");
    assert.isUndefined(duringOriginal.delegatedTaskId);
    assert.lengthOf(yield* tasks, 1);

    yield* complete(duringOriginal);
    yield* closeTask(original);
    const first = yield* send("after-original", "wake");
    assert.isDefined(first.delegatedTaskId);
    assert.notEqual(first.delegatedTaskId, original.id);

    assert.deepEqual(historyReads, []);
    const second = yield* send("user-follow-up", "user");
    yield* closeTask((yield* tasks).find((task) => task.id === second.delegatedTaskId)!);
    // The latest follow-up is closed, so the older open one is not joined.
    const third = yield* send("after-closed-follow-up", "wake");
    assert.lengthOf(yield* tasks, 4);
    assert.notInclude([first.delegatedTaskId, second.delegatedTaskId], third.delegatedTaskId);
    assert.equal((yield* send("joins-latest", "wake")).delegatedTaskId, third.delegatedTaskId);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:wake:held-work"),
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            pendingBackgroundTasks: [
              { taskId: "command", kind: "command", awaited: true, runId: first.id },
            ],
          },
        },
      ],
    });
    assert.equal((yield* send("joins-owner", "wake")).delegatedTaskId, first.delegatedTaskId);
    assert.isNotEmpty(historyReads);
    assert.isTrue(historyReads.every((id) => id === childThreadId));
    assert.lengthOf(yield* tasks, 4);
  }).pipe(Effect.provide(layer));
});
