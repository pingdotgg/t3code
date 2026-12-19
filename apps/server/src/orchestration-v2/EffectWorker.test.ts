import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
  "an Antigravity third-party quota cooldown blocks 3p subagents without stalling Gemini subagents",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity");
      const nowMs = Date.parse("2026-12-18T00:20:17.000Z");
      const resetAt = "2026-12-20T13:49:56.000Z";
      yield* TestClock.setTime(nowMs);

      const makeProvider = (
        checkedAt: string,
        threePWeeklyPercent: number | null,
        options?: {
          readonly defaultSlug?: "gemini-4-neon" | "claude-sonnet-5-5";
          readonly geminiWeeklyPercent?: number;
        },
      ): ServerProvider => {
        const defaultSlug = options?.defaultSlug ?? "gemini-4-neon";
        const geminiWeeklyPercent = options?.geminiWeeklyPercent ?? 24;
        return {
          instanceId,
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          version: "1.5.25",
          status: "ready",
          auth: { status: "authenticated", email: "user@example.com" },
          checkedAt,
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              ...(defaultSlug === "gemini-4-neon" ? { aliases: ["antigravity-default"] } : {}),
              capabilities: null,
            },
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "claude-sonnet-5-5",
              name: "Claude Sonnet 5.5",
              isCustom: false,
              ...(defaultSlug === "claude-sonnet-5-5" ? { aliases: ["antigravity-default"] } : {}),
              capabilities: null,
            },
            {
              slug: "gpt-5.4",
              name: "GPT-5.4",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
          ...(threePWeeklyPercent === null
            ? {}
            : {
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: geminiWeeklyPercent,
                      ...(geminiWeeklyPercent >= 100 ? { resetsAt: resetAt } : {}),
                    },
                    { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 6 },
                    // 3p-5h sits before 3p-weekly at 0% (disabled) while 3p-weekly is at 100%.
                    {
                      id: "3p-5h",
                      kind: "session",
                      label: "Claude and GPT session",
                      usedPercent: 0,
                    },
                    {
                      id: "3p-weekly",
                      kind: "weekly",
                      label: "Claude and GPT weekly",
                      usedPercent: threePWeeklyPercent,
                      resetsAt: resetAt,
                    },
                  ],
                },
              }),
        };
      };

      // Start with no usageLimits probe (reproduces unavailable/denied usage probes).
      const snapshotRef = yield* SubscriptionRef.make<ServerProvider>(
        makeProvider("2026-12-18T00:00:00.000Z", null),
      );
      const instanceRegistry = ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        listInstances: Effect.succeed([
          {
            instanceId,
            driverKind: ProviderDriverKind.make("antigravity"),
            snapshot: {
              getSnapshot: SubscriptionRef.get(snapshotRef),
              isAwaitingFirstCheck: Effect.succeed(false),
            },
          } as never,
        ]),
        getInstance: (id: ProviderInstanceId) =>
          Effect.succeed(
            id === instanceId
              ? ({
                  instanceId,
                  driverKind: ProviderDriverKind.make("antigravity"),
                  snapshot: {
                    getSnapshot: SubscriptionRef.get(snapshotRef),
                    isAwaitingFirstCheck: Effect.succeed(false),
                  },
                } as never)
              : undefined,
          ),
      } as never);
      const providerRegistry = ProviderRegistry.ProviderRegistry.of({
        getProviders: SubscriptionRef.get(snapshotRef).pipe(Effect.map((p) => [p])),
        streamChanges: SubscriptionRef.changes(snapshotRef).pipe(Stream.map((p) => [p])),
      } as never);

      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const slot = { capacity: 4, release: Effect.void };

        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("agy-3p-limit"),
            providerThreadId,
            startedAt: DateTime.makeUnsafe(nowMs),
            updatedAt: DateTime.makeUnsafe(nowMs),
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "You have reached your Antigravity quota for this period.",
              retryable: true,
              resetAt,
            },
          },
          {
            timedRetries: new Map(),
            model: "claude-opus-5-5",
            modelCooldown: { model: "claude-opus-5-5", resetAt, windowId: "3p-" },
          },
        );

        // Gemini subagents (and the default Gemini alias) launch immediately.
        const geminiStarted = yield* launches
          .acquire(instanceId, threadId, RunAttemptId.make("gemini-1"), slot, "gemini-4-neon")
          .pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
          );
        assert.isTrue(geminiStarted);
        const defaultStarted = yield* launches
          .acquire(
            instanceId,
            threadId,
            RunAttemptId.make("default-1"),
            slot,
            "antigravity-default",
          )
          .pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
          );
        assert.isTrue(defaultStarted);

        // Other 3p models (Sonnet, GPT) are blocked immediately even before any usage probe arrives.
        const sonnetFiber = yield* launches
          .acquire(instanceId, threadId, RunAttemptId.make("sonnet-1"), slot, "claude-sonnet-5-5")
          .pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
            Effect.forkScoped,
          );
        const gptFiber = yield* launches
          .acquire(instanceId, threadId, RunAttemptId.make("gpt-1"), slot, "gpt-5.4")
          .pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
            Effect.forkScoped,
          );
        yield* TestClock.adjust("5 seconds");
        assert.isUndefined(sonnetFiber.pollUnsafe());
        assert.isUndefined(gptFiber.pollUnsafe());

        // A fresh usage probe where 3p-5h (0%) precedes 3p-weekly (100%) keeps 3p held.
        yield* SubscriptionRef.set(snapshotRef, makeProvider("2026-12-18T00:25:00.000Z", 100));
        yield* TestClock.adjust("5 seconds");
        assert.isUndefined(sonnetFiber.pollUnsafe());
        assert.isUndefined(gptFiber.pollUnsafe());

        const blocks = yield* launches.quotaBlocks;
        assert.deepEqual(blocks.map(([, model]) => model).toSorted(), [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-5.4",
        ]);

        // Once 3p-weekly refills below 100%, the 3p hold clears and waiting 3p subagents proceed.
        yield* SubscriptionRef.set(snapshotRef, makeProvider("2026-12-18T00:30:00.000Z", 40));
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* Fiber.join(sonnetFiber));
        assert.isTrue(yield* Fiber.join(gptFiber));

        // On an unbound Antigravity instance, a Gemini pool cooldown also blocks antigravity-default.
        const geminiLimitAt = Date.parse("2026-12-18T00:31:00.000Z");
        yield* TestClock.setTime(geminiLimitAt);
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("agy-gemini-limit"),
            providerThreadId,
            startedAt: DateTime.makeUnsafe(geminiLimitAt),
            updatedAt: DateTime.makeUnsafe(geminiLimitAt),
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "You have reached your Antigravity quota for this period.",
              retryable: true,
              resetAt,
            },
          },
          {
            timedRetries: new Map(),
            model: "gemini-4-neon",
            modelCooldown: { model: "gemini-4-neon", resetAt, windowId: "gemini-" },
          },
        );
        assert.deepEqual((yield* launches.quotaBlocks).map(([, model]) => model).toSorted(), [
          "antigravity-default",
          "gemini-4-neon",
        ]);
        const blockedDefault = yield* launches
          .acquire(
            instanceId,
            threadId,
            RunAttemptId.make("default-2"),
            slot,
            "antigravity-default",
          )
          .pipe(
            Effect.flatMap((a) => a.valid),
            Effect.scoped,
            Effect.forkScoped,
          );
        yield* TestClock.adjust("5 seconds");
        assert.isUndefined(blockedDefault.pollUnsafe());

        // While Gemini remains at 100%, repointing antigravity-default to a healthy pool unblocks the waiter.
        yield* SubscriptionRef.set(
          snapshotRef,
          makeProvider("2026-12-18T00:35:00.000Z", 40, {
            defaultSlug: "claude-sonnet-5-5",
            geminiWeeklyPercent: 100,
          }),
        );
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* Fiber.join(blockedDefault));
        assert.deepEqual((yield* launches.quotaBlocks).map(([, model]) => model).toSorted(), [
          "gemini-4-neon",
        ]);
      }).pipe(
        Effect.provide(
          DelegateLaunches.layer.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, instanceRegistry),
                Layer.succeed(ProviderRegistry.ProviderRegistry, providerRegistry),
              ),
            ),
          ),
        ),
      );
    }),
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
