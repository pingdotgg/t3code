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
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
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

  it.effect(
    "routes a continuation wake to its owning provider thread instead of the active session",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const taskId = ScheduledTaskId.make("scheduled-task:fresh-loop");
        const updatedMainModel = { instanceId, model: "gpt-5.4-pro" };
        const freshModel = { instanceId, model: "gpt-5.4-mini" };

        const completeRun = (ordinal: number) =>
          Effect.gen(function* () {
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run = projection.runs.find((candidate) => candidate.ordinal === ordinal)!;
            const now = yield* DateTime.now;
            yield* sink.write({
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

        // Run 1 & 2: main conversation changes model from modelSelection -> updatedMainModel.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:main-1"),
          threadId,
          messageId: MessageId.make("message:main-1"),
          text: "main turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const mainRun1 = yield* completeRun(1);

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:main-2"),
          threadId,
          messageId: MessageId.make("message:main-2"),
          text: "main turn on newer model",
          attachments: [],
          modelSelection: updatedMainModel,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const mainRun2 = yield* completeRun(2);
        assert.equal(mainRun2.providerThreadId, mainRun1.providerThreadId);

        // Run 3: fresh-session scheduled run creates a separate provider thread with its own model,
        // so the narrowed dispatch projection retains runs 1 and 3 and omits run 2.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:fresh-3"),
          threadId,
          messageId: MessageId.make("message:fresh-3"),
          text: "scheduled check",
          attachments: [],
          freshContext: true,
          scheduledTaskId: taskId,
          modelSelection: freshModel,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        });
        const freshRun = yield* completeRun(3);
        assert.notEqual(freshRun.providerThreadId, mainRun1.providerThreadId);

        // Wake from main must still pick run 2's updatedMainModel, not run 1's older modelSelection.
        const mainWake = yield* awaitEvent(
          (event) => event.type === "run.created" && event.payload.ordinal === 4,
        );
        yield* requests.offer({
          threadId,
          providerThreadId: mainRun1.providerThreadId!,
          driver,
          detail: null,
        });
        yield* Fiber.join(mainWake);
        const mainWakeRun4 = yield* completeRun(4);
        assert.equal(mainWakeRun4.providerThreadId, mainRun1.providerThreadId);
        assert.deepEqual(mainWakeRun4.modelSelection, updatedMainModel);

        // Run 5: main conversation runs again, moving activeProviderThreadId away from freshRun.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:main-5"),
          threadId,
          messageId: MessageId.make("message:main-5"),
          text: "follow up on main",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const mainRun5 = yield* completeRun(5);
        assert.equal(mainRun5.providerThreadId, mainRun1.providerThreadId);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).thread.activeProviderThreadId,
          mainRun1.providerThreadId,
        );

        // Immediate dispatch: wake from the fresh scheduled session must route back to it, not main.
        const immediateWake = yield* awaitEvent(
          (event) => event.type === "run.created" && event.payload.ordinal === 6,
        );
        yield* requests.offer({
          threadId,
          providerThreadId: freshRun.providerThreadId!,
          driver,
          detail: null,
        });
        yield* Fiber.join(immediateWake);
        const wakeRun6 = yield* completeRun(6);
        assert.equal(wakeRun6.providerThreadId, freshRun.providerThreadId);
        assert.deepEqual(wakeRun6.modelSelection, freshModel);
        const afterWake6 = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(afterWake6.thread.modelSelection, modelSelection);
        assert.equal(
          afterWake6.messages.find((message) => message.runId === wakeRun6.id)
            ?.continuationProviderThreadId,
          freshRun.providerThreadId,
        );

        // Queued dispatch: while main is running (Run 7), a wake from freshRun queues and starts on freshRun.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:main-7"),
          threadId,
          messageId: MessageId.make("message:main-7"),
          text: "busy main turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedWake = yield* awaitEvent(
          (event) => event.type === "run.created" && event.payload.ordinal === 8,
        );
        yield* requests.offer({
          threadId,
          providerThreadId: freshRun.providerThreadId!,
          driver,
          detail: null,
        });
        yield* Fiber.join(queuedWake);
        const queuedProjection = yield* orchestrator.getThreadProjection(threadId);
        const wakeRun8Queued = queuedProjection.runs.find((run) => run.ordinal === 8)!;
        assert.equal(wakeRun8Queued.status, "queued");
        assert.equal(wakeRun8Queued.providerThreadId, freshRun.providerThreadId);

        const wakeRun8Started = yield* awaitEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === wakeRun8Queued.id &&
            event.payload.status === "starting",
        );
        yield* completeRun(7);
        yield* Fiber.join(wakeRun8Started);
        const afterWake8 = yield* orchestrator.getThreadProjection(threadId);
        const wakeRun8 = afterWake8.runs.find((run) => run.id === wakeRun8Queued.id)!;
        assert.equal(wakeRun8.providerThreadId, freshRun.providerThreadId);
        assert.deepEqual(wakeRun8.modelSelection, freshModel);
        assert.deepEqual(afterWake8.thread.modelSelection, modelSelection);
      }).pipe(Effect.provide(harnessLayer("continuation-target-provider-thread")), Effect.scoped),
  );

  it.effect(
    "drops a continuation wake whose provider thread predates /clear and releases its latch",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:before-clear"),
          threadId,
          messageId: MessageId.make("message:before-clear"),
          text: "before clear",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const oldRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:before-clear-complete"),
              type: "run.updated",
              threadId,
              runId: oldRun.id,
              occurredAt: now,
              payload: { ...oldRun, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });

        // User /clear raises the context boundary and retires oldRun's provider thread.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("dispatch:after-clear"),
          threadId,
          messageId: MessageId.make("message:after-clear"),
          text: "after clear",
          attachments: [],
          freshContext: true,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const newRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.ordinal === 2,
        )!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:after-clear-complete"),
              type: "run.updated",
              threadId,
              runId: newRun.id,
              occurredAt: now,
              payload: { ...newRun, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });

        // Mirror AcpAdapter's shared continuationPermit to ensure clearIfCurrent runs outside dispatchIfCurrent.
        const permit = yield* Semaphore.make(1);
        const cleared = yield* Deferred.make<void>();
        yield* requests.offer({
          threadId,
          providerThreadId: oldRun.providerThreadId!,
          driver,
          detail: null,
          dispatchIfCurrent: (effect) => permit.withPermit(Effect.asSome(effect)),
          clearIfCurrent: () =>
            permit.withPermit(Deferred.succeed(cleared, undefined).pipe(Effect.asVoid)),
        });
        yield* Deferred.await(cleared);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(projection.runs, 2);
      }).pipe(Effect.provide(harnessLayer("continuation-pre-clear-drop")), Effect.scoped),
  );

  it.effect(
    "drops immediate and queued continuation wakes from a replaced provider after a provider switch",
    () =>
      Effect.gen(function* () {
        const secondDriver = ProviderDriverKind.make("claudeAgent");
        const secondInstanceId = ProviderInstanceId.make("claudeAgent");
        const secondModel = { instanceId: secondInstanceId, model: "claude-haiku-4-5" };
        const secondAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId: secondInstanceId,
          driver: secondDriver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: () =>
            Effect.die("ProviderContinuationService tests do not run provider sessions."),
        };
        const twoProviderLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "continuation-provider-switch-drop" },
          ProviderAdapterRegistry.layerFromAdapters([idleAdapter, secondAdapter]),
          { runEffectWorker: false },
        );

        yield* Effect.gen(function* () {
          yield* createThread(threadId);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;

          const completeRun = (ordinal: number) =>
            Effect.gen(function* () {
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run = projection.runs.find((candidate) => candidate.ordinal === ordinal)!;
              const now = yield* DateTime.now;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`evt:switch-complete-${ordinal}`),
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

          // Run 1 starts on codex. While it is active, user queues a provider switch (Run 2),
          // and codex queues a continuation wake behind it (Run 3).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch:codex-1"),
            threadId,
            messageId: MessageId.make("message:codex-1"),
            text: "codex turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const codexRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("dispatch:claude-2"),
            threadId,
            messageId: MessageId.make("message:claude-2"),
            text: "switch to claude",
            attachments: [],
            modelSelection: secondModel,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* TestClock.adjust("1 second");

          const queuedWakeCreated = yield* awaitEvent(
            (event) => event.type === "run.created" && event.payload.ordinal === 3,
          );
          yield* requests.offer({
            threadId,
            providerThreadId: codexRun.providerThreadId!,
            driver,
            detail: null,
          });
          yield* Fiber.join(queuedWakeCreated);

          // Completing Run 1 starts Run 2 on claude; completing Run 2 must cancel Run 3 as stale.
          const claudeRunStarted = yield* awaitEvent(
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "starting",
          );
          yield* completeRun(1);
          yield* Fiber.join(claudeRunStarted);

          const staleWakeCancelled = yield* awaitEvent(
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 3 &&
              event.payload.status === "cancelled",
          );
          yield* completeRun(2);
          yield* Fiber.join(staleWakeCancelled);

          // A subsequent immediate wake from the replaced codex session is dropped and releases its latch.
          const permit = yield* Semaphore.make(1);
          const cleared = yield* Deferred.make<void>();
          yield* requests.offer({
            threadId,
            providerThreadId: codexRun.providerThreadId!,
            driver,
            detail: null,
            dispatchIfCurrent: (effect) => permit.withPermit(Effect.asSome(effect)),
            clearIfCurrent: () =>
              permit.withPermit(Deferred.succeed(cleared, undefined).pipe(Effect.asVoid)),
          });
          yield* Deferred.await(cleared);

          const afterWake = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(afterWake.runs, 3);
          assert.equal(afterWake.runs.find((run) => run.ordinal === 3)?.status, "cancelled");
          assert.equal(afterWake.thread.providerInstanceId, secondInstanceId);
          assert.deepEqual(afterWake.thread.modelSelection, secondModel);
        }).pipe(Effect.provide(twoProviderLayer), Effect.scoped);
      }),
  );
});
