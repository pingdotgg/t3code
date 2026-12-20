import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
            status: input.childRunStatus ?? "waiting",
            requestedAt: now,
            startedAt: now,
            completedAt: input.childRunStatus === "completed" ? now : null,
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
      childProviderThreadId,
      taskId,
    };
  });

describe("WaitingThreadWatchdogService", () => {
  it.effect(
    "escalates 10m -> 30m -> 60m non-destructively, caps at 3 wakes, alerts parent without failing task, and supports manual wakeCheck",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T10:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        const { parentThreadId, childThreadId, taskId } = yield* seedParentAndDelegatedChild({
          suffix: "escalate",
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

        // At 10m: wake #1 fires.
        yield* TestClock.adjust("1 minute");
        yield* watchdog.sweep;
        const proj10 = yield* orchestrator.getThreadProjection(childThreadId);
        const wakes10 = proj10.messages.filter((m) => isWatchdogCheckMessageId(m.id));
        assert.equal(wakes10.length, 1);
        assert.include(wakes10[0]!.text, "Watchdog check 1/3");
        assert.include(wakes10[0]!.text, "No background process was terminated");
        assert.equal(proj10.thread.watchdog?.wakeCount, 1);
        assert.isUndefined(proj10.thread.watchdog?.alertedAt);

        // Repeating sweep at 15m is idempotent (no duplicate wake #1).
        yield* TestClock.adjust("5 minutes");
        yield* watchdog.sweep;
        const proj15 = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(proj15.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 1);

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

        // At 90m and 120m: cap reached -> zero further automatic wakes, zero duplicate parent alerts.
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
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "resets silence timer and wakeCount immediately when new progress arrives, and clears when awaited work ends",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T11:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        const { childThreadId, childRunId, childProviderThreadId } =
          yield* seedParentAndDelegatedChild({
            suffix: "reset-progress",
            pendingBackgroundTasks: [
              {
                taskId: "bg-compile",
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
        const beforeProgress = yield* orchestrator.getThreadShell(childThreadId);
        assert.equal(beforeProgress?.watchdog?.wakeCount, 2);

        // At 35m, worker reports progress via assistant message -> handle resets timer & wakeCount immediately.
        yield* TestClock.adjust("5 minutes");
        const progressAt = yield* DateTime.now;
        const progressEvent = {
          id: EventId.make("evt:child-assistant-progress"),
          type: "message.updated" as const,
          threadId: childThreadId,
          runId: childRunId,
          occurredAt: progressAt,
          payload: {
            id: MessageId.make("msg:child-assistant-progress"),
            threadId: childThreadId,
            runId: childRunId,
            nodeId: NodeId.make("node:child:reset-progress"),
            role: "assistant" as const,
            createdBy: "agent" as const,
            creationSource: "provider" as const,
            text: "Checked logs: build is still compiling at 60%, continuing to wait.",
            attachments: [],
            streaming: false,
            createdAt: progressAt,
            updatedAt: progressAt,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-progress"),
          events: [progressEvent],
        });
        yield* watchdog.handle(progressEvent);

        const afterProgress = yield* orchestrator.getThreadShell(childThreadId);
        assert.equal(afterProgress?.watchdog?.wakeCount, 0);
        assert.equal(afterProgress?.watchdog?.silentSince, DateTime.formatIso(progressAt));
        assert.isUndefined(afterProgress?.watchdog?.alertedAt);

        // 5 minutes later (40m total, only 5m since progress): does NOT fire wake yet.
        yield* TestClock.adjust("5 minutes");
        yield* watchdog.sweep;
        const proj40 = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(proj40.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 2);

        // When the awaited background command finishes, watchdog state is cleared completely.
        const finishAt = yield* DateTime.now;
        const clearedEvent = {
          id: EventId.make("evt:child-pt-cleared"),
          type: "provider-thread.updated" as const,
          threadId: childThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: finishAt,
          payload: {
            id: childProviderThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: childThreadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: "native:reset-progress",
              strength: "strong" as const,
            },
            nativeConversationHeadRef: null,
            status: "active" as const,
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            createdAt: DateTime.makeUnsafe(startMs),
            updatedAt: finishAt,
          },
        };
        yield* sink.write({
          commandId: CommandId.make("cmd:child-pt-cleared"),
          events: [clearedEvent],
        });
        yield* watchdog.handle(clearedEvent);

        const afterFinish = yield* orchestrator.getThreadShell(childThreadId);
        assert.isUndefined(afterFinish?.watchdog);
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "strictly exempts daemon background commands, needsUserAction waits, pending questions, and PR watch monitors",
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

        // Advance 2 hours and sweep repeatedly.
        yield* TestClock.adjust("120 minutes");
        yield* watchdog.sweep;

        for (const candidate of [daemon, humanWait, prWatch, pendingAsk]) {
          const childProj = yield* orchestrator.getThreadProjection(candidate.childThreadId);
          assert.isUndefined(childProj.thread.watchdog);
          assert.equal(childProj.messages.filter((m) => isWatchdogCheckMessageId(m.id)).length, 0);
          const parentProj = yield* orchestrator.getThreadProjection(candidate.parentThreadId);
          assert.equal(parentProj.messages.filter((m) => isWatchdogAlertMessageId(m.id)).length, 0);
        }
      }).pipe(Effect.provide(makeTestLayers())),
  );

  it.effect(
    "supports custom short thresholds and preserves idempotency across restart without bursting",
    () =>
      Effect.gen(function* () {
        const startMs = Date.parse("2026-12-20T13:00:00.000Z");
        yield* TestClock.setTime(startMs);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const watchdog = yield* WaitingThreadWatchdogService.WaitingThreadWatchdogService;

        const { childThreadId } = yield* seedParentAndDelegatedChild({
          suffix: "remote-short",
          remote: true,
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

        // Missing thread returns typed not_found error from wakeCheck.
        const missingError = yield* Effect.flip(
          watchdog.wakeCheck({ threadId: ThreadId.make("thread:does-not-exist") }),
        );
        assert.equal(missingError._tag, "OrchestrationV2WakeCheckThreadError");
        assert.equal(missingError.reason, "not_found");
      }).pipe(Effect.provide(makeTestLayers())),
  );
});
