import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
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
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

const layerLaunches = <E, R>(
  layerInstances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry, E, R>,
) =>
  DelegateLaunches.layer.pipe(
    Layer.provide(layerInstances),
    Layer.provide(SqlitePersistence.layerMemory),
  );

/** Work that was already accepted: only a distant quota reset refuses it. */
const acceptedStart = (id: string, instanceId: ProviderInstanceId, model: string) => ({
  threadId: ThreadId.make(`thread:${id}`),
  instanceId,
  model,
  newLaunch: false,
});

it.effect(
  "a weekly Codex limit refuses new and retried starts until a newer matching turn succeeds",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instanceId = ProviderInstanceId.make("codex");
      const model = "gpt-test";
      const acquire = (id: string) =>
        launches.acquire(RunAttemptId.make(id), acceptedStart(id, instanceId, model));
      const granted = yield* acquire("granted");
      const updatedAt = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(updatedAt, { days: 7 }));
      const failed = {
        id: TurnItemId.make("weekly"),
        providerThreadId,
        startedAt: updatedAt,
        status: "failed",
        updatedAt,
        failure: {
          class: "usage_limit",
          code: null,
          message: "Limit reached",
          retryable: null,
          resetAt,
        },
      } as const;
      yield* launches.observe(instanceId, failed, { model, timedRetries: new Map() });
      assert.isFalse(yield* granted.valid);
      assert.deepInclude(yield* Effect.flip(granted.retry), {
        reason: "usage_limit",
        retryAt: resetAt,
      });
      const foreground = RunAttemptId.make("foreground");
      const current = {
        instanceId,
        model,
        startedAt: yield* DateTime.now,
        isUsageLoginCurrent: () => true,
      };
      yield* launches.finish(foreground, false, current);
      yield* launches.finish(foreground, true, { ...current, startedAt: updatedAt });
      yield* launches.finish(foreground, true, { ...current, model: "another" });
      yield* launches.finish(foreground, true, { ...current, isUsageLoginCurrent: () => false });
      assert.deepInclude(yield* Effect.flip(acquire("stale-session")), { retryAt: resetAt });
      // The older foreground request cannot disprove a newer refusal, even one
      // with a rounded-down or missing reset.
      const rounded = DateTime.formatIso(DateTime.add(updatedAt, { days: 7, seconds: -2 }));
      for (const reported of [rounded, null]) {
        yield* TestClock.adjust(1);
        const startedAt = yield* DateTime.now;
        yield* TestClock.adjust(1);
        yield* launches.observe(
          instanceId,
          {
            ...failed,
            updatedAt: yield* DateTime.now,
            failure: { ...failed.failure, resetAt: reported },
          },
          { model, timedRetries: new Map() },
        );
        yield* launches.finish(foreground, true, { ...current, startedAt });
        assert.deepInclude(yield* Effect.flip(acquire("still-limited")), { retryAt: resetAt });
      }
      // An undated refusal also starts the brief retry backoff.
      yield* TestClock.adjust("2 seconds");
      yield* launches.finish(foreground, true, { ...current, startedAt: yield* DateTime.now });
      const resumed = yield* acquire("resumed");
      assert.isTrue(yield* resumed.valid);
    }).pipe(Effect.scoped, Effect.provide(layerLaunches(ProviderInstanceRegistry.layerEmpty))),
);

it.effect("an exhausted model outlasts the short account hold reported with it", () =>
  Effect.gen(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const instance = ProviderInstanceId.make("claude");
    const updatedAt = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(updatedAt, { days: 1 }));
    const short = DateTime.formatIso(DateTime.add(updatedAt, { minutes: 1 }));
    yield* launches.observe(
      instance,
      {
        id: TurnItemId.make("model-limit"),
        providerThreadId,
        startedAt: updatedAt,
        status: "failed",
        updatedAt,
        failure: {
          class: "usage_limit",
          code: null,
          message: "Limit reached",
          retryable: null,
          resetAt,
        },
      },
      {
        timedRetries: new Map(),
        modelCooldown: { model: "limited", resetAt, accountResetAt: short },
      },
    );
    const acquire = (model: string, newLaunch = false) =>
      launches.acquire(RunAttemptId.make(model), {
        ...acceptedStart(model, instance, model),
        newLaunch,
      });
    const refusals = Effect.forEach(["limited", "other"], (model) =>
      Effect.map(Effect.flip(acquire(model, true)), (error) => error.refusal),
    );
    const limited = { reason: "model_usage_limit", retryAt: resetAt } as const;
    assert.deepEqual(yield* refusals, [limited, { reason: "usage_limit", retryAt: short }]);
    yield* TestClock.adjust("1 minute");
    assert.isTrue(yield* (yield* acquire("other")).valid);
    assert.deepInclude(yield* Effect.flip(acquire("limited")), limited);
  }).pipe(Effect.scoped, Effect.provide(layerLaunches(ProviderInstanceRegistry.layerEmpty))),
);

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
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
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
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
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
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

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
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
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({ reason }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: `simulated database is ${state}`,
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
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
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
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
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
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("an endpoint without usage windows holds the refused model to its reset", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(now);
    const provider = (id: string, auth: ServerProvider["auth"]): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth,
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
    });
    const origin = "http://127.0.0.1:8317";
    const endpoint = provider("endpoint", { status: "unknown", endpoint: origin });
    const cooling = provider("cooling", { status: "unknown", endpoint: origin });
    const direct = provider("direct", { status: "authenticated", email: "user@example.test" });
    const layerReports = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed([endpoint, cooling, direct]),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      for (const [{ instanceId }, reset] of [
        [endpoint, { days: 3 }],
        [cooling, { minutes: 1 }],
        [direct, { days: 3 }],
      ] as const) {
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make(instanceId),
            providerThreadId,
            startedAt: now,
            updatedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "usageLimitExceeded",
              message: "You've hit your usage limit.",
              retryable: false,
              resetAt: DateTime.formatIso(DateTime.add(now, reset)),
            },
          },
          { timedRetries: new Map(), model: "other" },
        );
        const acquire = (model: string, newLaunch = false) =>
          launches.acquire(RunAttemptId.make(`${instanceId}:${model}`), {
            ...acceptedStart(`${instanceId}:${model}`, instanceId, model),
            newLaunch,
          });
        assert.deepEqual((yield* Effect.flip(acquire("other", true))).refusal, {
          reason: instanceId === direct.instanceId ? "usage_limit" : "model_usage_limit",
          retryAt: DateTime.formatIso(DateTime.add(now, reset)),
        });
        if (instanceId === endpoint.instanceId)
          assert.isTrue(yield* (yield* acquire("unlimited")).valid);
      }
      yield* TestClock.adjust("1 minute");
      const cooled = yield* launches.acquire(
        RunAttemptId.make("cooled"),
        acceptedStart("cooled", cooling.instanceId, "other"),
      );
      assert.isTrue(yield* cooled.valid);

      // A success from before a second refusal cannot clear the route's original deadline.
      const startedAt = yield* DateTime.now;
      yield* TestClock.adjust(1);
      yield* launches.observe(
        endpoint.instanceId,
        {
          id: TurnItemId.make("undated"),
          providerThreadId,
          startedAt,
          updatedAt: yield* DateTime.now,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: null,
            message: "Limit reached",
            retryable: false,
            resetAt: null,
          },
        },
        { timedRetries: new Map(), model: "other" },
      );
      yield* launches.finish(RunAttemptId.make("earlier"), true, {
        instanceId: endpoint.instanceId,
        model: "other",
        startedAt,
        isUsageLoginCurrent: () => true,
      });
      yield* TestClock.adjust("2 seconds");
      const retry = launches.acquire(
        RunAttemptId.make("retry"),
        acceptedStart("retry", endpoint.instanceId, "other"),
      );
      assert.deepInclude(yield* Effect.flip(retry), {
        retryAt: DateTime.formatIso(DateTime.add(now, { days: 3 })),
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(layerLaunches(Layer.merge(ProviderInstanceRegistry.layerEmpty, layerReports))),
    );
  }),
);

it.effect("a hub refill releases a held model before the reset it reported", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex-hub");
    const endpoint = "http://hub.test";
    const driver = ProviderDriverKind.make("codex");
    const provider: ServerProvider = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "customEndpoint", endpoint },
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      models: [],
      slashCommands: [],
      skills: [],
    };
    const hubChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
    const hub = (usedPercent: number, resetsAt: DateTime.Utc, model = "gpt-a") =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        yield* PubSub.publish(hubChanges, [
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy",
            label: "hub",
            origin: endpoint,
            checkedAt,
            accounts: [
              {
                id: "pooled",
                // A Codex-compatible hub can route this model to a Claude account.
                driver: ProviderDriverKind.make("claudeAgent"),
                models: [model],
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent,
                      resetsAt: DateTime.formatIso(resetsAt),
                    },
                    {
                      id: "monthly_spend",
                      kind: "monthly",
                      label: "Extra usage",
                      usedPercent: 100,
                    },
                  ],
                },
              },
            ],
          },
        ]);
        yield* TestClock.adjust(1);
      });
    const layer = layerLaunches(
      Layer.merge(
        Layer.merge(
          ProviderInstanceRegistry.layerEmpty,
          Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
              ProviderRegistry.ProviderRegistry.of({
                ...empty,
                getProviders: Effect.succeed([provider]),
              }),
            ),
          ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
        ),
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(hubChanges),
            refresh: Effect.void,
            consumeResetCredit: () => Effect.die("unused"),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const failedAt = yield* DateTime.now;
      const reset = DateTime.add(failedAt, { minutes: 3 });
      yield* launches.observe(
        instanceId,
        {
          id: TurnItemId.make("hub-usage-limit"),
          providerThreadId,
          startedAt: failedAt,
          updatedAt: failedAt,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "usageLimitExceeded",
            message: "You've hit your usage limit.",
            retryable: false,
            resetAt: DateTime.formatIso(reset),
          },
        },
        { timedRetries: new Map(), model: "gpt-a" },
      );
      yield* TestClock.adjust(1);
      const start = (model: string, newLaunch = false) =>
        launches
          .acquire(RunAttemptId.make(`hub:${model}`), {
            ...acceptedStart(`hub:${model}`, instanceId, model),
            newLaunch,
          })
          .pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.scoped,
          );
      const refused = { reason: "model_usage_limit", retryAt: DateTime.formatIso(reset) } as const;
      yield* hub(0, reset, "gpt-b");
      assert.deepInclude(yield* Effect.flip(start("gpt-a", true)), refused);
      assert.isTrue(yield* start("gpt-b"));
      yield* hub(100, reset);
      assert.deepInclude(yield* Effect.flip(start("gpt-a", true)), refused);
      yield* hub(0, reset);
      assert.isTrue(yield* start("gpt-a"));
    }).pipe(Effect.provide(layer));
  }),
);
