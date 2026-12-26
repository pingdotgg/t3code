import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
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
});

// The provider reports a reset 13 minutes after the first failure. A background wake then starts a
// second turn, which hits the same limit, and a message is queued behind that turn.
describe("a message queued behind a turn that ends on a usage limit", () => {
  const RESET_MINUTES = 13;
  it.effect.each([
    {
      name: "starts at once when the reset passed during the turn",
      autoResume: false,
      createdBy: "agent",
      endsAt: 14,
      resetAt: RESET_MINUTES,
      starts: [["Follow-up"], ["Follow-up"]],
    },
    {
      name: "starts at the reset when a person sent it and nothing resumes the thread",
      autoResume: false,
      createdBy: "user",
      endsAt: 5,
      resetAt: RESET_MINUTES,
      starts: [[], ["Follow-up"]],
    },
    {
      name: "starts after the limited turn continues when the thread resumes by itself",
      autoResume: true,
      createdBy: "user",
      endsAt: 5,
      resetAt: RESET_MINUTES,
      starts: [[], ["Continue where you left off.", "Follow-up"]],
    },
    ...(["before", "after"] as const).map((stop) => ({
      name: `honors Stop ${stop} the reset start commits`,
      autoResume: false,
      createdBy: "user" as const,
      endsAt: 5,
      resetAt: RESET_MINUTES,
      stop,
      starts: [[], []] as const,
    })),
    {
      name: "keeps waiting when the provider gives no reset",
      autoResume: false,
      createdBy: "user",
      endsAt: 5,
      resetAt: null,
      starts: [[], []],
    },
    {
      name: "keeps waiting when the turn started after the reset it reports",
      autoResume: false,
      createdBy: "user",
      endsAt: 5,
      resetAt: -1,
      starts: [[], []],
    },
    {
      name: "keeps the next message waiting when the provider refuses the released one",
      autoResume: false,
      createdBy: "user",
      endsAt: 5,
      resetAt: RESET_MINUTES,
      starts: [[], []],
      refused: true,
    },
  ] as const)("$name", ({ autoResume, createdBy, endsAt, resetAt, starts, ...rest }) =>
    Effect.gen(function* () {
      const refused = "refused" in rest;
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const modelSelection = { instanceId, model: "claude-test" };
      const cwd = yield* checkpointWorkspace("limited-queue");
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const sweeps = new Map<string, Effect.Effect<void>>();
      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-limited-queue-",
        name: "limited-queue",
        adapterRegistry: ProviderAdapterRegistry.layerSingle(
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model: modelSelection.model,
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          }),
        ),
        settings: {
          autoResumeLimitedThreads: autoResume,
        },
        environmentDescriptor: descriptorOf(
          EnvironmentId.make("environment:limited-queue"),
          "Limited Queue",
        ),
      });
      const layerTest = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const context = yield* Effect.context<R>();
                sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
              }),
          }),
        ),
        Layer.provideMerge(base),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:limited-queue");
        const startMs = DateTime.toEpochMillis(yield* DateTime.now);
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
        const send = Effect.fnUntraced(function* (
          text: string,
          sender: {
            readonly createdBy: "user" | "agent";
            readonly creationSource: "web" | "mcp" | "provider";
          },
          mode: "start_immediately" | "queue_after_active",
        ) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${text}`),
            threadId,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: mode },
            ...sender,
          });
          yield* worker.drain();
        });
        const runningTurn = watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        const endTurn = Effect.fnUntraced(function* (
          { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
          outcome:
            | { readonly status: "completed"; readonly failure: null }
            | {
                readonly status: "failed";
                readonly failure: OrchestrationV2ProviderFailure;
                readonly failureItemOrdinal: number;
              },
        ) {
          const completedAt = yield* DateTime.now;
          const { providerTurns } = yield* orchestrator.getThreadProjection(threadId);
          const providerTurn = providerTurns.find((item) => item.runAttemptId === turn.attemptId)!;
          const ended = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turn.runId &&
              event.payload.status === outcome.status,
          );
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...providerTurn, status: outcome.status, completedAt },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                threadDisposition: "reusable",
                ...outcome,
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(events, event),
            { discard: true },
          );
          yield* Fiber.join(ended);
          yield* worker.drain();
        });
        const hitLimit = (index: number) =>
          endTurn(turns[index]!, {
            status: "failed",
            failureItemOrdinal: 1,
            failure: {
              class: "usage_limit",
              message: "Claude API rate limit reached. Try again later.",
              code: null,
              retryable: true,
              resetAt:
                resetAt === null
                  ? null
                  : DateTime.formatIso(DateTime.makeUnsafe(startMs + resetAt * 60_000)),
            },
          });
        const sweep = Effect.suspend(() => sweeps.get("usage-limit-recovery")!).pipe(
          Effect.andThen(worker.drain()),
        );
        // The messages whose runs started after the background wake.
        const texts = Effect.map(orchestrator.getThreadProjection(threadId), ({ messages, runs }) =>
          runs
            .filter((run) => run.status !== "queued")
            .slice(2)
            .map((run) => messages.find((message) => message.id === run.userMessageId)!.text),
        );
        let completed = 2;
        const completeNext = Effect.gen(function* () {
          const next = turns[completed];
          if (next === undefined) return;
          completed++;
          yield* orchestrator.getThreadProjection(threadId).pipe(
            Effect.repeat({
              until: ({ providerTurns }) =>
                providerTurns.some(
                  (item) => item.runAttemptId === next.turn.attemptId && item.status === "running",
                ),
              times: 200,
            }),
          );
          yield* endTurn(next, { status: "completed", failure: null });
        });
        // Run-end reactions start the queue on their own fiber.
        const settledTexts = (expected: ReadonlyArray<string>) =>
          texts.pipe(
            Effect.repeat({ until: (sent) => sent.length >= expected.length, times: 200 }),
            Effect.tap(() => worker.drain()),
            Effect.andThen(texts),
          );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:limited-queue"),
          title: "Limited",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* runningTurn;
        yield* send("Work", { createdBy: "user", creationSource: "web" }, "start_immediately");
        yield* Fiber.join(first);
        yield* hitLimit(0);
        const second = yield* runningTurn;
        yield* send(
          "Background task completed.",
          { createdBy: "agent", creationSource: "provider" },
          "queue_after_active",
        );
        yield* Fiber.join(second);
        assert.lengthOf(turns, 2);

        yield* TestClock.setTime(startMs + endsAt * 60_000 - 1000);
        yield* send(
          "Follow-up",
          { createdBy, creationSource: createdBy === "user" ? "web" : "mcp" },
          "queue_after_active",
        );
        yield* TestClock.setTime(startMs + endsAt * 60_000);
        yield* hitLimit(1);
        yield* sweep;
        assert.deepEqual(yield* settledTexts(starts[0]), [...starts[0]]);

        // The sweeps before the reset record when to look again; nothing else wakes the worker.
        yield* sweep;
        yield* TestClock.setTime(startMs + (RESET_MINUTES + 2) * 60_000);

        if ("stop" in rest) {
          if (rest.stop === "after") {
            yield* sweeps.get("usage-limit-recovery")!;
            assert.deepEqual(yield* texts, ["Follow-up"]);
          }
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop"),
            threadId,
          });
          yield* sweep;
          yield* sweep;
          assert.lengthOf(turns, 2);
          return;
        }
        if (refused) {
          yield* send("Later", { createdBy, creationSource: "web" }, "queue_after_active");
          const { runs, messages, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const released = runs.find(
            (run) =>
              messages.find((message) => message.id === run.userMessageId)?.text === "Follow-up",
          )!;
          const occurredAt = yield* DateTime.now;
          const error = turnItems.findLast((item) => item.type === "error")!;
          yield* eventSink.write({
            events: [
              turnItemUpdatedEvent(
                "event:limited-queue:refused-item",
                {
                  ...error,
                  id: TurnItemId.make("item:limited-queue:refused"),
                  runId: released.id,
                  nodeId: released.rootNodeId,
                  updatedAt: occurredAt,
                },
                occurredAt,
              ),
              runEvent(
                "event:limited-queue:refused-run",
                "run.updated",
                { ...released, status: "failed", startedAt: null, completedAt: occurredAt },
                occurredAt,
              ),
            ],
          });
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.deepEqual(yield* texts, ["Follow-up"]);
          return;
        }
        for (let round = 0; round < 3; round++) {
          yield* sweep;
          yield* completeNext;
          yield* settledTexts(starts[1]);
        }
        assert.deepEqual(yield* texts, [...starts[1]]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
