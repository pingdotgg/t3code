import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { isWatchdogAlertMessageId, isWatchdogCheckMessageId } from "./WaitingThreadWatchdog.ts";
import * as WaitingThreadWatchdogService from "./WaitingThreadWatchdogService.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:watchdog-test");

const stubAdapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for watchdog unit tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeTestLayers() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "waiting-thread-watchdog" },
    ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
    {
      databaseLayer,
      runEffectWorker: false,
    },
  );
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(databaseLayer),
  );
  const watchdog = WaitingThreadWatchdogService.layer.pipe(
    Layer.provide(runtime),
    Layer.provide(projections),
    Layer.provide(NodeCrypto.layer),
  );
  return Layer.mergeAll(databaseLayer, NodeCrypto.layer, runtime, projections, watchdog);
}

const seedParentAndDelegatedChild = (input: {
  readonly suffix: string;
  readonly pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly childRunStatus?: "waiting" | "completed";
  readonly remote?: boolean;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:parent:${input.suffix}`);
    const childThreadId = ThreadId.make(`thread:child:${input.suffix}`);
    const parentRunId = RunId.make(`run:parent:${input.suffix}`);
    const childRunId = RunId.make(`run:child:${input.suffix}`);
    const parentRootNodeId = NodeId.make(`node:parent:${input.suffix}`);
    const childRootNodeId = NodeId.make(`node:child:${input.suffix}`);
    const taskId = NodeId.make(`task:${input.suffix}`);
    const childProviderThreadId = ProviderThreadId.make(`pt:child:${input.suffix}`);
    // Real parked waiting threads have their latest run completed while holding awaited background tasks.
    const childRunStatus = input.childRunStatus ?? "completed";

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create-parent:${input.suffix}`),
      threadId: parentThreadId,
      projectId,
      title: "[Coordinator] Demo",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    if (input.remote === true) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`cmd:create-child:${input.suffix}`),
        threadId: childThreadId,
        projectId,
        title: `Worker ${input.suffix}`,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: { sessionId: "link-1", label: "Laptop" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:coordinator"),
          threadId: parentThreadId,
          title: "[Coordinator] Demo",
        },
      });
    } else {
      yield* sink.write({
        commandId: CommandId.make(`cmd:seed-parent:${input.suffix}`),
        events: [
          {
            id: EventId.make(`evt:parent-run:${input.suffix}`),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: parentRunId,
              threadId: parentThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`msg:parent:${input.suffix}`),
              rootNodeId: parentRootNodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make(`evt:parent-subagent:${input.suffix}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: taskId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId: parentThreadId,
              runId: parentRunId,
              parentNodeId: parentRootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              status: "running",
              title: `Worker ${input.suffix}`,
              prompt: "Run build and verify",
              model: modelSelection.model,
              modelSelection,
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              completionWake: "always",
            },
          },
        ],
      });

      yield* sink.write({
        commandId: CommandId.make(`cmd:seed-child-thread:${input.suffix}`),
        events: [
          {
            id: EventId.make(`evt:child-created:${input.suffix}`),
            type: "thread.created",
            threadId: childThreadId,
            occurredAt: now,
            payload: {
              createdBy: "agent",
              creationSource: "mcp",
              id: childThreadId,
              projectId,
              title: `Worker ${input.suffix}`,
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: childProviderThreadId,
              lineage: {
                rootThreadId: parentThreadId,
                parentThreadId,
                relationshipToParent: "subagent",
              },
              forkedFrom: { type: "node", nodeId: taskId },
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
    }

    yield* sink.write({
      commandId: CommandId.make(`cmd:seed-child-state:${input.suffix}`),
      events: [
        {
          id: EventId.make(`evt:child-pt:${input.suffix}`),
          type: "provider-thread.updated",
          threadId: childThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: childProviderThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: childThreadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: `native:${input.suffix}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [...input.pendingBackgroundTasks],
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`evt:child-run:${input.suffix}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRunId,
          nodeId: childRootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: childProviderThreadId,
            userMessageId: MessageId.make(`msg:child-init:${input.suffix}`),
            rootNodeId: childRootNodeId,
            activeAttemptId: null,
            status: childRunStatus,
            requestedAt: now,
            startedAt: now,
            completedAt: childRunStatus === "completed" ? now : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });

    return {
      parentThreadId,
      childThreadId,
      childRunId,
      childRootNodeId,
      childProviderThreadId,
      taskId,
    };
  });

describe("WaitingThreadWatchdogService", () => {
  it.effect(
    "escalates 10m -> 30m -> 60m on completed + awaited-task threads without self-resetting on watchdog notifications, errors, or tool-less replies",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse("2026-12-20T10:00:00.000Z");
          yield* TestClock.setTime(startMs);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

          // Mount the live event stream handler just like production server startup.
          yield* watchdog.start();

          const { parentThreadId, childThreadId, childProviderThreadId, taskId } =
            yield* seedParentAndDelegatedChild({
              suffix: "escalate",
              childRunStatus: "completed",
              pendingBackgroundTasks: [
                {
                  taskId: "bg-deadlock-cmd",
                  kind: "command",
                  description: "pnpm test:e2e",
                  awaited: true,
                },
              ],
            });

          // Initial tracking at t=0: records silentSince without waking early.
          yield* watchdog.sweep;
          const shell0 = yield* orchestrator.getThreadShell(childThreadId);
          assert.isDefined(shell0?.watchdog);
          assert.equal(shell0?.watchdog?.wakeCount, 0);
          assert.isUndefined(shell0?.watchdog?.alertedAt);

          // At 9m: still below first threshold (10m).
          yield* TestClock.adjust("9 minutes");
          yield* watchdog.sweep;
          const proj9 = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(proj9.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 0);

          // At 10m: wake #1 fires on completed run (Orchestrator starts a new watchdog run and emits a notification turn item).
          yield* TestClock.adjust("1 minute");
          yield* watchdog.sweep;
          yield* Effect.yieldNow;
          const proj10 = yield* orchestrator.getThreadProjection(childThreadId);
          const wakes10 = proj10.messages.filter((m) => isWatchdogCheckMessageId(m.id));
          assert.equal(wakes10.length, 1);
          assert.include(wakes10[0]!.text, "Watchdog check 1/3");
          assert.include(wakes10[0]!.text, "No background process was terminated");
          assert.equal(proj10.thread.watchdog?.wakeCount, 1);
          assert.isUndefined(proj10.thread.watchdog?.alertedAt);

          // Confirm Orchestrator really emitted a `notification` turn item on the watchdog run,
          // and simulate the watchdog run producing reasoning, an error, and a tool-less reply.
          const wake1Run = proj10.runs.find((run) => isWatchdogCheckMessageId(run.userMessageId));
          assert.isDefined(wake1Run);
          assert.isTrue(
            proj10.turnItems.some(
              (item) => item.type === "notification" && item.runId === wake1Run!.id,
            ),
          );

          yield* TestClock.adjust("2 minutes");
          const noiseAt = yield* DateTime.now;
          const noiseEvents = [
            {
              id: EventId.make("evt:wake1-reasoning"),
              type: "turn-item.updated" as const,
              threadId: childThreadId,
              runId: wake1Run!.id,
              occurredAt: noiseAt,
              payload: {
                id: TurnItemId.make("item:wake1-reasoning"),
                threadId: childThreadId,
                runId: wake1Run!.id,
                nodeId: wake1Run!.rootNodeId,
                providerThreadId: childProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: NonNegativeInt.make(2),
                title: null,
                type: "reasoning" as const,
                status: "completed" as const,
                text: "Thinking about wake check...",
                streaming: false,
                startedAt: noiseAt,
                completedAt: noiseAt,
                updatedAt: noiseAt,
              },
            },
            {
              id: EventId.make("evt:wake1-error"),
              type: "turn-item.updated" as const,
              threadId: childThreadId,
              runId: wake1Run!.id,
              occurredAt: noiseAt,
              payload: {
                id: TurnItemId.make("item:wake1-error"),
                threadId: childThreadId,
                runId: wake1Run!.id,
                nodeId: wake1Run!.rootNodeId,
                providerThreadId: childProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: NonNegativeInt.make(3),
                title: null,
                type: "error" as const,
                status: "failed" as const,
                failure: {
                  class: "transport_error" as const,
                  message: "Temporary transport hiccup during watchdog check",
                  code: null,
                  retryable: true,
                },
                startedAt: noiseAt,
                completedAt: noiseAt,
                updatedAt: noiseAt,
              },
            },
            {
              id: EventId.make("evt:wake1-toolless-reply"),
              type: "message.updated" as const,
              threadId: childThreadId,
              runId: wake1Run!.id,
              occurredAt: noiseAt,
              payload: {
                id: MessageId.make("msg:wake1-toolless-reply"),
                threadId: childThreadId,
                runId: wake1Run!.id,
                nodeId: wake1Run!.rootNodeId,
                role: "assistant" as const,
                createdBy: "agent" as const,
                creationSource: "provider" as const,
                text: "Still waiting.",
                attachments: [],
                streaming: false,
                createdAt: noiseAt,
                updatedAt: noiseAt,
              },
            },
          ];
          yield* sink.write({
            commandId: CommandId.make("cmd:wake1-noise"),
            events: noiseEvents,
          });
          for (const event of noiseEvents) {
            yield* watchdog.handle(event);
          }

          // At 15m: repeating sweep MUST keep wakeCount === 1 and original silentSince (no self-reset!).
          yield* TestClock.adjust("3 minutes");
          yield* watchdog.sweep;
          const proj15 = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(proj15.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 1);
          assert.equal(proj15.thread.watchdog?.wakeCount, 1);
          assert.equal(proj15.thread.watchdog?.silentSince, shell0!.watchdog!.silentSince);

          // At 30m: wake #2 fires.
          yield* TestClock.adjust("15 minutes");
          yield* watchdog.sweep;
          const proj30 = yield* orchestrator.getThreadProjection(childThreadId);
          const wakes30 = proj30.messages.filter((m) => isWatchdogCheckMessageId(m.id));
          assert.equal(wakes30.length, 2);
          assert.include(wakes30[1]!.text, "Watchdog check 2/3");
          assert.equal(proj30.thread.watchdog?.wakeCount, 2);
          assert.isUndefined(proj30.thread.watchdog?.alertedAt);

          // Parent has NOT been alerted yet at 30m.
          const parent30 = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(parent30.messages.filter((m) => isWatchdogAlertMessageId(m.id)).length, 0);

          // At 60m: wake #3 fires, reaches maxAutoWakes (3), sets alertedAt + exhausted, and sends ONE non-terminal alert to parent.
          yield* TestClock.adjust("30 minutes");
          yield* watchdog.sweep;
          const proj60 = yield* orchestrator.getThreadProjection(childThreadId);
          const wakes60 = proj60.messages.filter((m) => isWatchdogCheckMessageId(m.id));
          assert.equal(wakes60.length, 3);
          assert.include(wakes60[2]!.text, "Watchdog check 3/3");
          assert.equal(proj60.thread.watchdog?.wakeCount, 3);
          assert.isTrue(proj60.thread.watchdog?.exhausted);
          assert.isDefined(proj60.thread.watchdog?.alertedAt);

          // Strictly non-destructive: zero run_interrupt_request items and awaited task untouched.
          assert.isFalse(proj60.turnItems.some((item) => item.type === "run_interrupt_request"));
          assert.equal(proj60.providerThreads[0]?.pendingBackgroundTasks?.length, 1);

          // Parent Coordinator received non-terminal alert while delegated task stays running.
          const parent60 = yield* orchestrator.getThreadProjection(parentThreadId);
          const alerts60 = parent60.messages.filter((m) => isWatchdogAlertMessageId(m.id));
          assert.equal(alerts60.length, 1);
          assert.include(alerts60[0]!.text, "Non-terminal watchdog alert");
          assert.include(alerts60[0]!.text, childThreadId);
          const parentTask = parent60.subagents.find((s) => s.id === taskId);
          assert.equal(parentTask?.status, "running");

          // At 120m: cap reached -> zero further automatic wakes, zero duplicate parent alerts.
          yield* TestClock.adjust("60 minutes");
          yield* watchdog.sweep;
          const proj120 = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(proj120.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 3);
          const parent120 = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(parent120.messages.filter((m) => isWatchdogAlertMessageId(m.id)).length, 1);

          // Manual one-click wakeCheck injects a gentle manual check and updates lastWakeAt without killing anything.
          const manual = yield* watchdog.wakeCheck({ threadId: childThreadId });
          assert.equal(manual.threadId, childThreadId);
          const projAfterManual = yield* orchestrator.getThreadProjection(childThreadId);
          const manualMsg = projAfterManual.messages.find((m) => m.id === manual.messageId);
          assert.isDefined(manualMsg);
          assert.include(manualMsg!.text, "Watchdog check: manual");
          assert.equal(projAfterManual.thread.watchdog?.lastWakeAt, manual.wokenAt);
          assert.isFalse(
            projAfterManual.turnItems.some((item) => item.type === "run_interrupt_request"),
          );
        }),
      ).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "resets on real tool execution or background task changes, and cleanly clears across two consecutive wait rounds without commandId collision",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T11:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        const { childThreadId, childProviderThreadId } = yield* seedParentAndDelegatedChild({
          suffix: "reset-and-two-rounds",
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            {
              taskId: "bg-compile-1",
              kind: "command",
              description: "cargo build --release",
              awaited: true,
            },
          ],
        });

        // Advance to 30m -> wakeCount reaches 2.
        yield* watchdog.sweep;
        yield* TestClock.adjust("10 minutes");
        yield* watchdog.sweep;
        yield* TestClock.adjust("20 minutes");
        yield* watchdog.sweep;
        const beforeProgress = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(beforeProgress.thread.watchdog?.wakeCount, 2);
        const wake2Run = beforeProgress.runs
          .filter((run) => isWatchdogCheckMessageId(run.userMessageId))
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        assert.isDefined(wake2Run);

        // At 35m, worker executes a real tool (`command_execution`) during wake #2 to inspect logs -> resets timer & wakeCount immediately.
        yield* TestClock.adjust("5 minutes");
        const toolAt = yield* DateTime.now;
        const toolEvent = {
          id: EventId.make("evt:child-tool-progress"),
          type: "turn-item.updated" as const,
          threadId: childThreadId,
          runId: wake2Run!.id,
          occurredAt: toolAt,
          payload: {
            id: TurnItemId.make("item:child-tool-progress"),
            threadId: childThreadId,
            runId: wake2Run!.id,
            nodeId: wake2Run!.rootNodeId,
            providerThreadId: childProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: NonNegativeInt.make(4),
            title: "Inspect build log",
            type: "command_execution" as const,
            status: "completed" as const,
            input: "tail -n 20 build.log",
            output: "Compiling crate 140/200",
            exitCode: 0,
            startedAt: toolAt,
            completedAt: toolAt,
            updatedAt: toolAt,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-tool-progress"),
          events: [toolEvent],
        });
        yield* watchdog.handle(toolEvent);

        const afterTool = yield* orchestrator.getThreadShell(childThreadId);
        assert.equal(afterTool?.watchdog?.wakeCount, 0);
        assert.equal(afterTool?.watchdog?.silentSince, DateTime.formatIso(toolAt));
        assert.isUndefined(afterTool?.watchdog?.alertedAt);

        // At 45m (10m after tool): wake #1 of new streak fires.
        yield* TestClock.adjust("10 minutes");
        yield* watchdog.sweep;
        assert.equal((yield* orchestrator.getThreadShell(childThreadId))?.watchdog?.wakeCount, 1);

        // At 47m: background task list changes from bg-compile-1 to bg-compile-2 -> resets streak immediately.
        yield* TestClock.adjust("2 minutes");
        const taskSwapAt = yield* DateTime.now;
        const taskSwapEvent = {
          id: EventId.make("evt:child-pt-swap"),
          type: "provider-thread.updated" as const,
          threadId: childThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: taskSwapAt,
          payload: {
            id: childProviderThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: childThreadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: "native:reset-and-two-rounds",
              strength: "strong" as const,
            },
            nativeConversationHeadRef: null,
            status: "active" as const,
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [
              {
                taskId: "bg-compile-2",
                kind: "command" as const,
                description: "cargo test",
                awaited: true as const,
              },
            ],
            createdAt: DateTime.makeUnsafe(startMs),
            updatedAt: taskSwapAt,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-pt-swap"),
          events: [taskSwapEvent],
        });
        yield* watchdog.handle(taskSwapEvent);
        const afterSwap = yield* orchestrator.getThreadShell(childThreadId);
        assert.equal(afterSwap?.watchdog?.wakeCount, 0);
        assert.equal(afterSwap?.watchdog?.silentSince, DateTime.formatIso(taskSwapAt));

        // Round 1 completes: awaited tasks become empty -> watchdog cleared completely.
        yield* TestClock.adjust("2 minutes");
        const finish1At = yield* DateTime.now;
        const cleared1Event = {
          ...taskSwapEvent,
          id: EventId.make("evt:child-pt-cleared-1"),
          occurredAt: finish1At,
          payload: {
            ...taskSwapEvent.payload,
            pendingBackgroundTasks: [],
            updatedAt: finish1At,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-pt-cleared-1"),
          events: [cleared1Event],
        });
        yield* watchdog.handle(cleared1Event);
        assert.isUndefined((yield* orchestrator.getThreadShell(childThreadId))?.watchdog);

        // Round 2 on the SAME child thread: starts a new awaited task, wakes once, then finishes.
        yield* TestClock.adjust("5 minutes");
        const round2StartAt = yield* DateTime.now;
        const round2StartEvent = {
          ...taskSwapEvent,
          id: EventId.make("evt:child-pt-round2"),
          occurredAt: round2StartAt,
          payload: {
            ...taskSwapEvent.payload,
            pendingBackgroundTasks: [
              {
                taskId: "bg-deploy-2",
                kind: "command" as const,
                description: "pnpm build",
                awaited: true as const,
              },
            ],
            updatedAt: round2StartAt,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-pt-round2"),
          events: [round2StartEvent],
        });
        yield* watchdog.handle(round2StartEvent);
        assert.equal((yield* orchestrator.getThreadShell(childThreadId))?.watchdog?.wakeCount, 0);

        yield* TestClock.adjust("10 minutes");
        yield* watchdog.sweep;
        assert.equal((yield* orchestrator.getThreadShell(childThreadId))?.watchdog?.wakeCount, 1);

        // Round 2 completes -> MUST clear again without hitting Round 1's clear CommandReceipt!
        yield* TestClock.adjust("1 minute");
        const finish2At = yield* DateTime.now;
        const cleared2Event = {
          ...taskSwapEvent,
          id: EventId.make("evt:child-pt-cleared-2"),
          occurredAt: finish2At,
          payload: {
            ...taskSwapEvent.payload,
            pendingBackgroundTasks: [],
            updatedAt: finish2At,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-pt-cleared-2"),
          events: [cleared2Event],
        });
        yield* watchdog.handle(cleared2Event);
        assert.isUndefined((yield* orchestrator.getThreadShell(childThreadId))?.watchdog);
        assert.deepStrictEqual(yield* projections.getWatchdogCandidateThreadIds(), []);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "strictly exempts daemon commands, needsUserAction waits, pending questions, PR watches, and enforces wakeCheck preconditions",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T12:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        // 1. Daemon background command (awaited omitted)
        const daemon = yield* seedParentAndDelegatedChild({
          suffix: "daemon",
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            { taskId: "dev-server", kind: "command", description: "vite dev" },
          ],
        });

        // 2. Human-action awaited task (sign-in link)
        const humanWait = yield* seedParentAndDelegatedChild({
          suffix: "human-wait",
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            {
              taskId: "oauth-login",
              kind: "command",
              description: "gh auth login",
              awaited: true,
              needsUserAction: true,
            },
          ],
        });

        // 3. PR watch monitor (managed by PullRequestWatchReactor)
        const prWatch = yield* seedParentAndDelegatedChild({
          suffix: "pr-watch",
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            {
              taskId: "pull-request-watch:github.com/shkinsem/t3code#11",
              kind: "monitor",
              description: "Watching pull request #11",
              awaited: true,
            },
          ],
        });

        // 4. Child waiting on pending user_input runtime request
        const pendingAsk = yield* seedParentAndDelegatedChild({
          suffix: "pending-ask",
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            { taskId: "bg-ask", kind: "command", description: "sleep 600", awaited: true },
          ],
        });
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make("cmd:pending-ask-req"),
          events: [
            {
              id: EventId.make("evt:pending-ask-req"),
              type: "runtime-request.updated",
              threadId: pendingAsk.childThreadId,
              runId: pendingAsk.childRunId,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("req:ask-1"),
                nodeId: NodeId.make("node:child:pending-ask"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });

        // 5. Settled delegated child thread
        const settled = yield* seedParentAndDelegatedChild({
          suffix: "settled",
          childRunStatus: "completed",
          pendingBackgroundTasks: [],
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle-child"),
          threadId: settled.childThreadId,
        });

        // Advance 2 hours and sweep repeatedly.
        yield* TestClock.adjust("120 minutes");
        yield* watchdog.sweep;

        for (const candidate of [daemon, humanWait, prWatch, pendingAsk, settled]) {
          const childProj = yield* orchestrator.getThreadProjection(candidate.childThreadId);
          assert.isUndefined(childProj.thread.watchdog);
          assert.equal(childProj.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 0);
          const parentProj = yield* orchestrator.getThreadProjection(candidate.parentThreadId);
          assert.equal(parentProj.messages.filter((m) => isWatchdogAlertMessageId(m.id)).length, 0);
        }

        // Manual wakeCheck enforces typed rejections and never writes watchdog state to ineligible threads.
        const missingErr = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: ThreadId.make("thread:does-not-exist") }),
        );
        assert.equal(missingErr.reason, "not_found");

        const settledErr = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: settled.childThreadId }),
        );
        assert.equal(settledErr.reason, "settled");

        const daemonErr = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: daemon.childThreadId }),
        );
        assert.equal(daemonErr.reason, "not_waiting");
        assert.isUndefined((yield* orchestrator.getThreadShell(daemon.childThreadId))?.watchdog);

        const pendingAskErr = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: pendingAsk.childThreadId }),
        );
        assert.equal(pendingAskErr.reason, "not_waiting");

        const nonMonitoredRootErr = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: daemon.parentThreadId }),
        );
        assert.equal(nonMonitoredRootErr.reason, "not_waiting");
        assert.isUndefined((yield* orchestrator.getThreadShell(daemon.parentThreadId))?.watchdog);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "supports custom short thresholds, preserves restart idempotency, isolates parent notification failures, and uses the partial watchdog index",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T13:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        // Verify SQLite uses the partial index for watchdog state lookup (zero full-table scan).
        const planRows = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT thread_id
          FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_projection_threads_watchdog_idx
          WHERE deleted_at IS NULL
            AND archived_at IS NULL
            AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.watchdog') END = 'object'
        `;
        assert.isTrue(
          planRows.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_watchdog_idx"),
          ),
        );

        const { childThreadId } = yield* seedParentAndDelegatedChild({
          suffix: "remote-short",
          remote: true,
          childRunStatus: "completed",
          pendingBackgroundTasks: [
            { taskId: "remote-build", kind: "command", description: "make all", awaited: true },
          ],
        });

        const shortConfig = {
          wakeThresholdsMs: [60_000, 120_000, 180_000],
          maxAutoWakes: 3,
          alertThresholdMs: 180_000,
        };

        // Simulate a server returning after 2.5 minutes: jumps cleanly to round 2 with a single wake (no burst).
        yield* TestClock.adjust("150 seconds");
        yield* watchdog.sweep.pipe(
          Effect.provideService(
            WaitingThreadWatchdogService.WaitingThreadWatchdogConfigRef,
            shortConfig,
          ),
        );

        const proj1 = yield* orchestrator.getThreadProjection(childThreadId);
        const wakes1 = proj1.messages.filter((m) => isWatchdogCheckMessageId(m.id));
        assert.equal(wakes1.length, 1);
        assert.equal(proj1.thread.watchdog?.wakeCount, 2);

        // Repeating sweep immediately after restart does not re-fire round 2.
        yield* TestClock.adjust("10 seconds");
        yield* watchdog.sweep.pipe(
          Effect.provideService(
            WaitingThreadWatchdogService.WaitingThreadWatchdogConfigRef,
            shortConfig,
          ),
        );
        const projAfterRepeat = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(
          projAfterRepeat.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length,
          1,
        );

        // Next threshold at 3m fires round 3 and raises alertedAt on the remote worker shell for Hub UI.
        yield* TestClock.adjust("20 seconds");
        yield* watchdog.sweep.pipe(
          Effect.provideService(
            WaitingThreadWatchdogService.WaitingThreadWatchdogConfigRef,
            shortConfig,
          ),
        );
        const shell = yield* orchestrator.getThreadShell(childThreadId);
        assert.equal(shell?.watchdog?.wakeCount, 3);
        assert.isTrue(shell?.watchdog?.exhausted);
        assert.isDefined(shell?.watchdog?.alertedAt);
      }).pipe(Effect.provide(makeTestLayers())),
  );
});
