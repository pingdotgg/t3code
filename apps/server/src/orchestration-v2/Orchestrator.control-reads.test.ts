import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  EventId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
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
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  WorkspaceRevisionId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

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
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (
  wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape,
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "control-reads" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
      },
    ),
  );
const layerTest = makeTestLayer();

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
        capabilities: CodexProviderCapabilities,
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
          capabilities: CodexProviderCapabilities,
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

it.effect("a change to a thread's tool overrides waits for its work and replaces its session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:tool-overrides");
    const sessionId = ProviderSessionId.make("session:tool-overrides");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-tool-overrides"),
      threadId,
      projectId: ProjectId.make("project:tool-overrides"),
      title: "Tools",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("session:tool-overrides"),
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
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const request = (status: "pending" | "resolved") =>
      projections.apply({
        id: EventId.make(`request:tool-overrides:${status}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("tool-overrides"),
          nodeId: NodeId.make("node:tool-overrides"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: {
            type: "live",
            providerSessionId: sessionId,
            supportsFeedback: false,
          },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const setOverrides = (commandId: CommandId) =>
      orchestrator.dispatch({
        type: "thread.tool-overrides.set",
        commandId,
        threadId,
        toolOverrides: { mcpServers: { github: true } },
      });

    yield* request("pending");
    const busy = CommandId.make("tool-overrides:busy");
    assert.isTrue(Result.isFailure(yield* setOverrides(busy).pipe(Effect.result)));
    assert.deepEqual(yield* outbox.listByCommandId(busy), []);

    yield* request("resolved");
    const changed = CommandId.make("tool-overrides:changed");
    yield* setOverrides(changed);
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).thread.toolOverrides, {
      mcpServers: { github: true },
    });
    assert.deepEqual(
      (yield* outbox.listByCommandId(changed)).map((effect) => effect.request),
      [{ type: "provider-session.detach", providerSessionId: sessionId, detail: "Tools changed." }],
    );
    // The same switches again leave the session alone.
    const unchanged = CommandId.make("tool-overrides:unchanged");
    yield* setOverrides(unchanged);
    assert.deepEqual(yield* outbox.listByCommandId(unchanged), []);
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
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'user' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty-queue"),
        threadId,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'assistant' WHERE message_id = 'obsolete'`;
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
          capabilities: CodexProviderCapabilities,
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

it.effect.each(["side-chat", "read-only-workspace"] as const)(
  "refuses direct shared-workspace delegation from a %s thread",
  (kind) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:${kind}-delegation`);
      const provenance = { threadId, createdBy: "user", creationSource: "web" } as const;
      yield* orchestrator.dispatch({
        ...provenance,
        type: "thread.create",
        commandId: CommandId.make(`create-${kind}-delegation`),
        projectId: ProjectId.make("project:delegation"),
        title: "Read-only delegation parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const thread = yield* projections.getThread(threadId);
      yield* projections.apply({
        id: EventId.make(`event:${kind}`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...thread,
          lineage: {
            ...thread.lineage,
            ...(kind === "side-chat" ? { sideChat: true } : { readOnlyWorkspace: true }),
          },
        },
      });
      yield* orchestrator.dispatch({
        ...provenance,
        type: "message.dispatch",
        commandId: CommandId.make(`start-${kind}-parent`),
        messageId: MessageId.make(`message:${kind}-parent`),
        text: "Keep working",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const readOnlyParent = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = readOnlyParent.runs[0]!;
      const rejected = yield* orchestrator
        .dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${kind}-direct-shared-delegate`),
          createdBy: "agent",
          creationSource: "mcp",
          parentThreadId: threadId,
          parentRunId: activeRun.id,
          parentNodeId: activeRun.rootNodeId!,
          task: "Try writing in the shared checkout",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        })
        .pipe(Effect.flip);
      assert.equal(rejected._tag, "OrchestratorDispatchError");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps historical completionWake=never subagents silent across completion and follow-ups",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const parentThreadId = ThreadId.make("thread:legacy-never-wake-parent");
      const provenance = {
        threadId: parentThreadId,
        createdBy: "user",
        creationSource: "web",
      } as const;
      yield* orchestrator.dispatch({
        ...provenance,
        type: "thread.create",
        commandId: CommandId.make("create-legacy-never-wake-parent"),
        projectId: ProjectId.make("project:legacy-never-wake"),
        title: "Legacy never-wake parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        ...provenance,
        type: "message.dispatch",
        commandId: CommandId.make("start-legacy-never-wake-parent"),
        messageId: MessageId.make("message:legacy-never-wake-parent"),
        text: "Keep running",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const parentBefore = yield* projections.getThreadProjection(parentThreadId);
      const parentRun = parentBefore.runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("spawn-legacy-never-wake-child"),
        createdBy: "user",
        creationSource: "web",
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review diff",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "plan",
        completionWake: "always",
      });

      const delegated = yield* projections.getThreadProjection(parentThreadId);
      const createdTask = delegated.subagents[0]!;
      const childThreadId = createdTask.childThreadId!;
      const child = yield* projections.getThreadRecords(childThreadId, ["runs"]);
      const childRun = child.runs[0]!;
      const now = yield* DateTime.now;
      const { completionDelivery: _removedDelivery, ...legacyTaskBase } = createdTask;
      // Simulate a persisted pre-removal user-delegated subagent record.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-never-wake:task"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRun.id,
            nodeId: createdTask.id,
            occurredAt: now,
            payload: {
              ...legacyTaskBase,
              completionWake: "never",
            },
          },
        ],
      });

      // A historical completionWake="never" task cannot be upgraded back to waking its parent.
      const wakePolicyRejected = yield* orchestrator
        .dispatch({
          type: "delegated_task.wake-policy",
          commandId: CommandId.make("legacy-never-wake-policy"),
          parentThreadId,
          taskId: createdTask.id,
          completionWake: "always",
        })
        .pipe(Effect.flip);
      assert.equal(wakePolicyRejected._tag, "OrchestratorDispatchError");

      // A pending question from the child must not wake or steer the parent either.
      const question: OrchestrationV2DomainEvent = {
        id: EventId.make("event:legacy-never-wake:question"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:legacy-never-wake:question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      };
      yield* eventSink.write({ events: [question] });
      yield* reactor.handle(question);

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-never-wake:child-answer"),
            type: "turn-item.updated",
            threadId: childThreadId,
            runId: childRun.id,
            nodeId: childRun.rootNodeId!,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:legacy-never-wake:answer"),
              threadId: childThreadId,
              runId: childRun.id,
              nodeId: childRun.rootNodeId!,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make("message:legacy-never-wake:answer"),
              text: "Read-only review findings",
              streaming: false,
            },
          },
          {
            id: EventId.make("event:legacy-never-wake:child-completed"),
            type: "run.updated",
            threadId: childThreadId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;

      const finished = yield* projections.getThreadProjection(parentThreadId);
      assert.equal(finished.subagents[0]?.status, "completed");
      assert.equal(finished.subagents[0]?.result, "Read-only review findings");
      assert.equal(finished.subagents[0]?.completionDelivery?.state, "disposed");
      assert.isUndefined(finished.runs[0]?.delegatedCompletion);
      assert.lengthOf(
        finished.messages.filter(
          (message) =>
            message.delegatedCompletion !== undefined || message.notification !== undefined,
        ),
        0,
      );

      // A follow-up in the child thread preserves completionWake: "never".
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up-legacy-never-wake"),
        threadId: childThreadId,
        messageId: MessageId.make("message:legacy-never-wake:follow-up"),
        text: "Check one more file",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const afterFollowup = yield* projections.getThreadProjection(parentThreadId);
      const followupTask = afterFollowup.subagents.find(
        (candidate) => candidate.id !== createdTask.id,
      );
      assert.equal(followupTask?.completionWake, "never");
      assert.isUndefined(followupTask?.completionDelivery);
    }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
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

it.effect.each([false])("drops a stale question wake (missed terminal event: %s)", (missedEvent) =>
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
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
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
    const wake = (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.find(
      (message) => message.notification !== undefined,
    )!;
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
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:stale-question-followup",
    )!;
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
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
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

it.effect.each(["after deletion"] as const)(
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

it.effect.each([false])("rejects thread.create for an existing id (deleted: %s)", (deleted) =>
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

    // Settling keeps the prior unsettledAt so a settled group origin still holds its Active place,
    // while Undo still restores either the previous anchor or null explicitly.
    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      const priorUnsettledAt = (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null;
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-before-undo-${restoreUnsettledAt}`),
        threadId,
      });
      assert.deepEqual(
        (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null,
        priorUnsettledAt,
      );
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

    // A drag after the reopen places the thread, so settling drops the superseded reopen time.
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-before-reopen"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("reopen-before-drag"),
      threadId,
      reason: "user",
      restoreUnsettledAt: DateTime.formatIso(now),
    });
    yield* orchestrator.dispatch({
      type: "thread.active.reorder",
      commandId: CommandId.make("drag-before-settle"),
      threadId,
      orderKey: "a0",
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: now,
      activeOrderKey: "a0",
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-after-drag"),
      threadId,
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: null,
      activeOrderKey: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "scheduled-task runs unsettle a settled thread while preserving snooze, whereas background notifications keep it settled",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventSink.EventSinkV2;
      const projectId = ProjectId.make("project:settled-automatic-wake");
      const settledThreadId = ThreadId.make("thread:settled-automatic-wake");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-settled-automatic-wake"),
        threadId: settledThreadId,
        projectId,
        title: "Settled automatic wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-automatic-wake"),
        threadId: settledThreadId,
      });
      const settled = yield* projections.getThread(settledThreadId);
      assert.equal(settled.settledOverride, "settled");
      assert.isNotNull(settled.settledAt);

      const notificationCommandId = CommandId.make("dispatch:notification");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: notificationCommandId,
        threadId: settledThreadId,
        messageId: MessageId.make("message:notification"),
        text: "Monitor wake",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor reported output",
        },
      });
      const notificationEvents = yield* events
        .readByCommandId({ commandId: notificationCommandId })
        .pipe(Stream.runCollect);
      assert.isFalse(
        notificationEvents.some(({ event }) => event.type === "thread.unsettled"),
        "Expected no thread.unsettled for background notification wake",
      );
      const afterNotification = yield* projections.getThread(settledThreadId);
      assert.equal(afterNotification.settledOverride, "settled");
      assert.deepEqual(afterNotification.settledAt, settled.settledAt);

      const scheduledCommandId = CommandId.make("dispatch:scheduled");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: scheduledCommandId,
        threadId: settledThreadId,
        messageId: MessageId.make("message:scheduled"),
        text: "Scheduled check",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:settled-wake"),
      });
      const scheduledEvents = yield* events
        .readByCommandId({ commandId: scheduledCommandId })
        .pipe(Stream.runCollect);
      assert.isTrue(scheduledEvents.some(({ event }) => event.type === "thread.unsettled"));
      const afterScheduled = yield* projections.getThread(settledThreadId);
      assert.isNull(afterScheduled.settledOverride);
      assert.isNull(afterScheduled.settledAt);
      assert.isNotNull(afterScheduled.unsettledAt);

      const snoozedThreadId = ThreadId.make("thread:snoozed-scheduled-wake");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-snoozed-scheduled-wake"),
        threadId: snoozedThreadId,
        projectId,
        title: "Snoozed scheduled wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const snoozedUntil = DateTime.add(yield* DateTime.now, { hours: 2 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze-scheduled-wake"),
        threadId: snoozedThreadId,
        snoozedUntil: DateTime.formatIso(snoozedUntil),
      });
      const snoozedScheduledCommandId = CommandId.make("dispatch:snoozed-scheduled");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: snoozedScheduledCommandId,
        threadId: snoozedThreadId,
        messageId: MessageId.make("message:snoozed-scheduled"),
        text: "Scheduled check on snoozed thread",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:snoozed-wake"),
      });
      const snoozedScheduledEvents = yield* events
        .readByCommandId({ commandId: snoozedScheduledCommandId })
        .pipe(Stream.runCollect);
      assert.isFalse(snoozedScheduledEvents.some(({ event }) => event.type === "thread.unsnoozed"));
      assert.deepEqual((yield* projections.getThread(snoozedThreadId)).snoozedUntil, snoozedUntil);

      const userCommandId = CommandId.make("dispatch:snoozed-user-message");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: userCommandId,
        threadId: snoozedThreadId,
        messageId: MessageId.make("message:snoozed-user-message"),
        text: "Continue this thread",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const userEvents = yield* events
        .readByCommandId({ commandId: userCommandId })
        .pipe(Stream.runCollect);
      assert.isTrue(userEvents.some(({ event }) => event.type === "thread.unsnoozed"));
      assert.isNull((yield* projections.getThread(snoozedThreadId)).snoozedUntil);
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
    const oldRun = runs[0]!;
    // Stop disposes the active run's open delegated cohort.
    const activeRun = {
      ...runs.at(-1)!,
      delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
    } satisfies OrchestrationV2Run;
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:open-cohort"),
      type: "run.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: activeRun,
    });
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

    yield* observed(dispatch("queued"));
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(queuedRun.status, "queued");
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
    yield* dispatch("cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(cancelledRun.status, "queued");
    statements.splice(0);
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    stopReads.length = 0;
    const commandId = CommandId.make(`${type}:long-history-reads`);
    const result = yield* observed(
      orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId, threadId }
          : { type, commandId, threadId, runId: activeRun.id, holdQueue: true },
      ),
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

it.effect.each(["run.interrupt"] as const)(
  "queue commands and %s do not walk a long thread's history",
  checkQueueAndStopReads,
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
          capabilities: CodexProviderCapabilities,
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

it.effect(
  "a message queues for the worktree a launch is still preparing and drains on release",
  () =>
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

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-before-bind"),
        threadId,
        messageId: MessageId.make("message:send-before-bind"),
        text: "Run pwd",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const queued = yield* projections.getThreadProjection(threadId);
      assert.lengthOf(queued.runs, 1);
      assert.equal(queued.runs[0]?.status, "queued");
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(
            orchestrator.dispatch({
              type: "queued-run.start",
              commandId: CommandId.make("send-before-bind:manual-start"),
              threadId,
              runId: queued.runs[0]!.id,
            }),
          ),
        ),
      );

      const started = yield* orchestrator
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queued.runs[0]!.id &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkChild,
        );

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("send-before-bind:workspace"),
        threadId,
        worktreePath: "/repo-worktrees/t3-send-before-bind",
      });
      yield* release;
      assert.isTrue(Option.isSome(yield* Fiber.join(started)));

      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.thread.worktreePath, "/repo-worktrees/t3-send-before-bind");
      assert.lengthOf(projection.runs, 1);
      assert.equal(projection.runs[0]?.status, "starting");
      const rootNode = projection.nodes.find((node) => node.id === projection.runs[0]?.rootNodeId);
      const scope = projection.checkpointScopes.find(
        (item) => item.id === rootNode?.checkpointScopeId,
      );
      assert.equal(scope?.cwd, "/repo-worktrees/t3-send-before-bind");
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect(
  "holds a queued message instead of running in the checkout when held setup releases unbound",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = ThreadId.make("thread:send-before-cancelled-bind");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-send-before-cancelled-bind"),
        threadId,
        projectId: ProjectId.make("project:send-before-cancelled-bind"),
        title: "Send before cancelled bind",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const release = yield* tracker.holdWorkspace(threadId);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-before-cancelled-bind"),
        threadId,
        messageId: MessageId.make("message:send-before-cancelled-bind"),
        text: "Do not run in project root",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRunId = (yield* projections.getThreadProjection(threadId)).runs[0]!.id;
      const held = yield* orchestrator
        .streamStoredEventsFrom({
          threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queuedRunId &&
              stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
          Effect.forkChild,
        );

      yield* release;
      assert.isTrue(Option.isSome(yield* Fiber.join(held)));

      const projection = yield* projections.getThreadProjection(threadId);
      assert.isNull(projection.thread.worktreePath);
      assert.equal(projection.runs[0]?.status, "queued");
      assert.isTrue(projection.runs[0]?.queueHeld);
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect("a send to a thread with an unused fork does not read its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:unused-fork-source");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unused-fork-source"),
      threadId,
      projectId: ProjectId.make("project:unused-fork"),
      title: "Fork source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("before-fork");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("unused-fork-source:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-unused"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("thread:unused-fork"),
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    // An attempt of a long-finished run; reading it fails, so a bounded send never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    const exit = yield* Effect.exit(send("after-fork"));
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "drains queued messages after overlapping workspace holds without dropping requiredWorktree",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;

      const boundThreadId = ThreadId.make("thread:overlapping-holds-drain");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-overlapping-holds-drain"),
        threadId: boundThreadId,
        projectId: ProjectId.make("project:overlapping-holds-drain"),
        title: "Overlapping holds drain",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const boundHold1 = yield* tracker.holdWorkspace(boundThreadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("overlapping-holds-drain:msg-1"),
        threadId: boundThreadId,
        messageId: MessageId.make("message:overlapping-holds-drain:1"),
        text: "First queued message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const boundHold2 = yield* tracker.holdWorkspace(boundThreadId);
      yield* boundHold1;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("overlapping-holds-drain:msg-2"),
        threadId: boundThreadId,
        messageId: MessageId.make("message:overlapping-holds-drain:2"),
        text: "Second queued message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedBoundRun1 = (yield* projections.getThreadProjection(boundThreadId)).runs[0]!;
      const boundStarted = yield* orchestrator
        .streamStoredEventsFrom({
          threadId: boundThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queuedBoundRun1.id &&
              stored.event.payload.status === "starting",
          ),
          Stream.runHead,
          Effect.forkChild,
        );
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("overlapping-holds-drain:bind"),
        threadId: boundThreadId,
        worktreePath: "/repo-worktrees/overlapping-holds",
      });
      yield* boundHold2;
      assert.isTrue(Option.isSome(yield* Fiber.join(boundStarted)));
      const boundAfter = yield* projections.getThreadProjection(boundThreadId);
      assert.equal(boundAfter.runs[0]?.status, "starting");
      assert.equal(boundAfter.runs[1]?.status, "queued");
      assert.isUndefined(boundAfter.runs[1]?.queueHeld);

      const unboundThreadId = ThreadId.make("thread:overlapping-holds-unbound");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-overlapping-holds-unbound"),
        threadId: unboundThreadId,
        projectId: ProjectId.make("project:overlapping-holds-unbound"),
        title: "Overlapping holds unbound",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const unboundHold1 = yield* tracker.holdWorkspace(unboundThreadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("overlapping-holds-unbound:msg-1"),
        threadId: unboundThreadId,
        messageId: MessageId.make("message:overlapping-holds-unbound:1"),
        text: "First unbound message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const unboundHold2 = yield* tracker.holdWorkspace(unboundThreadId);
      yield* unboundHold1;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("overlapping-holds-unbound:msg-2"),
        threadId: unboundThreadId,
        messageId: MessageId.make("message:overlapping-holds-unbound:2"),
        text: "Second unbound message",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const unboundRuns = (yield* projections.getThreadProjection(unboundThreadId)).runs;
      assert.lengthOf(unboundRuns, 2);
      const unboundHeld = yield* orchestrator
        .streamStoredEventsFrom({
          threadId: unboundThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === unboundRuns[1]!.id &&
              stored.event.payload.queueHeld === true,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
      yield* unboundHold2;
      assert.isTrue(Option.isSome(yield* Fiber.join(unboundHeld)));
      const unboundAfter = yield* projections.getThreadProjection(unboundThreadId);
      assert.isNull(unboundAfter.thread.worktreePath);
      assert.equal(unboundAfter.runs[0]?.status, "queued");
      assert.isTrue(unboundAfter.runs[0]?.queueHeld);
      assert.equal(unboundAfter.runs[1]?.status, "queued");
      assert.isTrue(unboundAfter.runs[1]?.queueHeld);
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

const dispatchTurnAndAssertQueuedTurnDrains = Effect.fn("dispatchTurnAndAssertQueuedTurnDrains")(
  function* (threadId: ThreadId, prefix: string, afterTurn1Started?: Effect.Effect<void>) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${prefix}:turn-1`),
      threadId,
      messageId: MessageId.make(`message:${prefix}:1`),
      text: "Turn 1",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    if (afterTurn1Started !== undefined) {
      yield* afterTurn1Started;
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${prefix}:turn-2`),
      threadId,
      messageId: MessageId.make(`message:${prefix}:2`),
      text: "Turn 2",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const beforeEnd = yield* projections.getThreadProjection(threadId);
    const run1 = beforeEnd.runs[0]!;
    const run2 = beforeEnd.runs[1]!;
    assert.equal(run1.status, "starting");
    assert.equal(run2.status, "queued");

    const turn2Started = yield* orchestrator
      .streamStoredEventsFrom({
        threadId,
        afterSequence: 0,
        eventType: "run.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.id === run2.id &&
            stored.event.payload.status === "starting",
        ),
        Stream.runHead,
        Effect.forkChild,
      );

    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${prefix}:turn-1-completed`),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    assert.isTrue(Option.isSome(yield* Fiber.join(turn2Started)));

    const afterEnd = yield* projections.getThreadProjection(threadId);
    const run2After = afterEnd.runs.find((run) => run.id === run2.id);
    assert.equal(run2After?.status, "starting");
    assert.isUndefined(run2After?.queueHeld);
  },
);

it.effect(
  "clears workspaceFailure when an immediate message starts after a worktree path is written so later queued turns drain",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const threadId = ThreadId.make("thread:clear-failure-on-start");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-clear-failure-on-start"),
        threadId,
        projectId: ProjectId.make("project:clear-failure-on-start"),
        title: "Clear failure on start",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("clear-failure-on-start:worktree"),
        threadId,
        worktreePath: "/repo-worktrees/clear-failure-on-start",
      });
      yield* tracker.failWorkspace(threadId, "Setup script exited with code 1");
      assert.equal(yield* tracker.workspaceFailure(threadId), "Setup script exited with code 1");

      yield* dispatchTurnAndAssertQueuedTurnDrains(
        threadId,
        "clear-failure-on-start",
        Effect.gen(function* () {
          assert.isNull(yield* tracker.workspaceFailure(threadId));
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect(
  "clears workspaceFailure when thread.workspace.bind binds an isolated workspace so later queued turns drain",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const workspace = workspaceFixture({
        id: WorkspaceRevisionId.make("workspace:clear-failure-on-bind"),
      });
      const threadId = ThreadId.make("thread:clear-failure-on-bind");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-clear-failure-on-bind"),
        threadId,
        projectId: workspace.projectId,
        title: "Clear failure on bind",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* tracker.failWorkspace(threadId, "Workspace group preparation failed");
      assert.equal(yield* tracker.workspaceFailure(threadId), "Workspace group preparation failed");

      yield* orchestrator.dispatch({
        type: "thread.workspace.bind",
        commandId: CommandId.make("clear-failure-on-bind:bind"),
        threadId,
        expectedWorkspaceRevisionId: null,
        workspace,
      });
      assert.isNull(yield* tracker.workspaceFailure(threadId));

      yield* dispatchTurnAndAssertQueuedTurnDrains(threadId, "clear-failure-on-bind");
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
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
        capabilities: CodexProviderCapabilities,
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
        capabilities: CodexProviderCapabilities,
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

it.effect(
  "allows shared delegation for a single-repository workspace and still requires worktree isolation for multi-repository workspaces",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const multiWorkspace = workspaceFixture({
        id: WorkspaceRevisionId.make("workspace:multi"),
      });
      const singleWorkspace = workspaceFixture({
        id: WorkspaceRevisionId.make("workspace:single"),
        resources: [multiWorkspace.resources[0]!],
        bindings: [multiWorkspace.bindings[0]!],
      });

      const createRunningWorkspaceParent = (id: string, workspace: typeof multiWorkspace) =>
        Effect.gen(function* () {
          const parentThreadId = ThreadId.make(`thread:${id}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${id}`),
            threadId: parentThreadId,
            projectId: workspace.projectId,
            title: id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature/frontend",
            worktreePath: "/tasks/frontend",
            createdBy: "user",
            creationSource: "web",
          });
          yield* projections.apply({
            id: EventId.make(`event:${id}:bind-workspace`),
            type: "thread.metadata-updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...(yield* projections.getThread(parentThreadId)),
              workspace,
            },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`msg:${id}`),
            threadId: parentThreadId,
            messageId: MessageId.make(`message:${id}`),
            text: "Parent turn",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
          const parentRun = parent.runs[0]!;
          return { parentThreadId, parentRun };
        });

      const single = yield* createRunningWorkspaceParent("single-repo-workspace", singleWorkspace);
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate:single-repo-shared"),
        parentThreadId: single.parentThreadId,
        parentRunId: single.parentRun.id,
        parentNodeId: single.parentRun.rootNodeId!,
        task: "Inspect uncommitted diff",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const singleSubagents = (yield* projections.getThreadRecords(single.parentThreadId, [
        "subagents",
      ])).subagents;
      const childThread = yield* projections.getThread(singleSubagents[0]!.childThreadId!);
      assert.equal(childThread.workspace?.id, singleWorkspace.id);
      assert.equal(childThread.worktreePath, "/tasks/frontend");
      assert.equal(childThread.branch, "feature/frontend");
      assert.equal(childThread.lineage.rootThreadId, single.parentThreadId);

      const multi = yield* createRunningWorkspaceParent("multi-repo-workspace", multiWorkspace);
      const refused = yield* orchestrator
        .dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:multi-repo-shared"),
          parentThreadId: multi.parentThreadId,
          parentRunId: multi.parentRun.id,
          parentNodeId: multi.parentRun.rootNodeId!,
          task: "Inspect multi-repo diff",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.instanceOf(refused, Orchestrator.OrchestratorDispatchError);
      assert.include(
        String(refused.cause),
        "Delegate multi-repository work with worktree isolation",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "checks steering once per running attempt and tolerates nested subagents without projections",
  () => {
    const warnings: Array<unknown> = [];
    const quiescence = Quiescence.makeController();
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
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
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
      yield* quiescence.awaitIdle;
      assert.equal(markerReads, 2);
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "cancels stale queued completed-run wakes by ordinal before starting the latest queued run",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const receiverThreadId = ThreadId.make("thread:completed-wake-receiver");
      const targetThreadId = ThreadId.make("thread:completed-wake-target");
      const projectId = ProjectId.make("project:completed-wake");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-completed-wake-receiver"),
        threadId: receiverThreadId,
        projectId,
        title: "Receiver",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-completed-wake-target"),
        threadId: targetThreadId,
        projectId,
        title: "Target",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const runIds = [3, 4, 5, 6].map((ordinal) => RunId.make(`run:completed-wake-${ordinal}`));
      const run6 = runIds[3]!;
      yield* projections.apply({
        id: EventId.make("completed-wake:target-run6"),
        type: "run.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: {
          id: run6,
          threadId: targetThreadId,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:target-run6"),
          rootNodeId: NodeId.make("node:target-run6"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const targetShell = yield* projections.getThreadShell(targetThreadId);
      assert.equal(targetShell?.latestRunId, run6);
      const providerSessionId = ProviderSessionId.make("session:completed-wake");
      const providerThreadId = ProviderThreadId.make("provider-thread:completed-wake");
      yield* projections.apply({
        id: EventId.make("completed-wake:session"),
        type: "provider-session.attached",
        threadId: receiverThreadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: modelSelection.instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("completed-wake:provider-thread"),
        type: "provider-thread.updated",
        threadId: receiverThreadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId,
          appThreadId: receiverThreadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: adapter.driver,
            nativeId: "native:completed-wake",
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
      const activeRunId = RunId.make("run:completed-wake-active");
      yield* projections.apply({
        id: EventId.make("completed-wake:active-run"),
        type: "run.created",
        threadId: receiverThreadId,
        occurredAt: now,
        payload: {
          id: activeRunId,
          threadId: receiverThreadId,
          ordinal: 2,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:active-run"),
          rootNodeId: NodeId.make("node:active-run"),
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (const [index, runId] of runIds.entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`completed-wake-send-${index}`),
          threadId: receiverThreadId,
          messageId: MessageId.make(`completed-wake-message-${index}`),
          text: `Wake ${index}`,
          attachments: [],
          notification: {
            source: {
              kind: "monitor",
              completedRuns: [{ threadId: targetThreadId, runId }],
            },
            outcome: "completed",
            summary: "Run completed",
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      const queuedBefore = (yield* projections.getThreadRecords(receiverThreadId, ["runs"])).runs
        .filter((run) => run.status === "queued")
        .toSorted((left, right) => left.ordinal - right.ordinal);
      assert.deepEqual(
        queuedBefore.map((run) => run.ordinal),
        [3, 4, 5, 6],
      );
      const activeRun = (yield* projections.getThreadRecords(receiverThreadId, ["runs"])).runs.find(
        (run) => run.id === activeRunId,
      );
      assert.ok(activeRun);
      yield* projections.apply({
        id: EventId.make("completed-wake:active-run-completed"),
        type: "run.updated",
        threadId: receiverThreadId,
        runId: activeRunId,
        occurredAt: now,
        payload: { ...activeRun, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("completed-wake-resume"),
        threadId: receiverThreadId,
      });
      const runsAfter = (yield* projections.getThreadRecords(receiverThreadId, ["runs"])).runs;
      const statusByOrdinal = new Map(runsAfter.map((run) => [run.ordinal, run.status] as const));
      assert.equal(statusByOrdinal.get(3), "cancelled");
      assert.equal(statusByOrdinal.get(4), "cancelled");
      assert.equal(statusByOrdinal.get(5), "cancelled");
      const latestStatus = statusByOrdinal.get(6);
      assert.ok(latestStatus);
      assert.notEqual(latestStatus, "queued");
      assert.notEqual(latestStatus, "cancelled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["cancels", "settles"] as const)(
  "keeps a parent run completed while its delivery %s",
  (step) => {
    const quiescence = Quiescence.makeController();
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
              (step === "cancels" ? filter?.messageRunIds : filter?.runIds)?.includes(
                deliveryRunId,
              ) &&
              fields.some((field) => field === "subagents")
                ? Deferred.succeed(parentRead, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRead)),
                  )
                : Effect.void,
            ),
          ),
    })).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)));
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
      yield* quiescence.awaitIdle;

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
