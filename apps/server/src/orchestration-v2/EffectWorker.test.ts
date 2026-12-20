import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  type OrchestrationV2LaunchHold,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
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
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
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
import { makePersistenceLayers } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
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
    ProviderTurnControlService.layer.pipe(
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

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

it.effect(
  "isolates Claude OAuth-token delegate launch keys, emits short holds, and fails holds over 15 minutes",
  () => {
    const startMs = Date.parse("2026-12-20T00:00:00.000Z");
    const driver = ProviderDriverKind.make("claudeAgent");
    const defaultId = ProviderInstanceId.make("claudeAgent");
    const poolAId = ProviderInstanceId.make("claude_pool_a");
    const poolBId = ProviderInstanceId.make("claude_pool_b");
    const fable = "claude-fable-5-2";
    const opus = "claude-opus-5-5";
    const makeSnapshot = (
      instanceId: ProviderInstanceId,
      checkedAt: string,
      opts?: {
        readonly email?: string;
        readonly workspaceId?: string;
        readonly fableResetAt?: string;
      },
    ): ServerProvider => ({
      instanceId,
      driver,
      displayName: instanceId,
      enabled: true,
      installed: true,
      version: "2.1.219",
      status: "ready",
      checkedAt,
      auth: {
        status: "authenticated",
        ...(opts?.email === undefined ? {} : { email: opts.email }),
        ...(opts?.workspaceId === undefined ? {} : { workspaceId: opts.workspaceId }),
      },
      models: [
        { slug: fable, name: "Claude Fable 5.2", isCustom: false, capabilities: null },
        { slug: opus, name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      ...(opts?.fableResetAt === undefined
        ? {}
        : {
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "seven_day_fable",
                  kind: "weekly",
                  label: "Fable",
                  usedPercent: 100,
                  resetsAt: opts.fableResetAt,
                },
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 65,
                  resetsAt: opts.fableResetAt,
                },
              ],
            },
          }),
    });

    const initialIso = DateTime.formatIso(DateTime.makeUnsafe(startMs));
    const snapshots = new Map<ProviderInstanceId, ServerProvider>([
      [
        defaultId,
        makeSnapshot(defaultId, initialIso, {
          email: "default@example.com",
          workspaceId: "org-default",
        }),
      ],
      [poolAId, makeSnapshot(poolAId, initialIso)],
      [poolBId, makeSnapshot(poolBId, initialIso)],
    ]);
    const makeInstance = (
      instanceId: ProviderInstanceId,
      usageLimitKey?: string,
    ): ProviderInstance =>
      ({
        instanceId,
        driverKind: driver,
        continuationIdentity: {
          driverKind: driver,
          continuationKey: "claude:home:/shared",
        },
        ...(usageLimitKey === undefined ? {} : { usageLimitKey, usageLimitKeyIsCredential: true }),
        enabled: true,
        auth: {
          credentialBinding: { owner: "provider", key: "claude:home:/shared" },
          methods: Effect.succeed([]),
          start: () => Effect.die("unused"),
          logout: () => Effect.die("unused"),
        },
        snapshot: {
          getSnapshot: Effect.sync(() => snapshots.get(instanceId)!),
          refresh: Effect.sync(() => snapshots.get(instanceId)!),
          streamChanges: Stream.empty,
        },
      }) as unknown as ProviderInstance;

    const instancesList = [
      makeInstance(defaultId),
      makeInstance(poolAId, "claude:oauth-token:digest-a"),
      makeInstance(poolBId, "claude:oauth-token:digest-b"),
    ];
    const instanceRegistryLayer = Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) => Effect.succeed(instancesList.find((entry) => entry.instanceId === id)),
        listInstances: Effect.succeed(instancesList),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.die("unused"),
      }),
    );
    const providerRegistryLayer = ProviderRegistryMock.layer([...snapshots.values()]);
    const layerTest = DelegateLaunches.layer.pipe(
      Layer.provide(Layer.merge(instanceRegistryLayer, providerRegistryLayer)),
    );

    return Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const now = yield* DateTime.now;
      const shortResetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      const longResetAt = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
      const slot = { capacity: 4, release: Effect.void };

      // Exhaust seven_day_fable for 10 minutes on default; pool A, pool B, and default Opus stay clear.
      snapshots.set(
        defaultId,
        makeSnapshot(defaultId, initialIso, {
          email: "default@example.com",
          workspaceId: "org-default",
          fableResetAt: shortResetAt,
        }),
      );
      yield* launches.observe(
        defaultId,
        {
          id: TurnItemId.make("fable-short-limit"),
          providerThreadId,
          startedAt: now,
          status: "failed",
          updatedAt: now,
          failure: {
            class: "usage_limit",
            message: "Fable limit reached",
            code: null,
            retryable: false,
          },
        },
        {
          timedRetries: new Map(),
          model: fable,
          modelCooldown: { model: fable, resetAt: shortResetAt, windowId: "seven_day_fable" },
        },
      );

      assert.deepEqual(yield* launches.quotaBlocks, [[defaultId, fable]]);
      assert.deepEqual(yield* launches.quotaBlockDetails, [
        { instanceId: defaultId, model: fable, reason: "usage_limit", resetAt: shortResetAt },
      ]);
      assert.deepEqual(yield* launches.launchHoldFor(defaultId, fable), {
        reason: "usage_limit",
        resetAt: shortResetAt,
      });
      assert.isUndefined(yield* launches.launchHoldFor(defaultId, opus));
      assert.isUndefined(yield* launches.launchHoldFor(poolAId, fable));
      assert.isUndefined(yield* launches.launchHoldFor(poolBId, fable));

      const immediate = yield* Effect.all(
        [
          launches.acquire(poolAId, threadId, RunAttemptId.make("pool-a-fable"), slot, fable).pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
          ),
          launches.acquire(poolBId, threadId, RunAttemptId.make("pool-b-fable"), slot, fable).pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
          ),
          launches.acquire(defaultId, threadId, RunAttemptId.make("default-opus"), slot, opus).pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(immediate, [true, true, true]);

      const holdEvents = yield* Queue.unbounded<OrchestrationV2LaunchHold | undefined>();
      const shortHoldFiber = yield* launches
        .acquire(
          defaultId,
          threadId,
          RunAttemptId.make("default-fable-short"),
          {
            ...slot,
            onHoldChange: (hold) => Queue.offer(holdEvents, hold).pipe(Effect.asVoid),
          },
          fable,
        )
        .pipe(
          Effect.flatMap((a) => a.valid),
          Effect.scoped,
          Effect.forkScoped,
        );

      assert.deepEqual(yield* Queue.take(holdEvents), {
        reason: "usage_limit",
        resetAt: shortResetAt,
      });
      yield* TestClock.adjust("10 minutes");
      assert.isUndefined(yield* Queue.take(holdEvents));
      assert.isTrue(yield* Fiber.join(shortHoldFiber));

      // A hold longer than 15 minutes fails fast with DelegateLaunchQuotaHoldError.
      const later = yield* DateTime.now;
      snapshots.set(
        defaultId,
        makeSnapshot(defaultId, DateTime.formatIso(later), {
          email: "default@example.com",
          workspaceId: "org-default",
          fableResetAt: longResetAt,
        }),
      );
      yield* launches.observe(
        defaultId,
        {
          id: TurnItemId.make("fable-long-limit"),
          providerThreadId,
          startedAt: later,
          status: "failed",
          updatedAt: later,
          failure: {
            class: "usage_limit",
            message: "Weekly Fable limit reached",
            code: null,
            retryable: false,
          },
        },
        {
          timedRetries: new Map(),
          model: fable,
          modelCooldown: { model: fable, resetAt: longResetAt, windowId: "seven_day_fable" },
        },
      );
      const longExit = yield* launches
        .acquire(defaultId, threadId, RunAttemptId.make("default-fable-long"), slot, fable)
        .pipe(Effect.scoped, Effect.exit);
      assert.isTrue(Exit.isFailure(longExit));
      if (!Exit.isFailure(longExit)) return;
      const err = Cause.squash(longExit.cause);
      assert.isTrue(DelegateLaunches.isDelegateLaunchQuotaHoldError(err));
      if (DelegateLaunches.isDelegateLaunchQuotaHoldError(err)) {
        assert.equal(err.resetAt, longResetAt);
        assert.equal(err.model, fable);
      }

      // Pool A hitting an account usage limit without email/workspaceId holds only Pool A.
      yield* launches.observe(
        poolAId,
        {
          id: TurnItemId.make("pool-a-account-limit"),
          providerThreadId,
          startedAt: later,
          status: "failed",
          updatedAt: later,
          failure: {
            class: "usage_limit",
            message: "Usage limit reached",
            code: null,
            retryable: false,
            resetAt: longResetAt,
          },
        },
        { timedRetries: new Map(), model: fable },
      );
      const poolBStillFree = yield* launches
        .acquire(poolBId, threadId, RunAttemptId.make("pool-b-after-a"), slot, fable)
        .pipe(
          Effect.flatMap((a) => a.valid),
          Effect.scoped,
        );
      assert.isTrue(poolBStillFree);
      const poolAHeld = yield* launches
        .acquire(poolAId, threadId, RunAttemptId.make("pool-a-after-limit"), slot, fable)
        .pipe(Effect.scoped, Effect.exit);
      assert.isTrue(Exit.isFailure(poolAHeld));
      if (!Exit.isFailure(poolAHeld)) return;
      assert.isTrue(DelegateLaunches.isDelegateLaunchQuotaHoldError(Cause.squash(poolAHeld.cause)));
    }).pipe(Effect.provide(layerTest));
  },
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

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

it.effect("keeps requeueing a failed claim while the database is locked", () =>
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
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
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
