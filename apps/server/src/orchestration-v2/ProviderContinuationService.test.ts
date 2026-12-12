import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ManagedWorktreeError,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Notification,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread-continuation");
const driver = ProviderDriverKind.make("continuation-test");
const parentRunId = RunId.make("run-provider-continuation-parent");
const delegatedMessageId = MessageId.make("message-provider-continuation-delegated");
const projection = {
  thread: { archivedAt: null, deletedAt: null },
  messages: [],
} as unknown as OrchestrationV2ThreadProjection;

const request = (
  dispatchIfCurrent?: ProviderContinuationRequests.ProviderContinuationRequest["dispatchIfCurrent"],
  detail: string | null = null,
): ProviderContinuationRequests.ProviderContinuationRequest => ({
  threadId,
  providerThreadId,
  driver,
  detail,
  ...(dispatchIfCurrent === undefined ? {} : { dispatchIfCurrent }),
});

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    ...projection,
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: delegatedMessageId,
            taskIds: ["node-provider-continuation-first", "node-provider-continuation-second"],
          },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeGuard = Effect.fnUntraced(function* (completed?: Deferred.Deferred<void>) {
  const generation = yield* Ref.make(0);
  const permit = yield* Semaphore.make(1);
  const capture = Effect.gen(function* () {
    const captured = yield* Ref.updateAndGet(generation, (value) => value + 1);
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      permit
        .withPermit(
          Effect.gen(function* () {
            if ((yield* Ref.get(generation)) !== captured) return Option.none();
            return Option.some(yield* effect);
          }),
        )
        .pipe(
          completed === undefined
            ? (effect) => effect
            : Effect.ensuring(Deferred.succeed(completed, undefined)),
        );
  });
  return {
    capture,
    invalidate: permit.withPermit(Ref.update(generation, (value) => value + 1)),
  };
});

function layerTest(input: {
  readonly dispatched: Queue.Queue<unknown>;
  readonly getThreadRecords: () => Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly beforeDispatch?: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: input.getThreadRecords,
    dispatch: (command) =>
      (
        ("threadId" in command ? input.beforeDispatch?.(command.threadId) : undefined) ??
        Effect.void
      ).pipe(Effect.andThen(Queue.offer(input.dispatched, command)), Effect.as({} as never)),
  });
  const layerWorker = ProviderContinuationService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
    ),
  );
  return Layer.merge(ProviderContinuationRequests.layer, layerWorker);
}

describe("ProviderContinuationService", () => {
  it.effect("recovers an unaccepted persisted steer using the same delivery identity", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const original = delegatedProjection();
      const interruptedRunId = RunId.make("interrupted-mailbox-run");
      const recovered = {
        ...original,
        runs: [
          ...original.runs,
          {
            id: interruptedRunId,
            status: "interrupted",
            userMessageId: MessageId.make("original-user-input"),
          },
        ],
        messages: [
          {
            id: delegatedMessageId,
            runId: interruptedRunId,
            delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        const command = (yield* Queue.take(dispatched)) as {
          messageId: MessageId;
          delegatedCompletion: { generation: number; taskIds: readonly string[] };
        };
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.equal(command.delegatedCompletion.taskIds.length, 2);
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(recovered) }),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect("delivers a message_text wake as a real prompt, not a buffered wake", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: "Delegated task completed.",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
          delivery: "message_text",
        });
        const command = (yield* Queue.take(dispatched)) as {
          readonly creationSource: string;
          readonly text: string;
          readonly notification: OrchestrationV2Notification;
        };
        assert.notEqual(command.creationSource, "provider");
        assert.equal(command.creationSource, "server");
        assert.equal(command.text, "Delegated task completed.");
        assert.deepEqual(command.notification, {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        });
      }).pipe(
        Effect.provide(
          layerTest({ dispatched, getThreadRecords: () => Effect.succeed(projection) }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("dispatches a current delegated completion as one server-owned queued message", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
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
        const command = (yield* Queue.take(dispatched)) as {
          readonly createdBy: string;
          readonly creationSource: string;
          readonly delegatedCompletion: {
            readonly generation: number;
            readonly parentRunId: RunId;
            readonly taskIds: ReadonlyArray<string>;
          };
          readonly dispatchMode: { readonly type: string };
          readonly messageId: MessageId;
          readonly text: string;
        };
        assert.equal(command.createdBy, "agent");
        assert.equal(command.creationSource, "server");
        assert.deepEqual(command.dispatchMode, { type: "queue_after_active" });
        assert.equal(command.messageId, delegatedMessageId);
        assert.equal(command.delegatedCompletion.parentRunId, parentRunId);
        assert.equal(command.delegatedCompletion.generation, 1);
        assert.deepEqual(command.delegatedCompletion.taskIds, [
          "node-provider-continuation-first",
          "node-provider-continuation-second",
        ]);
        assert.include(command.text, "task_status");
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => Effect.succeed(delegatedProjection()),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect(
    "a project-disabled instance refuses a delegated-completion wake exactly once, disposes it, and never retries",
    () => {
      return Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const cleared = yield* Ref.make(false);
        const disposed = yield* Queue.unbounded<unknown>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(delegatedProjection()),
          dispatch: (command) => {
            if ((command as { type: string }).type === "message.dispatch") {
              return Ref.update(attempts, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-provider-continuation-disabled"),
                      instanceId: ProviderInstanceId.make(
                        "instance-provider-continuation-disabled",
                      ),
                    }) as never,
                  ),
                ),
              );
            }
            return Queue.offer(disposed, command).pipe(Effect.as({} as never));
          },
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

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
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.isTrue(yield* Ref.get(cleared));

          const dispositions = (yield* Queue.takeAll(disposed)) as ReadonlyArray<{
            type: string;
            taskId: string;
          }>;
          assert.deepEqual(
            dispositions.map((command) => command.taskId),
            ["node-provider-continuation-first", "node-provider-continuation-second"],
          );
          for (const command of dispositions) {
            assert.equal(command.type, "delegated_task.completion-delivery.dispose");
          }

          yield* TestClock.adjust("1 hour");
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(attempts), 1);
          assert.equal(yield* Queue.size(disposed), 0);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "clears a sticky continuation offer when a non-delegated wake dispatch fails generically",
    () => {
      return Effect.gen(function* () {
        const cleared = yield* Deferred.make<void>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: CommandId.make(String(command.commandId)),
                commandType: command.type,
                cause: new Error("SQLITE_FULL: database or disk is full"),
              }),
            ),
        });
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            ...request(),
            clearIfCurrent: () => Deferred.succeed(cleared, undefined),
          });
          yield* Deferred.await(cleared);
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "drops stopped and disposed delegated completions instead of reviving them after recovery",
    () => {
      return Effect.gen(function* () {
        for (const disposition of ["stopped", "disposed"] as const) {
          const dispatched = yield* Queue.unbounded<unknown>();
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
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
          }).pipe(
            Effect.provide(
              layerTest({
                dispatched,
                getThreadRecords: () => Effect.succeed(delegatedProjection(disposition)),
              }),
            ),
            Effect.scoped,
          );
        }
      });
    },
  );

  it.effect("does not redispatch a persisted delegated completion message during recovery", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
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
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () =>
              Effect.succeed({
                ...delegatedProjection(),
                messages: [{ id: delegatedMessageId }],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Effect.scoped,
      );
    });
  });

  it.effect("does not revive an old request when a later generation is current", () => {
    return Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<unknown>();
      const firstProjectionEntered = yield* Deferred.make<void>();
      const releaseFirstProjection = yield* Deferred.make<void>();
      let projectionCalls = 0;
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const guard = yield* makeGuard();
        const first = yield* guard.capture;
        yield* requests.offer(request(first, "A"));
        yield* Deferred.await(firstProjectionEntered);
        const second = yield* guard.capture;
        yield* requests.offer(request(second, "B"));
        yield* Deferred.succeed(releaseFirstProjection, undefined);
        const command = yield* Queue.take(dispatched);
        assert.equal((command as { readonly text?: unknown }).text, "B");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerTest({
            dispatched,
            getThreadRecords: () => {
              projectionCalls += 1;
              return projectionCalls === 1
                ? Deferred.succeed(firstProjectionEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirstProjection)),
                    Effect.as(projection),
                  )
                : Effect.succeed(projection);
            },
          }),
        ),
        Effect.scoped,
      );
    });
  });
  it.effect(
    "a wake held by another thread's parent lock does not delay other threads' wakes",
    () => {
      return Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const blockedChildId = ThreadId.make("thread-provider-continuation-blocked-child");
        const dispatchedAt = new Map<ThreadId, number>();
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({ ...request(), threadId: blockedChildId });
          yield* requests.offer(request());
          yield* TestClock.adjust("10 minutes");
          yield* Queue.take(dispatched);
          yield* Queue.take(dispatched);
          assert.equal(dispatchedAt.get(blockedChildId), 10 * 60 * 1000);
          assert.equal(dispatchedAt.get(threadId), 0);
        }).pipe(
          Effect.provide(
            layerTest({
              dispatched,
              getThreadRecords: () => Effect.succeed(projection),
              // Models the child's message intake waiting on its coordinator's dispatch lock.
              beforeDispatch: (dispatchThreadId) =>
                (dispatchThreadId === blockedChildId
                  ? Effect.sleep("10 minutes")
                  : Effect.void
                ).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((now) => void dispatchedAt.set(dispatchThreadId, now)),
                ),
            }),
          ),
          Effect.scoped,
        );
      });
    },
  );

  it.effect(
    "stops retrying delegated completions after bounded ManagedWorktreeError failures and disposes the delivery",
    () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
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
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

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
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      }),
  );

  it.effect(
    "bounds retries for persistent generic delegated completion failures and disposes the delivery",
    () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const disposedTasks = yield* Ref.make<Array<string>>([]);
        const disposed = yield* Deferred.make<void>();
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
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
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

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
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      }),
  );

  it.effect("interrupts sleeping delegated completion retry fibers cleanly on scope teardown", () =>
    Effect.gen(function* () {
      const firstFailed = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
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
      const layerWorker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
        ),
      );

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
      }).pipe(
        Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
        Effect.scoped,
      );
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
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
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
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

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
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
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
        const layerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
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
        const layerWorker = ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(IdAllocator.layer, ProviderContinuationRequests.layer, layerThreads),
          ),
        );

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
        }).pipe(
          Effect.provide(Layer.merge(ProviderContinuationRequests.layer, layerWorker)),
          Effect.scoped,
        );
      }),
  );
});
