import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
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
  ScheduledTaskId,
  SECRET_REQUEST_UNSAVED_NOTE,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for record controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "secret-request-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const projectId = ProjectId.make("project:secret-request-record");
const threadId = ThreadId.make("thread:secret-request-record");
const sessionId = ProviderSessionId.make("session:secret-request-record");
const providerThreadId = ProviderThreadId.make("provider-thread:secret-request-record");
const runId = RunId.make("run:secret-request-record");
const firstAttemptId = RunAttemptId.make("attempt:secret-request-record:1");
const steeredAttemptId = RunAttemptId.make("attempt:secret-request-record:2");
const originalRoot = NodeId.make("node:secret-request-record:original");
const steeredRoot = NodeId.make("node:secret-request-record:steered");
const originalTurnId = ProviderTurnId.make("provider-turn:secret-request-record:original");
const messageId = MessageId.make("message:secret-request-record");
const cardId = TurnItemId.make("turn-item:secret-request:secret-request-record");
const staleCardId = TurnItemId.make("turn-item:secret-request:secret-request-record:stale");
const now = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");

/**
 * A pending secret card must stay closable after a steering restart replaces the
 * run's root node: the call that opened it only ever carries the card's own node,
 * so rejecting that node wedges the card open forever.
 */
it.effect("closes a secret card recorded under an earlier root after a steering restart", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-secret-request-record"),
      threadId,
      projectId,
      title: "Secret request record",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("secret-request-record:session"),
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
      id: EventId.make("secret-request-record:provider-thread"),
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
        nativeThreadRef: { driver: adapter.driver, nativeId: "native-thread", strength: "strong" },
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
    yield* projections.apply({
      id: EventId.make("secret-request-record:run"),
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
        userMessageId: messageId,
        rootNodeId: originalRoot,
        activeAttemptId: firstAttemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("secret-request-record:attempt-1"),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: firstAttemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: originalRoot,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    // The first attempt reached the provider; the card is asked on that turn.
    yield* projections.apply({
      id: EventId.make("secret-request-record:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: originalTurnId,
        providerThreadId,
        nodeId: originalRoot,
        runAttemptId: firstAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const record = (commandId: string, nodeId: NodeId, turnItemId: TurnItemId) =>
      orchestrator.dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(commandId),
        threadId,
        runId,
        nodeId,
        turnItemId,
        label: "Booking details",
        reason: "To check the passenger in.",
        secretStatus: "pending" as const,
      });
    const readCard = (id: TurnItemId) =>
      projections
        .getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(
          Effect.map((records) => {
            const item = records.turnItems.find((candidate) => candidate.id === id);
            return item?.type === "secret_request" ? item : undefined;
          }),
        );

    yield* record("secret-request-record:open", originalRoot, cardId);
    const opened = yield* readCard(cardId);
    assert.equal(opened?.secretStatus, "pending");
    assert.equal(opened?.providerTurnId, originalTurnId);

    // The user steers while the card waits: the run's root moves to a new attempt.
    yield* projections.apply({
      id: EventId.make("secret-request-record:run-steered"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: steeredRoot,
        activeAttemptId: steeredAttemptId,
        status: "starting",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("secret-request-record:attempt-2"),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: steeredAttemptId,
        runId,
        attemptOrdinal: 2,
        rootNodeId: steeredRoot,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "steering_restart",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    });

    // The waiting call only carries the card's own node; closing must still work.
    yield* orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make("secret-request-record:close"),
      threadId,
      runId,
      nodeId: originalRoot,
      turnItemId: cardId,
      label: "Booking details",
      reason: "To check the passenger in.",
      secretStatus: "cancelled" as const,
    });
    const cancelled = yield* readCard(cardId);
    assert.equal(cancelled?.secretStatus, "cancelled");
    assert.equal(cancelled?.status, "cancelled");
    // Closing through the card's own node keeps the identity it was asked with,
    // even though the run's active attempt has no provider turn of its own.
    assert.equal(cancelled?.nodeId, originalRoot);
    assert.equal(cancelled?.providerTurnId, originalTurnId);

    // A new card may not be opened under the stale root.
    const stale = yield* Effect.flip(
      record("secret-request-record:stale-open", originalRoot, staleCardId),
    );
    assert.match(String((stale as { cause?: unknown }).cause ?? ""), /is not the root of run/);
  }).pipe(Effect.provide(layerTest)),
);

const steerSecretHarness = Effect.fn("steerSecretHarness")(function* (
  name: string,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> = () => Effect.void,
  options?: { readonly supportsSteeringByInterruptRestart?: boolean },
) {
  const driver = ProviderDriverKind.make("codex");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const steered: string[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: true,
      supportsSteeringByInterruptRestart: options?.supportsSteeringByInterruptRestart ?? true,
    },
  };
  const liveAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const openedAt = yield* DateTime.now;
        const emitTurn = (
          turn: ProviderAdapter.ProviderAdapterV2TurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: openedAt,
              completedAt: status === "running" ? null : openedAt,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* emitTurn(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities,
            createdAt: openedAt,
            updatedAt: openedAt,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: openedAt,
              updatedAt: openedAt,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.forEach(
              started.filter(
                (turn) => ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
              ),
              (turn) =>
                emitTurn(turn, "interrupted").pipe(
                  Effect.andThen(
                    Queue.offer(events, {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId,
                      runOrdinal: turn.runOrdinal,
                      status: "interrupted",
                      failure: null,
                      threadDisposition: "reusable",
                    }),
                  ),
                ),
              { discard: true },
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([liveAdapter]),
    { runEffectWorker: false },
  );
  const startActiveRun = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const activeThreadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId: activeThreadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Secret steer test",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${name}`),
      threadId: activeThreadId,
      messageId: MessageId.make(`message:start:${name}`),
      text: "Connect Dreamehome",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(
      activeThreadId,
      Effect.void,
    );
    return activeThreadId;
  });
  return { steered, layer, startActiveRun };
});

it.effect(
  "dismisses pending secret cards on user active steers, promoted steers, and restart steers, but keeps them on queued or automatic steers",
  () =>
    Effect.gen(function* () {
      const { steered, layer, startActiveRun } =
        yield* steerSecretHarness("secret-dismiss-on-steer");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const activeThreadId = yield* startActiveRun;
        const initial = yield* orchestrator.getThreadProjection(activeThreadId);
        const activeRun = initial.runs[0]!;
        assert.isNotNull(activeRun.rootNodeId);
        const rootNodeId = activeRun.rootNodeId;

        const openCard = (id: string) =>
          orchestrator.dispatch({
            type: "secret_request.record",
            commandId: CommandId.make(`open:${id}`),
            threadId: activeThreadId,
            runId: activeRun.id,
            nodeId: rootNodeId,
            turnItemId: TurnItemId.make(id),
            label: "Dreamehome app login",
            reason: "To connect Dreamehome.",
            secretStatus: "pending",
          });
        const readCard = (id: string) =>
          orchestrator
            .getThreadRecords(activeThreadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === id);
                return item?.type === "secret_request" ? item : undefined;
              }),
            );

        // Card 1: stays pending on queued messages, agent steers, and scheduled-task steers;
        // closes on a promoted user steer.
        const promotedCardId = "turn-item:secret-request:promoted";
        yield* openCard(promotedCardId);
        const opened = yield* readCard(promotedCardId);
        assert.equal(opened?.secretStatus, "pending");
        const shellPending = yield* orchestrator.getThreadShell(activeThreadId);
        assert.isNotNull(shellPending?.pendingRuntimeRequest ?? null);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queue-while-secret-open"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:queued"),
          text: "after this, check the lights",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal((yield* readCard(promotedCardId))?.secretStatus, "pending");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent-steer-while-secret-open"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:agent-steer"),
          text: "background update from another agent",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal((yield* readCard(promotedCardId))?.secretStatus, "pending");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("scheduled-steer-while-secret-open"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:scheduled-steer"),
          text: "scheduled reminder",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("task:scheduled-secret"),
        });
        assert.equal((yield* readCard(promotedCardId))?.secretStatus, "pending");

        const queuedRun = (yield* orchestrator.getThreadProjection(activeThreadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote-steer"),
          threadId: activeThreadId,
          queuedRunId: queuedRun.id,
          targetRunId: activeRun.id,
        });
        const promotedClosed = yield* readCard(promotedCardId);
        assert.equal(promotedClosed?.secretStatus, "cancelled");
        assert.equal(promotedClosed?.status, "cancelled");
        assert.isNotNull(promotedClosed?.completedAt);
        assert.equal(promotedClosed?.nodeId, rootNodeId);
        assert.equal(promotedClosed?.providerTurnId, opened?.providerTurnId);
        assert.isNull((yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest);

        // Card 2: closes immediately on a direct active user steer.
        const directCardId = "turn-item:secret-request:direct";
        yield* openCard(directCardId);
        assert.equal((yield* readCard(directCardId))?.secretStatus, "pending");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("direct-steer"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:direct-steer"),
          text: "im signed into it with google",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const directClosed = yield* readCard(directCardId);
        assert.equal(directClosed?.secretStatus, "cancelled");
        assert.equal(directClosed?.status, "cancelled");
        assert.isNull((yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest);

        yield* worker.drain();
        assert.include(steered, "after this, check the lights");
        assert.include(steered, "im signed into it with google");

        // Card 3: closes immediately on an interrupt-restart steer before the worker runs.
        const restartCardId = "turn-item:secret-request:restart";
        yield* openCard(restartCardId);
        assert.equal((yield* readCard(restartCardId))?.secretStatus, "pending");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-steer"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:restart-steer"),
          text: "start over with google sign-in",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const restartClosed = yield* readCard(restartCardId);
        assert.equal(restartClosed?.secretStatus, "cancelled");
        assert.equal(restartClosed?.status, "cancelled");
        assert.equal(restartClosed?.nodeId, rootNodeId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "dismisses pending secret cards immediately on restart_active when the provider stops via interrupt",
  () =>
    Effect.gen(function* () {
      const { layer, startActiveRun } = yield* steerSecretHarness(
        "secret-dismiss-on-interrupt-restart",
        undefined,
        { supportsSteeringByInterruptRestart: false },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const activeThreadId = yield* startActiveRun;
        const activeRun = (yield* orchestrator.getThreadProjection(activeThreadId)).runs[0]!;
        assert.isNotNull(activeRun.rootNodeId);
        const cardId = TurnItemId.make("turn-item:secret-interrupt-restart");
        yield* orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("record:interrupt-restart"),
          threadId: activeThreadId,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId,
          turnItemId: cardId,
          label: "Dreamehome app login",
          reason: "Connect Dreamehome.",
          secretStatus: "pending",
        });
        assert.equal(
          String((yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest?.id),
          cardId,
        );

        // Before `provider-turn.interrupt` executes, the queued restart already dismisses the card.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-via-interrupt"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:restart-via-interrupt"),
          text: "restart with google",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const items = (yield* orchestrator.getThreadRecords(activeThreadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
        })).turnItems;
        const closed = items.find((item) => item.id === cardId);
        assert.equal(closed?.type === "secret_request" ? closed.secretStatus : null, "cancelled");
        assert.equal(closed?.status, "cancelled");
        assert.isNull((yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest);
        // No active steer effect is pending, so awaiting steer delivery does not block on interrupt.
        yield* orchestrator.awaitActiveSteerDelivery(activeThreadId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "awaitActiveSteerDelivery waits past slow steer prep until settled, and wakes on onSubmitted without deadlocking queued steers",
  () =>
    Effect.gen(function* () {
      const slowEntered = yield* Deferred.make<void>();
      const releaseSlow = yield* Deferred.make<void>();
      const holdEntered = yield* Deferred.make<void>();
      const releaseHold = yield* Deferred.make<void>();
      const { layer, startActiveRun } = yield* steerSecretHarness(
        "secret-steer-delivery-wait",
        (turn) => {
          if (turn.message.text === "slow-prep") {
            return Deferred.succeed(slowEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSlow)),
            );
          }
          if (turn.message.text === "holds-after-submit") {
            return Deferred.succeed(holdEntered, undefined).pipe(
              Effect.andThen(turn.onSubmitted ?? Effect.void),
              Effect.andThen(Deferred.await(releaseHold)),
            );
          }
          return Effect.void;
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const activeThreadId = yield* startActiveRun;
        const activeRun = (yield* orchestrator.getThreadProjection(activeThreadId)).runs[0]!;

        // 1. Slow steer prep (e.g. Claude backgroundForegroundSubagents) blocks until settled.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-delivery-slow"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:steer-delivery-slow"),
          text: "slow-prep",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const slowDrain = yield* worker.drain().pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(slowEntered);

        const waitDone = yield* Deferred.make<void>();
        const waiter = yield* orchestrator.awaitActiveSteerDelivery(activeThreadId).pipe(
          Effect.tap(() => Deferred.succeed(waitDone, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
        // Advance clock and yield so the initial SQL query finishes; only awaitSubmitted keeps it parked.
        yield* TestClock.adjust("6 seconds");
        yield* Effect.yieldNow;
        assert.isUndefined(waiter.pollUnsafe());
        assert.isFalse(yield* Deferred.isDone(waitDone));

        yield* Deferred.succeed(releaseSlow, undefined);
        yield* Fiber.join(waiter);
        yield* Fiber.join(slowDrain);
        assert.isTrue(yield* Deferred.isDone(waitDone));

        // 2. An adapter that signals `onSubmitted` while holding `steerTurn` open wakes waiters
        // immediately and stops before a second steer queued behind it in the thread's outbox lane.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-delivery-hold"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:steer-delivery-hold"),
          text: "holds-after-submit",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-delivery-queued-behind"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:steer-delivery-queued-behind"),
          text: "queued-behind",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const holdDrain = yield* worker.drain().pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(holdEntered);
        // Unblocks even while `holds-after-submit` is still running and `queued-behind` is still pending.
        yield* orchestrator.awaitActiveSteerDelivery(activeThreadId);

        yield* Deferred.succeed(releaseHold, undefined);
        yield* Fiber.join(holdDrain);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "requestSecret end-to-end dismisses on user active steer and returns only after steer submission",
  () =>
    Effect.gen(function* () {
      const steerEntered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      const { steered, layer, startActiveRun } = yield* steerSecretHarness(
        "secret-mcp-e2e-steer",
        () =>
          Deferred.succeed(steerEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSteer)),
          ),
      );
      const threadManagementLayer = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layer,
            ServerSettings.layerTest(),
            Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({}),
          ),
        ),
      );
      const mcpLayer = OrchestratorMcpService.layer.pipe(
        Layer.provideMerge(threadManagementLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            NodeCrypto.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const activeThreadId = yield* startActiveRun;
        const activeRun = (yield* orchestrator.getThreadProjection(activeThreadId)).runs[0]!;
        const cardRecorded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "secret_request" &&
              event.payload.secretStatus === "pending",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const request = yield* mcp
          .requestSecret(
            {
              environmentId: EnvironmentId.make("env:secret-mcp-e2e"),
              requestNamespace: "provider-session-secret-mcp-e2e",
              thread: {
                threadId: activeThreadId,
                providerSessionId: "provider-session-secret-mcp-e2e",
                providerInstanceId: instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            {
              label: "Dreamehome app login",
              reason: "Connect Dreamehome.",
              timeoutMs: 60_000,
            },
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Fiber.join(cardRecorded),
          Fiber.join(request).pipe(
            Effect.flatMap((result) =>
              Effect.die(`requestSecret returned before recording card: ${JSON.stringify(result)}`),
            ),
          ),
        );
        assert.isNotNull(
          (yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest,
        );

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer-e2e"),
          threadId: activeThreadId,
          messageId: MessageId.make("message:steer-e2e"),
          text: "im signed into it with google",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: activeRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        assert.isNull((yield* orchestrator.getThreadShell(activeThreadId))?.pendingRuntimeRequest);

        const drain = yield* worker.drain().pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(steerEntered);
        // Advance past both the 500ms poll interval and Claude's 5s backgrounding window.
        yield* TestClock.adjust("6 seconds");
        yield* Effect.yieldNow;
        assert.isUndefined(request.pollUnsafe());

        yield* Deferred.succeed(releaseSteer, undefined);
        const result = yield* Fiber.join(request);
        yield* Fiber.join(drain);
        assert.deepEqual(result, {
          status: "cancelled",
          note: SECRET_REQUEST_UNSAVED_NOTE.cancelled,
        });
        assert.deepEqual(steered, ["im signed into it with google"]);
      }).pipe(Effect.provide(mcpLayer));
    }),
);
