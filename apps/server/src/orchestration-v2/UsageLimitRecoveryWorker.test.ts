import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "fails local and remote delegated children promptly when autoResumeLimitedThreads is false, delivering once without orphans while allowing unrelated models",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const fableSelection = { instanceId, model: "claude-fable-5-2" };
        const opusSelection = { instanceId, model: "claude-opus-5-5" };
        const cwd = yield* checkpointWorkspace("quota-fast-fail-delegates");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: fableSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-quota-fast-fail-",
          name: "quota-fast-fail",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: false },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:quota-fast-fail"),
            "Quota Fast Fail",
          ),
        });
        const layerTest = OrchestratorMcpService.layer.pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:quota-fast-fail-parent");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:quota-fast-fail"),
            title: "Parent",
            modelSelection: opusSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Run delegated checks",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

          // First Fable delegate starts and fails with a model-scoped usage limit.
          const firstChildRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-fable-1"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "First Fable task",
            modelSelection: fableSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(firstChildRunning);

          const firstTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const firstChildThreadId = firstTask.childThreadId!;
          const firstChild = turns.find((entry) => entry.turn.threadId === firstChildThreadId)!;
          const firstChildTurn = (yield* orchestrator.getThreadProjection(firstChildThreadId))
            .providerTurns[0]!;
          const now = yield* DateTime.now;
          const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 6 }));
          const firstChildFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === firstChild.turn.runId &&
              event.payload.status === "failed",
          );
          yield* Effect.forEach(
            [
              // Prepend a running retry item before the scoped failed terminal to verify provisional retries
              // never poison unrelated models with an unscoped account-wide refusal.
              {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make("item:fable-1-running-retry"),
                  threadId: firstChildThreadId,
                  runId: firstChild.turn.runId,
                  nodeId: firstChild.turn.rootNodeId,
                  providerThreadId: firstChildTurn.providerThreadId,
                  providerTurnId: firstChildTurn.id,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "running",
                  title: "Retrying after rate limit",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  type: "error",
                  failure: {
                    class: "usage_limit",
                    code: "api_error_429",
                    message: `Claude usage limit reached. Resets at ${resetAt}.`,
                    retryable: true,
                    resetAt,
                  },
                  retry: {
                    attempt: 1,
                    maxAttempts: 5,
                    retryDelayMs: 1_000,
                  },
                },
              },
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...firstChildTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: firstChildTurn.providerThreadId,
                providerTurnId: firstChildTurn.id,
                runOrdinal: firstChild.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: `Claude usage limit reached. Resets at ${resetAt}.`,
                  code: "api_error_429",
                  retryable: false,
                  resetAt,
                },
                modelCooldown: { resetAt },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(firstChild.events, event),
            { discard: true },
          );
          const drainWithLaunchSlot = Effect.gen(function* () {
            while (yield* worker.runOnce({ launchSlot: { capacity: 2, release: Effect.void } })) {
              // drain all pending effects with a launch slot
            }
          });
          yield* Fiber.join(firstChildFailed);
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
          assert.lengthOf(turns, 2);

          // Second local Fable delegate with an agent follow-up already queued before admission refusal
          // must still hold its follow-up (`queueHeld: true`), finalize the failed task, and notify the parent once.
          const secondTaskSettled = yield* watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.threadId === parentThreadId &&
              event.payload.id !== firstTask.id &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-fable-2"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Second Fable task",
            modelSelection: fableSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const secondTaskCreated = (yield* orchestrator.getThreadProjection(
            parentThreadId,
          )).subagents.find((item) => item.id !== firstTask.id)!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("delegate-fable-2-queued-followup"),
            threadId: secondTaskCreated.childThreadId!,
            messageId: MessageId.make("message:delegate-fable-2-queued-followup"),
            text: "Queued follow-up note",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* drainWithLaunchSlot;
          yield* Fiber.join(secondTaskSettled);

          // No provider turn was opened for the quota-rejected child, and its queued follow-up is held.
          assert.lengthOf(turns, 2);
          const parentAfterLocal = yield* orchestrator.getThreadProjection(parentThreadId);
          const secondTask = parentAfterLocal.subagents.find((item) => item.id !== firstTask.id)!;
          assert.equal(secondTask.status, "failed");
          assert.include(secondTask.result ?? "", "claude-fable-5-2");
          assert.include(secondTask.result ?? "", resetAt);

          const secondChildProjection = yield* orchestrator.getThreadProjection(
            secondTask.childThreadId!,
          );
          assert.equal(secondChildProjection.runs[0]?.status, "failed");
          assert.isNull(secondChildProjection.runs[0]?.startedAt);
          assert.equal(secondChildProjection.runs[1]?.status, "queued");
          assert.isTrue(secondChildProjection.runs[1]?.queueHeld);
          assert.isEmpty(secondChildProjection.providerSessions);
          const secondTransfers = secondChildProjection.contextTransfers.filter(
            (transfer) => transfer.type === "subagent_result",
          );
          assert.lengthOf(secondTransfers, 1);

          // Remote-delegated Fable thread (`delegatedFrom != null`) also fails promptly and exposes its error on activity view.
          const remoteThreadId = ThreadId.make("thread:quota-fast-fail-remote");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-remote-fable"),
            threadId: remoteThreadId,
            projectId: ProjectId.make("project:quota-fast-fail"),
            title: "Remote Fable Worker",
            modelSelection: fableSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "link", label: "Remote Host" },
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:remote-parent"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote Parent",
            },
          });
          const remoteFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === remoteThreadId &&
              event.payload.status === "failed",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-remote-fable"),
            threadId: remoteThreadId,
            messageId: MessageId.make("message:start-remote-fable"),
            text: "Remote Fable task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* drainWithLaunchSlot;
          yield* Fiber.join(remoteFailed);
          assert.lengthOf(turns, 2);

          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:quota-fast-fail"),
            requestNamespace: "remote-task:parent",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "remote-task:parent",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const remoteRead = yield* service.readThread(scope, {
            threadId: remoteThreadId,
            view: "activity",
            limit: 100,
            runLimit: 50,
            afterPosition: 0,
          });
          assert.equal(remoteRead.recentRuns[0]?.status, "failed");
          const remoteErrorItem = remoteRead.items.find((item) => item.type === "error");
          assert.isDefined(remoteErrorItem);
          assert.include(remoteErrorItem?.text ?? "", "claude-fable-5-2");
          assert.include(remoteErrorItem?.text ?? "", resetAt);

          // Control: an unrelated model (Opus) on the same account is NOT blocked by Fable's model cooldown
          // and delivers its completed answer normally to the parent.
          yield* drainWithLaunchSlot;
          const opusRunning = yield* turnRunning();
          const opusTaskCompleted = yield* watch(
            (event) =>
              event.type === "subagent.updated" &&
              event.threadId === parentThreadId &&
              event.payload.status === "completed",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-opus-control"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Opus control task",
            modelSelection: opusSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const opusStart = yield* worker
            .runOnce({ launchSlot: { capacity: 2, release: Effect.void } })
            .pipe(Effect.forkScoped);
          yield* Fiber.join(opusRunning);
          assert.lengthOf(turns, 3);

          const parentWithOpus = yield* orchestrator.getThreadProjection(parentThreadId);
          const opusTask = parentWithOpus.subagents.find(
            (item) => item.id !== firstTask.id && item.id !== secondTask.id,
          )!;
          const opusChildThreadId = opusTask.childThreadId!;
          const opusChild = turns.find((entry) => entry.turn.threadId === opusChildThreadId)!;
          const opusChildTurn = (yield* orchestrator.getThreadProjection(opusChildThreadId))
            .providerTurns[0]!;
          const completedAt = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "message.updated",
                driver,
                message: {
                  id: MessageId.make("message:opus-control-reply"),
                  threadId: opusChildThreadId,
                  runId: opusChild.turn.runId,
                  nodeId: opusChild.turn.rootNodeId,
                  role: "assistant",
                  text: "Opus completed cleanly.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: completedAt,
                  updatedAt: completedAt,
                },
              },
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...opusChildTurn, status: "completed", completedAt },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: opusChildTurn.providerThreadId,
                providerTurnId: opusChildTurn.id,
                runOrdinal: opusChild.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(opusChild.events, event),
            { discard: true },
          );
          yield* Fiber.join(opusStart);
          yield* Fiber.join(opusTaskCompleted);
          yield* drainWithLaunchSlot;
          const finalParent = yield* orchestrator.getThreadProjection(parentThreadId);
          const deliveredOpus = finalParent.subagents.find((item) => item.id === opusTask.id)!;
          assert.equal(deliveredOpus.status, "completed");
          assert.equal(deliveredOpus.result, "Opus completed cleanly.");
          // Draining subsequent work must not duplicate parent result deliveries.
          const finalSecondChild = yield* orchestrator.getThreadProjection(
            secondTask.childThreadId!,
          );
          assert.lengthOf(
            finalSecondChild.contextTransfers.filter((t) => t.type === "subagent_result"),
            1,
          );
          const finalOpusChild = yield* orchestrator.getThreadProjection(opusChildThreadId);
          assert.lengthOf(
            finalOpusChild.contextTransfers.filter((t) => t.type === "subagent_result"),
            1,
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
