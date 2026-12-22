import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ManagedWorktreeError,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:provider-continuation");
const threadId = ThreadId.make("thread:provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread:continuation");
const parentRunId = RunId.make("run-provider-continuation-parent");
const delegatedMessageId = MessageId.make("message-provider-continuation-delegated");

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

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    thread: { archivedAt: null, deletedAt: null },
    messages: [],
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: delegatedMessageId,
            taskIds: [
              NodeId.make("node-provider-continuation-first"),
              NodeId.make("node-provider-continuation-second"),
            ],
          },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const delegatedRetryLayer = (
  threads: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "getThreadRecords" | "dispatch"
  >,
) => {
  const layerThreads = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    threads as unknown as ThreadManagementService.ThreadManagementServiceShape,
  );
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
        ProviderContinuationRequests.layer,
        layerThreads,
      ),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
};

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

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () =>
      Effect.gen(function* () {
        yield* createThread(threadId);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const disabledParentRunId = RunId.make("run:disabled-parent");
        const rootNodeId = NodeId.make("node:disabled-root");
        const firstTaskId = NodeId.make("node:disabled-child-1");
        const secondTaskId = NodeId.make("node:disabled-child-2");
        const disabledMessageId = MessageId.make("message:disabled-delegated");
        const userMessageId = MessageId.make("message:disabled-user");

        yield* sink.write({
          events: [
            {
              id: EventId.make("evt:disabled-run"),
              type: "run.created",
              threadId,
              runId: disabledParentRunId,
              occurredAt: now,
              payload: {
                id: disabledParentRunId,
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
                    messageId: disabledMessageId,
                    taskIds: [firstTaskId, secondTaskId],
                  },
                },
              },
            },
            ...[firstTaskId, secondTaskId].map((taskId, index) => ({
              id: EventId.make(`evt:disabled-task-${index}`),
              type: "subagent.updated" as const,
              threadId,
              runId: disabledParentRunId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: disabledParentRunId,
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
            parentRunId: disabledParentRunId,
            generation: 1,
            messageId: disabledMessageId,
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
      const steerParentRunId = RunId.make("run:steer-recovery-parent");
      const interruptedRunId = RunId.make("run:steer-recovery-interrupted");
      const steerDelegatedMessageId = MessageId.make("message:steer-recovery-delegated");

      yield* sink.write({
        events: [
          {
            id: EventId.make("evt:steer-parent-run"),
            type: "run.created",
            threadId,
            runId: steerParentRunId,
            occurredAt: now,
            payload: {
              id: steerParentRunId,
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
                  messageId: steerDelegatedMessageId,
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
              id: steerDelegatedMessageId,
              threadId,
              runId: interruptedRunId,
              nodeId: null,
              role: "user",
              text: "old steer",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: { parentRunId: steerParentRunId, generation: 1, taskIds: [] },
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
          event.payload.userMessageId === steerDelegatedMessageId,
      );
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      yield* requests.offer({
        threadId,
        providerThreadId,
        driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId: steerParentRunId,
          generation: 1,
          messageId: steerDelegatedMessageId,
        },
      });
      yield* Fiber.join(redelivered);

      const after = yield* orchestrator.getThreadProjection(threadId);
      const message = after.messages.find((candidate) => candidate.id === steerDelegatedMessageId);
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
    "stops retrying delegated completions after bounded ManagedWorktreeError failures and disposes the delivery",
    () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const layer = delegatedRetryLayer({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if (command.type === "delegated_task.completion-delivery.dispose") {
              return Ref.updateAndGet(disposedTasks, (tasks) => [...tasks, command.taskId]).pipe(
                Effect.tap((tasks) =>
                  tasks.length === 2 ? Deferred.succeed(disposed, undefined) : Effect.void,
                ),
                Effect.as({ sequence: 2, storedEvents: [] }),
              );
            }
            return Ref.update(attempts, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: CommandId.make(String(command.commandId)),
                    commandType: command.type,
                    cause: new ManagedWorktreeError({
                      detail: "background tasks are still running.",
                    }),
                  }),
                ),
              ),
            );
          },
        });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* TestClock.adjust("1 minute");
          yield* Deferred.await(disposed);
          assert.equal(yield* Ref.get(attempts), 4);
          assert.deepEqual(yield* Ref.get(disposedTasks), [
            "node-provider-continuation-first",
            "node-provider-continuation-second",
          ]);
          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 4);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect(
    "bounds retries for persistent generic delegated completion failures and disposes the delivery",
    () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const layer = delegatedRetryLayer({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if (command.type === "delegated_task.completion-delivery.dispose") {
              return Ref.updateAndGet(disposedTasks, (tasks) => [...tasks, command.taskId]).pipe(
                Effect.tap((tasks) =>
                  tasks.length === 2 ? Deferred.succeed(disposed, undefined) : Effect.void,
                ),
                Effect.as({ sequence: 2, storedEvents: [] }),
              );
            }
            return Ref.update(attempts, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: CommandId.make(String(command.commandId)),
                    commandType: command.type,
                    cause: new Error("temporary failure"),
                  }),
                ),
              ),
            );
          },
        });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* TestClock.adjust("10 minutes");
          yield* Deferred.await(disposed);
          assert.equal(yield* Ref.get(attempts), 11);
          assert.deepEqual(yield* Ref.get(disposedTasks), [
            "node-provider-continuation-first",
            "node-provider-continuation-second",
          ]);
          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 11);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect("interrupts sleeping delegated completion retry fibers cleanly on scope teardown", () =>
    Effect.gen(function* () {
      const firstFailed = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      const layer = delegatedRetryLayer({
        getThreadRecords: () => Effect.succeed(delegatedProjection()),
        dispatch: (command) =>
          Ref.update(attempts, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(firstFailed, undefined)),
            Effect.andThen(
              Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: CommandId.make(String(command.commandId)),
                  commandType: command.type,
                  cause: new ManagedWorktreeError({ detail: "busy" }),
                }),
              ),
            ),
          ),
      });

      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: {
            parentRunId,
            generation: 1,
            messageId: delegatedMessageId,
          },
        });
        yield* Deferred.await(firstFailed);
        yield* Effect.yieldNow;
      }).pipe(Effect.provide(layer), Effect.scoped);
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(attempts), 1);
    }),
  );

  it.effect(
    "does not let transient retry-check read failures double-consume the dispatch retry budget",
    () =>
      Effect.gen(function* () {
        const dispatchAttempts = yield* Ref.make(0);
        const readAttempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const layer = delegatedRetryLayer({
          getThreadRecords: () =>
            Ref.updateAndGet(readAttempts, (count) => count + 1).pipe(
              Effect.flatMap((readCount) =>
                // Fail verification read after the 1st and 2nd dispatch failures; succeed thereafter.
                readCount === 2 || readCount === 4
                  ? Effect.fail(new Error("transient read failure") as never)
                  : Effect.succeed(delegatedProjection()),
              ),
            ),
          dispatch: (command) => {
            if (command.type === "delegated_task.completion-delivery.dispose") {
              return Ref.updateAndGet(disposedTasks, (tasks) => [...tasks, command.taskId]).pipe(
                Effect.tap((tasks) =>
                  tasks.length === 2 ? Deferred.succeed(disposed, undefined) : Effect.void,
                ),
                Effect.as({ sequence: 2, storedEvents: [] }),
              );
            }
            return Ref.update(dispatchAttempts, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: CommandId.make(String(command.commandId)),
                    commandType: command.type,
                    cause: new ManagedWorktreeError({
                      detail: "background tasks are still running.",
                    }),
                  }),
                ),
              ),
            );
          },
        });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* TestClock.adjust("1 minute");
          yield* Deferred.await(disposed);
          // Full 4 dispatches (1 initial + 3 retries) occur despite 2 transient retry-check failures.
          assert.equal(yield* Ref.get(dispatchAttempts), 4);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect(
    "stops retrying and disposes delegated completion after 3 consecutive retry-check failures",
    () =>
      Effect.gen(function* () {
        const dispatchAttempts = yield* Ref.make(0);
        const readAttempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const cleared = yield* Ref.make(false);
        const layer = delegatedRetryLayer({
          getThreadRecords: () =>
            Ref.updateAndGet(readAttempts, (count) => count + 1).pipe(
              Effect.flatMap((readCount) =>
                // Dispatch checks (1, 3, 5, 7) and final dispose read succeed;
                // retry verification checks (2, 4, 6, 8) all fail consecutively.
                readCount % 2 === 0 && readCount <= 8
                  ? Effect.fail(new Error("persistent verification read failure") as never)
                  : Effect.succeed(delegatedProjection()),
              ),
            ),
          dispatch: (command) => {
            if (command.type === "delegated_task.completion-delivery.dispose") {
              return Ref.updateAndGet(disposedTasks, (tasks) => [...tasks, command.taskId]).pipe(
                Effect.tap((tasks) =>
                  tasks.length === 2 ? Deferred.succeed(disposed, undefined) : Effect.void,
                ),
                Effect.as({ sequence: 2, storedEvents: [] }),
              );
            }
            return Ref.update(dispatchAttempts, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: CommandId.make(String(command.commandId)),
                    commandType: command.type,
                    cause: new Error("temporary failure"),
                  }),
                ),
              ),
            );
          },
        });

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            clearIfCurrent: () => Ref.set(cleared, true),
            delegatedCompletion: {
              parentRunId,
              generation: 1,
              messageId: delegatedMessageId,
            },
          });
          yield* TestClock.adjust("10 minutes");
          yield* Deferred.await(disposed);
          // Generic dispatch budget is 10 retries, but 4th consecutive retry-check failure stops early.
          assert.equal(yield* Ref.get(dispatchAttempts), 4);
          assert.isTrue(yield* Ref.get(cleared));
          assert.deepEqual(yield* Ref.get(disposedTasks), [
            "node-provider-continuation-first",
            "node-provider-continuation-second",
          ]);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );
});
