import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:provider-continuation");
const threadId = ThreadId.make("thread:provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread:continuation");

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ProviderContinuationService tests do not run provider sessions."),
};

const harnessLayer = (
  name: string,
  options: ProviderReplayHarness.ProviderReplayLayerOptions = {},
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(idleAdapter),
    {
      runEffectWorker: false,
      ...options,
    },
  );

const createThread = (tid: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${tid}`),
      threadId: tid,
      projectId,
      title: tid,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

const makeGuard = Effect.fnUntraced(function* () {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.get(generation)) !== captured) return Option.none();
          return Option.some(yield* effect);
        }),
      );
  });
  return { capture };
});

describe("ProviderContinuationService", () => {
  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const notification: OrchestrationV2Notification = {
        source: { kind: "monitor" },
        outcome: "updated",
        summary: "Monitor updated",
      };
      const messageCommitted = yield* awaitEvent(
        (event) => event.type === "message.updated" && event.threadId === threadId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: "Delegated task completed.",
        notification,
        delivery: "message_text",
      });
      yield* Fiber.join(messageCommitted);

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      const message = projection.messages[0];
      assert.isDefined(message);
      assert.equal(message.creationSource, "server");
      assert.equal(message.text, "Delegated task completed.");
      assert.deepEqual(message.notification, notification);
    }).pipe(Effect.provide(harnessLayer("continuation-message-text")), Effect.scoped),
  );

  it.effect("shortens an over-limit buffered wake and still refuses an over-limit prompt", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const detail = "report ".repeat(20_000);
      const promptRefused = yield* Deferred.make<void>();
      const wakeRefused = yield* Deferred.make<void>();
      const runCreated = yield* awaitEvent(
        (event) => event.type === "run.created" && event.threadId === threadId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail,
        delivery: "message_text",
        clearIfCurrent: () => Deferred.succeed(promptRefused, undefined),
      });
      yield* Deferred.await(promptRefused);
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail,
        clearIfCurrent: () => Deferred.succeed(wakeRefused, undefined),
      });
      yield* Effect.raceFirst(Fiber.join(runCreated), Deferred.await(wakeRefused));

      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      assert.lengthOf(projection.messages, 1);
      const message = projection.messages[0]!;
      assert.equal(message.creationSource, "provider");
      assert.equal(projection.runs[0]?.userMessageId, message.id);
      assert.isAtMost(message.text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
      assert.isTrue(message.text.startsWith("report report "));
      assert.include(message.text, "Shortened from 140,000 characters");
    }).pipe(Effect.provide(harnessLayer("continuation-over-limit")), Effect.scoped),
  );

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentRunId = RunId.make("run:disabled-parent");
        const rootNodeId = NodeId.make("node:disabled-root");
        const firstTaskId = NodeId.make("node:disabled-child-1");
        const secondTaskId = NodeId.make("node:disabled-child-2");
        const delegatedMessageId = MessageId.make("message:disabled-delegated");
        const userMessageId = MessageId.make("message:disabled-user");

        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:disabled-run"),
              type: "run.created",
              threadId,
              runId: parentRunId,
              occurredAt: now,
              payload: {
                id: parentRunId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId,
                rootNodeId,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: delegatedMessageId,
                    taskIds: [firstTaskId, secondTaskId],
                  },
                },
              },
            },
            ...[firstTaskId, secondTaskId].map((taskId, index) => ({
              id: EventId.make(`evt:disabled-task-${index}`),
              type: "subagent.updated" as const,
              threadId,
              runId: parentRunId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parentRunId,
                parentNodeId: rootNodeId,
                origin: "app_owned" as const,
                createdBy: "agent" as const,
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: `Task ${index}`,
                title: `Task ${index}`,
                model: null,
                completionWake: "always" as const,
                completionDelivery: { state: "claimed" as const, observedByRunId: null },
                status: "completed" as const,
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            })),
          ],
        });

        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Deferred.await(cleared);

        // Adjusting time must never retry the disposed delegated completion.
        yield* TestClock.adjust("1 hour");
        yield* Effect.yieldNow;

        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 1);
        assert.deepEqual(
          after.subagents.map((task) => task.completionDelivery?.state),
          ["disposed", "disposed"],
        );
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-project-disabled", {
            settings: {
              projectSettingsOverrides: {
                [projectId]: {
                  providerInstances: {
                    [instanceId]: { enabled: false },
                  },
                },
              },
            },
          }),
        ),
        Effect.scoped,
      ),
  );

  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentRunId = RunId.make("run:steer-recovery-parent");
      const interruptedRunId = RunId.make("run:steer-recovery-interrupted");
      const delegatedMessageId = MessageId.make("message:steer-recovery-delegated");

      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:steer-parent-run"),
            type: "run.created",
            threadId,
            runId: parentRunId,
            occurredAt: now,
            payload: {
              id: parentRunId,
              threadId,
              ordinal: 2,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:steer-parent-user"),
              rootNodeId: NodeId.make("node:steer-parent-root"),
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId: delegatedMessageId,
                  taskIds: [
                    NodeId.make("node:steer-recovery-first"),
                    NodeId.make("node:steer-recovery-second"),
                  ],
                },
              },
            },
          },
          {
            id: EventId.make("evt:steer-interrupted-run"),
            type: "run.created",
            threadId,
            runId: interruptedRunId,
            occurredAt: now,
            payload: {
              id: interruptedRunId,
              threadId,
              ordinal: 3,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:steer-original-user"),
              rootNodeId: NodeId.make("node:steer-interrupted-root"),
              activeAttemptId: null,
              status: "interrupted",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("evt:steer-persisted-msg"),
            type: "message.updated",
            threadId,
            runId: interruptedRunId,
            occurredAt: now,
            payload: {
              id: delegatedMessageId,
              threadId,
              runId: interruptedRunId,
              nodeId: null,
              role: "user",
              text: "old steer",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const { delegatedCompletion: _delivery, ...parent } =
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const laterId = RunId.make("run:steer-recovery-newer");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:steer-later-run"),
            type: "run.created",
            threadId,
            runId: laterId,
            occurredAt: now,
            payload: {
              ...parent,
              id: laterId,
              ordinal: 4,
              userMessageId: MessageId.make("message:newer"),
              workStartedAt: DateTime.subtract(now, { minutes: 5 }),
            },
          },
        ],
      });
      const redelivered = yield* awaitEvent(
        (event) =>
          event.type === "run.created" &&
          event.threadId === threadId &&
          event.payload.userMessageId === delegatedMessageId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
      });
      yield* Fiber.join(redelivered);

      const after = yield* orchestrator.getThreadProjection(threadId);
      const message = after.messages.find((candidate) => candidate.id === delegatedMessageId);
      assert.equal(message?.delegatedCompletion?.generation, 1);
      assert.lengthOf(message?.delegatedCompletion?.taskIds ?? [], 2);
      assert.deepEqual(after.runs.at(-1)?.workStartedAt, DateTime.subtract(now, { minutes: 5 }));
    }).pipe(Effect.provide(harnessLayer("continuation-unaccepted-steer")), Effect.scoped),
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () =>
      Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: ThreadId.make("thread:missing-for-continuation"),
          providerThreadId,
          driver,
          detail: null,
          clearIfCurrent: () => Deferred.succeed(cleared, undefined),
        });
        yield* Deferred.await(cleared);
      }).pipe(Effect.provide(harnessLayer("continuation-generic-failure")), Effect.scoped),
  );

  it.effect("does not revive an old request when a later generation is current", () =>
    Effect.gen(function* () {
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let reads = 0;

      yield* Effect.gen(function* () {
        yield* createThread(threadId);
        const committedB = yield* awaitEvent(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === threadId &&
            event.payload.text === "B",
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "A",
          delivery: "message_text",
          dispatchIfCurrent: first,
        });
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "B",
          delivery: "message_text",
          dispatchIfCurrent: second,
        });
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        yield* Fiber.join(committedB);
        yield* Effect.yieldNow;

        const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
          threadId,
        );
        assert.deepEqual(
          projection.messages.map((message) => message.text),
          ["B"],
        );
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-generation-guard", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === threadId &&
                sections.some((section) => section === "messages") &&
                ++reads === 1
                  ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirstProjection)),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("a wake held by another thread's lock does not delay other threads' wakes", () =>
    Effect.gen(function* () {
      const blockedThreadId = ThreadId.make("thread:continuation-blocked");
      const blockedEntered = yield* Deferred.make<void>();
      const dispatchedAt = new Map<ThreadId, number>();
      let blockedOnce = false;

      yield* Effect.gen(function* () {
        yield* createThread(blockedThreadId);
        yield* createThread(threadId);

        const fastCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === threadId,
        );
        const blockedCommitted = yield* awaitEvent(
          (event) => event.type === "message.updated" && event.threadId === blockedThreadId,
        );
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId: blockedThreadId,
          providerThreadId,
          driver,
          detail: "blocked",
          delivery: "message_text",
        });
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "fast",
          delivery: "message_text",
        });
        yield* Deferred.await(blockedEntered);
        yield* Fiber.join(fastCommitted);
        dispatchedAt.set(threadId, yield* Clock.currentTimeMillis);
        // A tool that waits for this wake's run must not be let go before the run is stored.
        assert.isDefined(requests.settled!(blockedThreadId));

        yield* TestClock.adjust("10 minutes");
        yield* Fiber.join(blockedCommitted);
        dispatchedAt.set(blockedThreadId, yield* Clock.currentTimeMillis);

        assert.equal(dispatchedAt.get(threadId), 0);
        assert.equal(dispatchedAt.get(blockedThreadId), 10 * 60 * 1000);
      }).pipe(
        Effect.provide(
          harnessLayer("continuation-per-thread-isolation", {
            wrapProjectionStore: (store) => ({
              ...store,
              getThreadRecords: (tid, sections, filter) =>
                tid === blockedThreadId &&
                sections.some((section) => section === "messages") &&
                !blockedOnce
                  ? Effect.sync(() => {
                      blockedOnce = true;
                    }).pipe(
                      Effect.andThen(Deferred.succeed(blockedEntered, undefined)),
                      Effect.andThen(Effect.sleep("10 minutes")),
                      Effect.andThen(store.getThreadRecords(tid, sections, filter)),
                    )
                  : store.getThreadRecords(tid, sections, filter),
            }),
          }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "holds a waking agent's tools until a run starts, also one queued before its wake",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const send = (name: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`dispatch:${name}`),
            threadId,
            messageId: MessageId.make(`message:${name}`),
            text: name,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* send("closing", "start_immediately");
        yield* send("queued", "queue_after_active");
        yield* TestClock.adjust("1 second");
        const closing = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const wakeQueued = yield* awaitEvent(
          (event) => event.type === "run.created" && event.payload.ordinal === 3,
        );
        yield* requests.offer({ threadId, providerThreadId, driver, detail: null });
        yield* Fiber.join(wakeQueued);

        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:closing-run"),
              type: "run.updated",
              threadId,
              runId: closing.id,
              occurredAt: now,
              payload: { ...closing, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        const statuses = orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));
        while (true) {
          const nextRun = requests.settled!(threadId)!;
          if ((yield* statuses)[1] !== "queued") break;
          yield* nextRun;
        }
        assert.deepEqual(yield* statuses, ["completed", "starting", "queued"]);
      }).pipe(Effect.provide(harnessLayer("continuation-queued-wake")), Effect.scoped),
  );

  const send = Effect.fnUntraced(function* (
    name: string,
    options: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = {},
  ) {
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`dispatch:${name}`),
      threadId,
      messageId: MessageId.make(`message:${name}`),
      text: name,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...options,
    });
  });
  const readRun = Effect.fnUntraced(function* (ordinal: number) {
    const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    return runs.find((run) => run.ordinal === ordinal)!;
  });
  const completeRun = Effect.fnUntraced(function* (ordinal: number) {
    const run = yield* readRun(ordinal);
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`evt:complete-run-${ordinal}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    return run;
  });
  const awaitRunStatus = (ordinal: number, status: OrchestrationV2Run["status"]) =>
    awaitEvent(
      (event) =>
        (event.type === "run.created" || event.type === "run.updated") &&
        event.payload.ordinal === ordinal &&
        event.payload.status === status,
    );
  /** The latch shares one permit with the dispatch, as in the ACP adapter. */
  const offerWake = Effect.fnUntraced(function* (
    providerThreadId: ProviderThreadId,
    delivery: ProviderContinuationRequests.ProviderContinuationRequest["delivery"] = "adapter_buffered",
  ) {
    const permit = yield* Semaphore.make(1);
    const cleared = yield* Deferred.make<void>();
    yield* (yield* ProviderContinuationRequests.ProviderContinuationRequests).offer({
      threadId,
      providerThreadId,
      driver,
      detail: null,
      delivery,
      dispatchIfCurrent: (effect) => permit.withPermit(Effect.asSome(effect)),
      clearIfCurrent: () =>
        permit.withPermit(Deferred.succeed(cleared, undefined).pipe(Effect.asVoid)),
    });
    return { cleared: Deferred.await(cleared) };
  });

  const wakeAndRead = Effect.fnUntraced(function* (
    providerThreadId: ProviderThreadId,
    ordinal: number,
  ) {
    const started = yield* awaitRunStatus(ordinal, "starting");
    yield* offerWake(providerThreadId, "message_text");
    yield* Fiber.join(started);
    return yield* completeRun(ordinal);
  });
  const threadModel = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection;
  });

  it.effect("[#63693] a wake runs on the session that owns it", () =>
    Effect.gen(function* () {
      const newerModel = { instanceId, model: "gpt-5.4-pro" };
      yield* createThread(threadId);
      yield* send("main-1");
      const main = (yield* completeRun(1)).providerThreadId!;
      yield* send("schedule-2", {
        freshContext: true,
        scheduledTaskId: ScheduledTaskId.make("scheduled-task:fresh-loop"),
        creationSource: "server",
      });
      const schedule = (yield* completeRun(2)).providerThreadId!;
      assert.notEqual(schedule, main);
      assert.equal((yield* wakeAndRead(main, 3)).providerThreadId, main);

      // Queued behind a turn on another session, whose newer model is not the schedule's.
      yield* send("main-4", { modelSelection: newerModel });
      const queued = yield* awaitRunStatus(5, "queued");
      yield* offerWake(schedule);
      yield* Fiber.join(queued);
      const started = yield* awaitRunStatus(5, "starting");
      yield* completeRun(4);
      yield* Fiber.join(started);
      const queuedWake = yield* completeRun(5);
      assert.equal(queuedWake.providerThreadId, schedule);
      assert.deepEqual(queuedWake.modelSelection, modelSelection);

      // The dispatch projection omits run 5 here, the schedule's last.
      yield* send("main-6");
      assert.equal((yield* completeRun(6)).providerThreadId, main);
      const immediateWake = yield* wakeAndRead(schedule, 7);
      assert.equal(immediateWake.providerThreadId, schedule);
      assert.deepEqual(immediateWake.modelSelection, modelSelection);
      assert.deepEqual(yield* threadModel, newerModel);
    }).pipe(Effect.provide(harnessLayer("continuation-owning-session")), Effect.scoped),
  );

  it.effect("a wake in the thread's conversation runs on the model picked when it starts", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const pick = (model: string) =>
        orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`pick:${model}`),
          threadId,
          modelSelection: { instanceId, model },
        });
      yield* createThread(threadId);
      yield* send("main-1");
      const queued = yield* awaitRunStatus(2, "queued");
      yield* offerWake((yield* readRun(1)).providerThreadId!, "message_text");
      yield* Fiber.join(queued);
      yield* pick("gpt-5.4-pro");
      const started = yield* awaitRunStatus(2, "starting");
      const main = (yield* completeRun(1)).providerThreadId!;
      yield* Fiber.join(started);
      assert.equal((yield* completeRun(2)).modelSelection.model, "gpt-5.4-pro");

      yield* pick("gpt-5.4-mini");
      assert.equal((yield* wakeAndRead(main, 3)).modelSelection.model, "gpt-5.4-mini");

      // A message queued ahead of the wake brings its own pick.
      yield* send("main-4");
      yield* send("main-5", {
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });
      yield* TestClock.adjust("1 second");
      const wakeQueued = yield* awaitRunStatus(6, "queued");
      yield* offerWake(main, "message_text");
      yield* Fiber.join(wakeQueued);
      const messageStarted = yield* awaitRunStatus(5, "starting");
      yield* completeRun(4);
      yield* Fiber.join(messageStarted);
      const wakeStarted = yield* awaitRunStatus(6, "starting");
      yield* completeRun(5);
      yield* Fiber.join(wakeStarted);
      assert.deepEqual((yield* readRun(6)).modelSelection, modelSelection);
      assert.deepEqual(yield* threadModel, modelSelection);
    }).pipe(Effect.provide(harnessLayer("continuation-thread-pick")), Effect.scoped),
  );

  it.effect("discards a wake from before /clear and releases its latch", () =>
    Effect.gen(function* () {
      yield* createThread(threadId);
      yield* send("before-clear");
      const old = yield* completeRun(1);
      yield* send("after-clear", { freshContext: true });
      yield* completeRun(2);

      yield* (yield* offerWake(old.providerThreadId!)).cleared;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    }).pipe(Effect.provide(harnessLayer("continuation-before-clear")), Effect.scoped),
  );

  it.effect("discards queued and new wakes from a provider the thread switched away from", () => {
    const secondInstanceId = ProviderInstanceId.make("claudeAgent");
    const secondModel = { instanceId: secondInstanceId, model: "claude-haiku-4-5" };
    return Effect.gen(function* () {
      yield* createThread(threadId);
      yield* send("codex-1");
      const codex = yield* readRun(1);
      yield* send("claude-2", {
        modelSelection: secondModel,
        dispatchMode: { type: "queue_after_active" },
      });
      yield* TestClock.adjust("1 second");
      const queued = yield* awaitRunStatus(3, "queued");
      const queuedWake = yield* offerWake(codex.providerThreadId!);
      yield* Fiber.join(queued);

      const switched = yield* awaitRunStatus(2, "starting");
      yield* completeRun(1);
      yield* Fiber.join(switched);
      const cancelled = yield* awaitRunStatus(3, "cancelled");
      yield* completeRun(2);
      yield* Fiber.join(cancelled);
      yield* queuedWake.cleared;

      yield* (yield* offerWake(codex.providerThreadId!)).cleared;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(projection.runs, 3);
      assert.deepEqual(projection.thread.modelSelection, secondModel);

      // Claude compacts, so switching back opens a new codex session and the old one stays retired.
      const claude = yield* readRun(2);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("evt:claude-compaction"),
            type: "turn-item.updated",
            threadId,
            runId: claude.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:claude-compaction"),
              type: "compaction",
              driver: ProviderDriverKind.make("claudeAgent"),
              threadId,
              runId: claude.id,
              nodeId: claude.rootNodeId,
              providerThreadId: claude.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1_000,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* send("codex-4", { modelSelection });
      const codexAgain = yield* completeRun(4);
      assert.notEqual(codexAgain.providerThreadId, codex.providerThreadId);
      yield* (yield* offerWake(codex.providerThreadId!)).cleared;
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 4);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "continuation-provider-switch" },
          ProviderAdapterRegistry.layerFromAdapters([
            idleAdapter,
            {
              ...idleAdapter,
              instanceId: secondInstanceId,
              driver: ProviderDriverKind.make("claudeAgent"),
            },
          ]),
          { runEffectWorker: false },
        ),
      ),
      Effect.scoped,
    );
  });
});
