import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  VcsProcessExitError,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { REIMPORTED_HISTORY_ROLLBACK_MESSAGE } from "./importedThreadHistory.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
} from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2["Service"]["respond"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: () => Effect.void,
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: (request) =>
          record(
            request.replacementProviderSessionId === undefined
              ? "interrupt"
              : `interrupt:${request.replacementProviderSessionId}`,
          ),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        checkCompatible: () => Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () =>
          Effect.gen(function* () {
            yield* record("start");
            if (
              input.failFirstStart !== undefined &&
              (yield* Ref.getAndSet(input.failFirstStart, false))
            ) {
              return yield* new ProviderTurnStartService.ProviderTurnStartError({
                runId,
                cause: "simulated first start failure",
              });
            }
          }),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it.effect.each([
  {
    name: "settles a stopped run when its adapter has already lost the native turn",
    unresponsive: false,
    dispatched: ["thread.background-work.settle"],
  },
  {
    name: "leaves the run running and flags the Stop when the provider never confirms it",
    unresponsive: true,
    dispatched: ["thread.interrupt.unresponsive"],
  },
])("$name", ({ unresponsive, dispatched }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          ...(unresponsive ? { unresponsive } : {}),
          cause: unresponsive ? "Timed out." : "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), dispatched);
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");
const restoreFailure = (detail: string) =>
  new CheckpointRollbackService.CheckpointRollbackExecutionError({
    reason: "unexpected-failure",
    threadId,
    providerThreadId,
    checkpointId: rollbackCheckpointId,
    cause: new CheckpointService.CheckpointRestoreError({
      scopeId: rollbackScopeId,
      checkpointId: rollbackCheckpointId,
      cause: new VcsProcessExitError({
        operation: "GitVcsDriverCore.restoreCheckpoint",
        command: "git",
        cwd: "/private/repo",
        exitCode: 128,
        detail,
        failureKind: "command-failed",
      }),
    }),
  });

it.effect.each([
  {
    name: "a held Git index lock",
    failure: restoreFailure(lockedIndexMessage),
    message: lockedIndexMessage,
  },
])("reports a rollback blocked by $name only after the last attempt", ({ failure, message }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      rollback: () => Effect.fail(failure),
      threads: {
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [message]);
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-requeue-lock-timeout"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
            yield* Deferred.succeed(firstLockTimeout, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "retry",
              effectId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(requeued, true);
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        continueAfterRestart: true,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId: ProjectId.make("project:executor-recovery"),
                providerInstanceId: instanceId,
                archivedAt: null,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              },
              runs: [
                {
                  id: runId,
                  providerInstanceId: instanceId,
                  status: "cancelled",
                  requestedAt: DateTime.subtract(now, { minutes: 22 }),
                  completedAt: now,
                  ordinal: 1,
                },
              ],
              messages: [],
              providerTurns: [],
              runtimeRequests: [],
              turnItems: [],
              attempts: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(Effect.as({} as never)),
          recoverDelegatedTask: () =>
            Ref.update(events, (entries) => [...entries, "recover-child"]),
        },
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        yield* Ref.get(events),
        processLossCount > 3 ? ["recover-child"] : ["dispatch", "recover-child"],
      );
    }),
);

it.effect(
  "settles a reimported-history rollback refusal in one attempt and retries only when recording fails",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const timestamp = DateTime.formatIso(now);
      const rollbackCommandId = CommandId.make("command:rollback-reimported-refusal");
      const rollbackEffect: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback-reimported-refusal",
        commandId: rollbackCommandId,
        threadId: ThreadId.make("import:codex:session-ambiguous"),
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: CheckpointId.make("checkpoint:ambiguous"),
          scopeId: CheckpointScopeId.make("scope:ambiguous"),
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      const dispatched: Array<string> = [];
      let failRecord = false;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        rollback: (input) =>
          Effect.fail(
            new CheckpointRollbackService.CheckpointRollbackExecutionError({
              reason: "reimported-history-ambiguous",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            }),
          ),
        threads: {
          dispatch: (command) => {
            if (failRecord) {
              return Effect.fail(new Error("simulated dispatch failure") as never);
            }
            if (command.type === "checkpoint.rollback.fail") {
              dispatched.push(command.message);
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        },
      });

      // Attempt 1 records the specific refusal and finishes cleanly even though retries remain.
      const settled = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: true });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isSuccess(settled));
      assert.deepEqual(dispatched, [REIMPORTED_HISTORY_ROLLBACK_MESSAGE]);

      // If recording checkpoint.rollback.fail itself fails, the job fails so the worker retries.
      failRecord = true;
      const retryNeeded = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: true });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isFailure(retryNeeded));
    }),
);

it.effect(
  "retries recording rollback-partially-applied, keeps it failed when recording fails, and delays rollback-commit-failed notice until the last attempt",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const timestamp = DateTime.formatIso(now);
      const rollbackEffect: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback-partial",
        commandId: CommandId.make("cmd:rollback-partial"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: CheckpointId.make("checkpoint:partial"),
          scopeId: CheckpointScopeId.make("scope:partial"),
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      const dispatched: Array<string> = [];
      let dispatchAttempts = 0;
      let failAttemptsRemaining = 1;
      let rollbackReason: "rollback-partially-applied" | "rollback-commit-failed" =
        "rollback-partially-applied";
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        rollback: (input) =>
          Effect.fail(
            new CheckpointRollbackService.CheckpointRollbackExecutionError({
              reason: rollbackReason,
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            }),
          ),
        threads: {
          dispatch: (command) => {
            dispatchAttempts += 1;
            if (failAttemptsRemaining > 0) {
              failAttemptsRemaining -= 1;
              return Effect.fail(new Error("transient dispatch failure") as never);
            }
            if (command.type === "checkpoint.rollback.fail") {
              dispatched.push(command.message);
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        },
      });

      // Retries recording checkpoint.rollback.fail in place and settles with the truthful message.
      const recovered = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: true });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isSuccess(recovered));
      assert.equal(dispatchAttempts, 2);
      assert.deepEqual(dispatched, [
        CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
      ]);

      // If checkpoint.rollback.fail keeps failing, propagate failure instead of marking the effect succeeded.
      dispatchAttempts = 0;
      failAttemptsRemaining = 10;
      const failedOnPersistentDispatchFailure = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: true });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isFailure(failedOnPersistentDispatchFailure));
      assert.equal(dispatchAttempts, 3);

      // A retryable post-rewind commit failure stays retryable while attempts remain, then records the partial warning on the final attempt.
      rollbackReason = "rollback-commit-failed";
      dispatched.length = 0;
      dispatchAttempts = 0;
      failAttemptsRemaining = 0;
      const retryableCommit = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: true });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isFailure(retryableCommit));
      assert.equal(dispatchAttempts, 0);

      const finalCommitFailure = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        return yield* executor.execute(rollbackEffect, { willRetry: false });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.isTrue(Exit.isFailure(finalCommitFailure));
      assert.deepEqual(dispatched, [
        CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
      ]);
    }),
);

it.effect.each([
  {
    reason: "rollback-commit-failed" as const,
    expectedMessage: CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
    expectedStatus: "failed" as const,
    expectedRollbackCalls: 5,
  },
  {
    reason: "rollback-partially-applied" as const,
    expectedMessage: CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
    expectedStatus: "succeeded" as const,
    expectedRollbackCalls: 1,
  },
  {
    reason: "reimported-history-ambiguous" as const,
    expectedMessage: REIMPORTED_HISTORY_ROLLBACK_MESSAGE,
    expectedStatus: "succeeded" as const,
    expectedRollbackCalls: 1,
  },
])(
  "durably retries recording checkpoint.rollback.fail past maxAttempts for $reason without rerunning rollback execution",
  ({ reason, expectedMessage, expectedStatus, expectedRollbackCalls }) =>
    Effect.gen(function* () {
      const rollbackCalls = yield* Ref.make(0);
      const recordedMessages = yield* Ref.make<ReadonlyArray<string>>([]);
      const failedDispatchRounds = yield* Ref.make(0);
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const executorLayer = layerExecutorFor({
        events,
        rollback: (input) =>
          Ref.update(rollbackCalls, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(
                new CheckpointRollbackService.CheckpointRollbackExecutionError({
                  reason,
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                }),
              ),
            ),
          ),
        threads: {
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "checkpoint.rollback.fail") {
                return { sequence: 1, storedEvents: [] };
              }
              const call = yield* Ref.updateAndGet(failedDispatchRounds, (count) => count + 1);
              // Fail enough calls to span at least two full worker attempts (past maxAttempts=5).
              if (call <= 6) {
                return yield* Effect.fail(new Error(`transient dispatch failure ${call}`) as never);
              }
              yield* Ref.update(recordedMessages, (messages) => [...messages, command.message]);
              return { sequence: 1, storedEvents: [] };
            }),
        },
      });
      const testLayer = Layer.mergeAll(
        EffectOutbox.layer,
        EffectWorker.layerWithOptions({ maxAttempts: 5 }).pipe(
          Layer.provide(Layer.merge(EffectOutbox.layer, executorLayer)),
        ),
      ).pipe(Layer.provide(SqlitePersistence.layerMemory));

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const effectId = `effect:durable-rollback-fail:${reason}`;
        const commandId = CommandId.make(`cmd:durable-rollback-fail:${reason}`);
        const failThreadId = ThreadId.make(`thread:durable-rollback-fail:${reason}`);
        yield* outbox.enqueue([
          {
            id: effectId,
            commandId,
            threadId: failThreadId,
            request: {
              type: "provider-thread.rollback",
              providerThreadId,
              checkpointId: rollbackCheckpointId,
              scopeId: rollbackScopeId,
              restoreFiles: true,
            },
          },
        ]);

        // Drain until the row settles; transient dispatch failures push recording past maxAttempts=5.
        for (let step = 0; step < 12; step++) {
          yield* worker.drain();
          yield* TestClock.adjust("35 seconds");
        }

        const settled = Option.getOrUndefined(yield* outbox.get(effectId));
        assert.isDefined(settled);
        assert.equal(settled.status, expectedStatus);
        assert.isAtLeast(settled.attemptCount, expectedRollbackCalls + 2);
        assert.equal(
          settled.request.type === "provider-thread.rollback"
            ? settled.request.progress?.stage
            : undefined,
          "recording-failure",
        );
      }).pipe(Effect.provide(testLayer));

      assert.equal(yield* Ref.get(rollbackCalls), expectedRollbackCalls);
      assert.deepEqual(yield* Ref.get(recordedMessages), [expectedMessage]);
    }),
);

it.effect(
  "allocates fresh checkpoint.rollback.fail command IDs on receipt rejection or conflict so later thread effects unblock",
  () =>
    Effect.gen(function* () {
      const rollbackCommandId = CommandId.make("cmd:rollback-poisoned-receipt");
      const blockedThreadId = ThreadId.make("thread:rollback-poisoned-receipt");
      const seenCommands = yield* Ref.make<
        ReadonlyArray<{ readonly commandId: CommandId; readonly requestId: CommandId }>
      >([]);
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const executorLayer = layerExecutorFor({
        events,
        rollback: (input) =>
          Effect.fail(
            new CheckpointRollbackService.CheckpointRollbackExecutionError({
              reason: "rollback-partially-applied",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            }),
          ),
        threads: {
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "checkpoint.rollback.fail") {
                return { sequence: 1, storedEvents: [] };
              }
              const next = yield* Ref.updateAndGet(seenCommands, (current) => [
                ...current,
                { commandId: command.commandId, requestId: command.requestId },
              ]);
              // Poison attempts 0..3 with alternating rejected & conflict receipt errors so recovery spans
              // both in-place bumps and a durable recording-failure worker retry (dispatchAttempt = 4).
              if (next.length <= 4) {
                return yield* next.length % 2 === 1
                  ? new OrchestratorCommandPreviouslyRejectedError({
                      commandId: command.commandId,
                      commandType: command.type,
                      detail: "Previously rejected.",
                    })
                  : new OrchestratorCommandIdConflictError({
                      commandId: command.commandId,
                      commandType: command.type,
                      receiptThreadId: ThreadId.make("thread:other"),
                      commandThreadId: command.threadId,
                    });
              }
              return { sequence: 1, storedEvents: [] };
            }),
        },
      });
      const testLayer = Layer.mergeAll(
        EffectOutbox.layer,
        EffectWorker.layerWithOptions({ maxAttempts: 5 }).pipe(
          Layer.provide(Layer.merge(EffectOutbox.layer, executorLayer)),
        ),
      ).pipe(Layer.provide(SqlitePersistence.layerMemory));

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const rollbackEffectId = "effect:rollback-poisoned-receipt";
        const followupEffectId = "effect:followup-after-poisoned-receipt";
        yield* outbox.enqueue([
          {
            id: rollbackEffectId,
            commandId: rollbackCommandId,
            threadId: blockedThreadId,
            request: {
              type: "provider-thread.rollback",
              providerThreadId,
              checkpointId: rollbackCheckpointId,
              scopeId: rollbackScopeId,
              restoreFiles: true,
              progress: { stage: "pending" },
            },
          },
          {
            id: followupEffectId,
            commandId: CommandId.make("cmd:followup-after-poisoned-receipt"),
            threadId: blockedThreadId,
            request: { type: "provider-session.detach", providerSessionId: oldSessionId },
          },
        ]);

        // Attempt 1 hits 4 poisoned IDs (0..3), persists dispatchAttempt=4, then Attempt 2 succeeds on :4 and unblocks detach.
        yield* worker.drain();
        const mid = Option.getOrUndefined(yield* outbox.get(rollbackEffectId));
        assert.equal(mid?.status, "pending");
        assert.equal(
          mid?.request.type === "provider-thread.rollback" &&
            mid.request.progress?.stage === "recording-failure"
            ? mid.request.progress.dispatchAttempt
            : undefined,
          4,
        );
        assert.deepEqual(yield* Ref.get(events), []);

        yield* TestClock.adjust("5 seconds");
        yield* worker.drain();

        const settledRollback = Option.getOrUndefined(yield* outbox.get(rollbackEffectId));
        const settledFollowup = Option.getOrUndefined(yield* outbox.get(followupEffectId));
        assert.equal(settledRollback?.status, "succeeded");
        assert.equal(settledFollowup?.status, "succeeded");
        assert.deepEqual(yield* Ref.get(events), ["detach"]);
      }).pipe(Effect.provide(testLayer));

      const commands = yield* Ref.get(seenCommands);
      assert.deepEqual(
        commands.map((entry) => entry.commandId),
        [
          CommandId.make(`${rollbackCommandId}:rollback-failed`),
          CommandId.make(`${rollbackCommandId}:rollback-failed:1`),
          CommandId.make(`${rollbackCommandId}:rollback-failed:2`),
          CommandId.make(`${rollbackCommandId}:rollback-failed:3`),
          CommandId.make(`${rollbackCommandId}:rollback-failed:4`),
        ],
      );
      assert.isTrue(commands.every((entry) => entry.requestId === rollbackCommandId));
    }),
);
