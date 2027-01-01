import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import {
  CLAUDE_AGENT_SDK_REPLAY_PROTOCOL,
  ClaudeOrchestratorReplayHarness,
} from "./Adapters/ClaudeAdapter.testkit.ts";
import { ClaudeSdkFrames as F } from "./Adapters/ClaudeQueryFake.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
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
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread:limited"),
      relationshipToParent: null,
    },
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

  it("resumes but never snoozes a completed run whose subagent was limited", () => {
    const thread = { ...failedThread(HOUR_MS, -HOUR_MS), status: "completed" as const };
    const arm = limitRecoveryCommand(thread, true, nowMs, true);
    assert(arm?.type === "thread.metadata.update");
    assert.include(arm.limitRecovery, { autoResume: true, snooze: false });
    assert.isNull(limitRecoveryCommand(thread, false, nowMs, true));
    // The parent kept working past the reset of its subagent's limit.
    const outlasted = { ...failedThread(0, HOUR_MS), status: "completed" as const };
    assert.equal(limitRecoveryCommand(outlasted, true, nowMs)?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "after a long limit", cancelStatus: "failed", resumed: false },
    { cancel: "before a successful retry", cancelStatus: "failed", resumed: false },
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
          adapterRegistry: ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              adapter
                .openSession(input)
                .pipe(Effect.map((session) => ({ ...session, isUsageLoginCurrent: () => true }))),
          }),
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
          const createParent = {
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
          } as const;
          yield* orchestrator.dispatch(createParent);
          const parentRunning = yield* turnRunning();
          const startParent = {
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          } as const;
          yield* orchestrator.dispatch(startParent);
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
          const sweep = Effect.suspend(() => sweeps.get("usage-limit-recovery")!);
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
          const queued =
            cancel === "after its limit"
              ? yield* service.sendToThread(scope, {
                  threadId: childThreadId,
                  message: "Also check the logs",
                  mode: "queue",
                  clientRequestId: "queue-before-limit",
                })
              : undefined;
          const now = yield* DateTime.now;
          if (cancel === "after its limit") {
            // A linked caller may wait on a thread without a local parent. Its own
            // resume must keep that wait open until the user cancels it.
            const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
              .providerTurns[0]!;
            const ended = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === parentRun.id &&
                event.payload.status === "failed",
            );
            yield* Queue.offer(turns[0]!.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: parentTurn.providerThreadId,
              providerTurnId: parentTurn.id,
              runOrdinal: turns[0]!.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              threadDisposition: "reusable",
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
                code: null,
                retryable: false,
              },
            });
            yield* Fiber.join(ended);
            yield* worker.drain();
          }
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const successfulRetry = cancel === "before a successful retry";
          const longLimit = cancel === "after a long limit" || successfulRetry;
          const resetAt = DateTime.formatIso(
            DateTime.add(now, longLimit ? { minutes: 10 } : { minutes: 1 }),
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
                  resetAt,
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
            if (cancel === "never") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("queue-follow-up"),
                threadId: childThreadId,
                messageId: MessageId.make("message:queue-follow-up"),
                text: "Check one more case",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                notification: {
                  source: { kind: "subagent" },
                  outcome: "completed",
                  summary: "Done",
                  sourceRunId: child.turn.runId!,
                },
                createdBy: "agent",
                creationSource: "server",
              });
            }
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          if (cancel === "never") {
            // The child's own wake waits for the reset; the task and a linked parent's wait do not.
            const status = yield* service.taskStatus(scope, task.id);
            assert.deepInclude(status, {
              status: "failed",
              workState: "result_available",
              hasPendingChildRuns: false,
            });
            for (const runId of [child.turn.runId, undefined]) {
              const waited = yield* service.waitForThread(scope, {
                threadId: childThreadId,
                ...(runId ? { runId } : {}),
                untilDelegatedWorkSettled: true,
                timeoutMs: 1_000,
              });
              assert.deepInclude(waited, { status: "failed", timedOut: false });
            }
          }
          yield* sweep;
          yield* worker.drain();
          if (cancel === "after its limit") {
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const delivery = parent.runs[0]!.delegatedCompletion!.delivery!;
            yield* orchestrator.dispatch({
              ...startParent,
              commandId: CommandId.make("queue-delegated-result"),
              messageId: delivery.messageId,
              text: "Review finished",
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            });
            const waiter = yield* service
              .waitForThread(
                { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
                {
                  threadId: parentThreadId,
                  runId: parentRun.id,
                  untilDelegatedWorkSettled: true,
                  timeoutMs: 1000,
                },
              )
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust(0);
            assert.isUndefined(waiter.pollUnsafe());
            const { runId, resetAt } = parent.thread.limitRecovery!;
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: parentThreadId,
              commandId: CommandId.make("cancel-parent-auto-resume"),
              limitRecovery: { runId, resetAt, autoResume: false },
            });
            // A timeout rereads the projection. The metadata change must wake this wait first.
            assert.deepInclude(yield* Fiber.join(waiter), { status: "failed", timedOut: false });
          }
          if (cancel === "after its limit" || longLimit) cancelled = yield* cancelTask;
          if (longLimit) {
            // Only a provider turn that actually used the limited model can reopen it.
            yield* TestClock.adjust(1);
            const threadId = ThreadId.make("foreground");
            yield* orchestrator.dispatch({
              ...createParent,
              threadId,
              commandId: CommandId.make("create-foreground"),
            });
            const running = yield* turnRunning();
            yield* orchestrator.dispatch({
              ...startParent,
              threadId,
              commandId: CommandId.make("start-foreground"),
              messageId: MessageId.make("foreground"),
            });
            yield* worker.drain();
            yield* Fiber.join(running);
            const foreground = turns.find((entry) => entry.turn.threadId === threadId)!;
            const root = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            const done = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === foreground.turn.runId &&
                event.payload.status === "completed",
            );
            yield* Queue.offer(foreground.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...root,
                status: "completed",
                completedAt: yield* DateTime.now,
                model: successfulRetry ? modelSelection.model : "rerouted-model",
                turnTokenUsage: {
                  usageStatus: "complete",
                  usageScope: "main_agent",
                  hasSubagents: false,
                  inputTokens: 12,
                  outputTokens: 4,
                },
                nativeTurnRef: { driver, nativeId: "native-foreground", strength: "strong" },
              },
            });
            yield* Queue.offer(foreground.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: root.providerThreadId,
              providerTurnId: root.id,
              runOrdinal: foreground.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(done);
            yield* worker.drain();
            // Cancelling the snoozed task on its own does not refill its account.
            yield* orchestrator.dispatch({ ...delegation, commandId: CommandId.make("blocked") });
            const sibling = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((item) => item.id !== task.id)!;
            yield* worker.runOnce({
              launchSlot: { capacity: 1, release: Effect.void },
            });
            const blocked = yield* orchestrator.getThreadProjection(sibling.childThreadId!);
            if (successfulRetry) {
              assert.isTrue(turns.some((entry) => entry.turn.threadId === sibling.childThreadId));
            } else {
              assert.equal(blocked.runs[0]?.status, "failed");
              assert.isNull(blocked.runs[0]?.startedAt);
              const error = blocked.turnItems.find((item) => item.type === "error");
              assert.equal(error?.failure.class, "usage_limit");
              assert.equal(error?.failure.resetAt, resetAt);
              assert.include(error!.failure.message, resetAt);
              yield* worker.drain();
              const result = yield* service.taskStatus(scope, sibling.id);
              assert.equal(result.status, "failed");
              assert.equal(result.workState, "result_available");
              assert.include(result.summary ?? "", resetAt);
              assert.lengthOf(turns, 3);
              yield* sweep;
              yield* TestClock.adjust("10 minutes");
              yield* sweep;
              yield* worker.drain();
              const retried = turns.find((entry) => entry.turn.threadId === sibling.childThreadId);
              assert.include(retried?.turn.message.text ?? "", delegation.task);
            }
          }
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
          if (queued) {
            assert.equal(
              childAfter.runs.find((run) => run.id === queued.runId)?.status,
              "cancelled",
            );
            assert.isFalse(childAfter.thread.limitRecovery?.autoResume);
          }
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed
              ? ["Review the change", "Continue where you left off.", "Check one more case"]
              : queued
                ? ["Review the change", "Also check the logs"]
                : ["Review the change"],
          );
          if (resumed) {
            const followUp = childAfter.runs.find(
              (run) => run.userMessageId === "message:queue-follow-up",
            );
            assert.equal(followUp?.status, "queued");
            assert.notEqual(followUp?.queueHeld, true);
            // Restart after the worker scheduled the resume but before the provider received it.
            const unsent = childAfter.runs.find(
              (run) => run.usageLimitContinuationOfRunId === child.turn.runId,
            )!;
            assert.equal(unsent.status, "starting");
            const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const retired = parent.subagents.find((item) => item.id === unsent.delegatedTaskId);
            assert.equal(retired?.completionDelivery?.state, "disposed");
            yield* sweep;
          }
          yield* worker.drain();
          assert.lengthOf(
            turns.filter((entry) => entry.turn.threadId === childThreadId),
            resumed ? 2 : 1,
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

it.effect("finds completed runs with a limited subagent, except in delegated threads", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parentId = ThreadId.make("thread:limited-parent");
    const childId = ThreadId.make("thread:limited-child");
    for (const threadId of [parentId, childId]) {
      const thread = makeThread(threadId, now, {
        lineage: {
          parentThreadId: threadId === childId ? parentId : null,
          rootThreadId: parentId,
          relationshipToParent: threadId === childId ? "subagent" : null,
        },
      });
      const run = makeRun(threadId, RunId.make(`run:${threadId}`), now, {
        status: "completed",
        completedAt: now,
        limitedSubagents: {
          ids: [NodeId.make("node:limited")],
          // The parent outlasted the reset.
          resetAt: DateTime.formatIso(DateTime.subtract(now, { minutes: 5 })),
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent(`event:${threadId}`, thread, now),
          runEvent(`event:run:${threadId}`, "run.created", run, now),
        ],
      });
    }
    const find = (threadId: ThreadId, activeLimitsOnly = false) =>
      store
        .getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: true,
          threadId,
          activeLimitsOnly,
        })
        .pipe(Effect.map((rows) => rows.map((row) => row.status)));
    assert.deepEqual(yield* find(parentId), ["completed"]);
    assert.deepEqual(yield* find(childId), []);
    // The parent's own model is not limited, so nothing else may be held back.
    assert.deepEqual(yield* find(parentId, true), []);
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "limited-subagent-candidates" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      ),
    ),
  ),
);

it.effect.each([
  { stopped: "only its Claude subagent", parentLimited: false },
  {
    stopped: "only its Claude subagent and arming it first fails",
    parentLimited: false,
    armingFails: true,
  },
  {
    stopped: "only its Claude subagent and its error text names the reset",
    parentLimited: false,
    gatewayReset: " (reset after 1m0s)",
  },
  {
    stopped: "only its Claude subagent and only the hub knows the reset",
    parentLimited: false,
    gatewayReset: "",
  },
  { stopped: "both it and its Claude subagent", parentLimited: true },
])(
  "continues the thread at the reset after a usage limit stops $stopped",
  ({ parentLimited, armingFails = false, gatewayReset }) =>
    Effect.gen(function* () {
      const name = "claude-subagent-limit";
      const threadId = ThreadId.make(`thread:${name}`);
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      };
      const prompt = "Have a subagent count the words in README.md.";
      const limit = "You've hit your weekly limit";
      const agentError = `Agent terminated early due to an API error: ${
        gatewayReset === undefined
          ? limit
          : `API Error: Request rejected (429) · All credentials for model haylo-alpha are cooling down${gatewayReset}`
      } (error type rate_limit, HTTP 429, model sent to the API: ${
        gatewayReset === undefined ? modelSelection.model : "haylo-alpha"
      })`;
      const agent = { taskId: "task-limited", toolUseId: "toolu-limited" };
      const frames = [
        F.init(),
        F.assistantToolUse({
          id: agent.toolUseId,
          name: "Agent",
          input: { description: "Count words", prompt: "Count the words in README.md" },
        }),
        F.taskStarted({
          ...agent,
          description: "Count words",
          taskType: "local_agent",
          isBackgrounded: false,
          prompt: "Count the words in README.md",
        }),
        ...(gatewayReset === undefined
          ? [F.rateLimit({ status: "rejected", rateLimitType: "seven_day_sonnet", resetsAt: 60 })]
          : []),
        F.taskNotification({ ...agent, status: "failed", summary: agentError }),
        F.toolResult({ toolUseId: agent.toolUseId, content: agentError, isError: true }),
        ...(parentLimited
          ? [
              F.assistantError("rate_limit", { text: limit }),
              F.raw({
                ...F.result({ result: limit, isError: true, terminalReason: "api_error" }),
                api_error_status: 429,
              }),
            ]
          : [
              F.assistantText("The subagent hit a usage limit."),
              F.result({ result: "The subagent hit a usage limit." }),
            ]),
      ];
      const offer = (content: string) => ({
        type: "expect_outbound" as const,
        frame: {
          type: "prompt.offer",
          message: {
            type: "user",
            message: { role: "user", content },
            parent_tool_use_id: null,
          },
        },
      });
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
        provider: ClaudeOrchestratorReplayHarness.driver,
        protocol: CLAUDE_AGENT_SDK_REPLAY_PROTOCOL,
        version: "test",
        scenario: name,
        entries: [
          {
            type: "expect_outbound",
            frame: {
              type: "query.open",
              options: {
                model: modelSelection.model,
                tools: { type: "preset", preset: "claude_code" },
                permissionMode: "bypassPermissions",
                allowDangerouslySkipPermissions: true,
                sessionId: "00000000-0000-4000-8000-000000000000",
                settings: { showThinkingSummaries: true },
              },
            },
          },
          offer(prompt),
          ...frames.map((frame) => ({ type: "emit_inbound" as const, frame })),
          offer(
            [
              "Note: a usage limit stopped these subagents before they finished. They will not continue on their own, so resume what you still need and wait for its result:",
              `- subagent: Count words (id ${agent.taskId}; resume it with SendMessage to '${agent.taskId}')`,
              "",
              "User message:",
              "Continue where you left off.",
            ].join("\n"),
          ),
          { type: "emit_inbound", frame: F.result({ result: "Done." }) },
        ],
      });
      const settings = { autoResumeLimitedThreads: true };
      let failing = armingFails;
      const armFailed = yield* Deferred.make<void>();
      const base = ProviderReplayHarness.layerWithRegistry(
        { name },
        ClaudeOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript),
        {
          runEffectWorker: false,
          settings,
          providerInstances: {
            getInstance: () =>
              Effect.succeed({
                snapshot: {
                  getSnapshot: Effect.succeed({ auth: { endpoint: "http://hub.test" } }),
                },
              } as never),
          },
          wrapProjectionStore: (store) => ({
            ...store,
            getLimitRecoveryCandidates: (options) => {
              if (!failing || options.threadId === undefined) {
                return store.getLimitRecoveryCandidates(options);
              }
              return Deferred.succeed(armFailed, undefined).pipe(
                Effect.andThen(
                  Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "busy" })),
                ),
              );
            },
          }),
        },
      ).pipe(
        Layer.provide(
          Layer.succeed(UsageLimitResetFallback, {
            resetAt: (_driver, _endpoint, model) =>
              Effect.succeed(
                gatewayReset === "" && model === "haylo-alpha" ? "1970-01-01T00:01:00.000Z" : null,
              ),
          }),
        ),
      );
      let sweep: Effect.Effect<void> = Effect.void;
      const recovery = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(settings),
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
                }),
            }),
          ),
        ),
        Layer.provideMerge(base),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const ended = yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.completedAt !== null,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:claude-limit"),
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
          commandId: CommandId.make("start"),
          threadId,
          messageId: MessageId.make("message:start"),
          text: prompt,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(ended);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          [before.runs.map((run) => run.status), before.subagents.map((task) => task.status)],
          [[parentLimited ? "failed" : "completed"], ["failed"]],
        );

        // The turn-end checkpoint, which lands long before a reset.
        yield* worker.drain();

        if (armingFails) yield* Deferred.await(armFailed);
        failing = false;
        // One sweep arms the resume and the next, after the reset, sends it.
        yield* sweep;
        yield* TestClock.adjust("61 seconds");
        yield* sweep;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 2, "nothing continued the thread after the reset");
        const resumed = yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.usageLimitContinuationOfRunId !== undefined &&
              event.payload.completedAt !== null,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        // The replay checks the prompt Claude gets, which names the subagent to resume.
        yield* worker.drain();
        yield* Fiber.join(resumed);
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(runs[1]?.status, "completed");
      }).pipe(Effect.provide(recovery));
    }),
);
