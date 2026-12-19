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
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  ThreadId,
  TurnItemId,
  type TurnTokenUsage,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  VcsProcessExitError,
} from "@t3tools/contracts";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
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

const modelUsage: TurnTokenUsage = {
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  inputTokens: 10,
  outputTokens: 5,
};

const usageWindow = (id: "session" | "weekly", usedPercent: number, resetsAt: DateTime.Utc) =>
  ({ id, kind: id, label: id, usedPercent, resetsAt: DateTime.formatIso(resetsAt) }) as const;

// One Codex instance whose usage snapshots the test publishes.
const usageLimitHarness = Effect.fn(function* (auth: ServerProvider["auth"]) {
  const instanceId = ProviderInstanceId.make("codex");
  const changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
  const snapshots = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
  const hubChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
  const settle = TestClock.adjust("5 seconds");
  const publish = Effect.fn(function* (
    usageLimits?: (
      checkedAt: string,
      previous: ServerProviderUsageLimits | undefined,
    ) => ServerProviderUsageLimits | undefined,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const usage = usageLimits?.(checkedAt, (yield* Ref.get(snapshots))[0]?.usageLimits);
    const snapshot = [
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth,
        checkedAt,
        // A delegate can ask for "gpt-a" while the provider reports the slug it ran.
        models: [
          {
            slug: "gpt-a-full",
            name: "A",
            aliases: ["gpt-a"],
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
        ...(usage && { usageLimits: usage }),
      },
    ] satisfies ReadonlyArray<ServerProvider>;
    yield* Ref.set(snapshots, snapshot);
    yield* PubSub.publish(changes, snapshot);
    yield* settle;
  });
  const context = yield* Layer.build(
    DelegateLaunches.layer.pipe(
      Layer.provide(ProviderInstanceRegistry.layerEmpty),
      Layer.provide(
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
      Layer.provide(
        Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.gen(function* () {
            return {
              ...(yield* ProviderRegistry.ProviderRegistry),
              getProviders: Ref.get(snapshots),
              streamChanges: Stream.fromPubSub(changes),
            };
          }),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
      ),
    ),
  );
  const launches = Context.get(context, DelegateLaunches.DelegateLaunches);
  yield* publish();
  return {
    report: (...windows: ReadonlyArray<ServerProviderUsageWindow>) =>
      publish((checkedAt) => ({ checkedAt, windows })),
    // A streamed rate-limit update, which cannot confirm a limit by itself.
    update: (...windows: ReadonlyArray<ServerProviderUsageWindow>) =>
      publish((checkedAt, previous) =>
        applyUsageLimitsUpdate({ previous, update: { windows }, checkedAt }),
      ),
    // The hub at the instance's endpoint reads its accounts: the models each serves and how spent it is.
    hub: Effect.fn(function* (...accounts: ReadonlyArray<readonly [model: string, used: number]>) {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      yield* PubSub.publish(hubChanges, [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "hub",
          ...(auth.endpoint && { origin: auth.endpoint }),
          checkedAt,
          accounts: accounts.map(([model, used]) => ({
            id: model,
            driver: ProviderDriverKind.make("codex"),
            models: [model],
            usageLimits: {
              checkedAt,
              windows: [usageWindow("weekly", used, DateTime.add(now, { days: 1 }))],
            },
          })),
        },
      ]);
      yield* settle;
    }),
    /** With `hubResetAt`, the provider named no reset and the hub estimated one for the model. */
    limitHit: Effect.fn(function* (
      model: string,
      resetAt: DateTime.Utc | null,
      hubResetAt?: DateTime.Utc,
    ) {
      const failedAt = yield* DateTime.now;
      yield* launches.observe(
        instanceId,
        {
          id: TurnItemId.make(`usage-limit-${DateTime.toEpochMillis(failedAt)}`),
          providerThreadId,
          startedAt: failedAt,
          updatedAt: failedAt,
          status: "failed",
          failure: {
            class: "usage_limit",
            code: "usageLimitExceeded",
            message: "You've hit your usage limit.",
            retryable: false,
            ...(resetAt && { resetAt: DateTime.formatIso(resetAt) }),
          },
        },
        {
          timedRetries: new Map(),
          model,
          ...(hubResetAt && {
            modelCooldown: { model, resetAt: DateTime.formatIso(hubResetAt), fromHub: true },
          }),
        },
      );
      yield* settle;
      return failedAt;
    }),
    delegate: (model: string) =>
      launches
        .acquire(
          instanceId,
          threadId,
          RunAttemptId.make(`delegate-${model}`),
          { capacity: 1, release: Effect.void },
          model,
        )
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
          Effect.forkScoped,
        ),
    /** `ranOn` is the model the provider reports, when it rerouted the turn. */
    foreground: (
      model: string,
      startedAt: DateTime.Utc,
      turnTokenUsage = modelUsage,
      ranOn?: string,
    ) =>
      launches
        .finish(RunAttemptId.make("foreground"), true, {
          instanceId,
          model,
          turn: { startedAt, turnTokenUsage, ...(ranOn && { model: ranOn }) },
        })
        .pipe(Effect.andThen(settle)),
  };
});

it.effect(
  "a foreground success on a pooled endpoint narrows a failed turn's quota hold to its model",
  () =>
    Effect.gen(function* () {
      const codex = yield* usageLimitHarness({
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://hub.test",
      });
      const failedAt = yield* codex.limitHit(
        "gpt-a",
        DateTime.add(yield* DateTime.now, { hours: 1 }),
      );
      const a = yield* codex.delegate("gpt-a");
      const b = yield* codex.delegate("gpt-b");
      yield* codex.foreground("gpt-b", failedAt);
      yield* codex.foreground("gpt-b", yield* DateTime.now, {
        ...modelUsage,
        outputTokens: 0,
        localCommand: true,
      });
      assert.isUndefined(b.pollUnsafe());
      yield* codex.foreground("gpt-b", yield* DateTime.now);
      assert.isTrue(yield* Fiber.join(b));
      assert.isUndefined(a.pollUnsafe());
      yield* codex.foreground("gpt-a", yield* DateTime.now);
      assert.isTrue(yield* Fiber.join(a));
    }),
);

it.effect(
  "only the failed model's success releases a quota hold where usage is readable, and never a reported one",
  () =>
    Effect.gen(function* () {
      const codex = yield* usageLimitHarness({ status: "authenticated" });
      const session = DateTime.add(yield* DateTime.now, { hours: 2 });
      const weekly = DateTime.add(yield* DateTime.now, { days: 3 });
      yield* codex.report(usageWindow("session", 20, session), usageWindow("weekly", 80, weekly));
      yield* codex.limitHit("gpt-main", weekly);
      yield* codex.update(usageWindow("weekly", 100, weekly));
      const unreported = yield* codex.delegate("gpt-main");
      // Spark has its own allowance, so its success says nothing about the main model.
      yield* codex.foreground("gpt-spark", yield* DateTime.now);
      yield* codex.foreground("gpt-main", yield* DateTime.now, modelUsage, "gpt-spark");
      assert.isUndefined(unreported.pollUnsafe());
      yield* codex.foreground("gpt-main", yield* DateTime.now);
      assert.isTrue(yield* Fiber.join(unreported));

      yield* codex.limitHit("gpt-main", weekly);
      yield* codex.report(usageWindow("session", 20, session), usageWindow("weekly", 100, weekly));
      const reported = yield* codex.delegate("gpt-main");
      yield* codex.foreground("gpt-main", yield* DateTime.now);
      assert.isUndefined(reported.pollUnsafe());
      yield* codex.report(usageWindow("session", 20, session), usageWindow("weekly", 0, weekly));
      assert.isTrue(yield* Fiber.join(reported));
    }),
);

it.effect("a hub refill on the failed model's route releases a failed turn's quota hold", () =>
  Effect.gen(function* () {
    const codex = yield* usageLimitHarness({
      status: "authenticated",
      type: "customEndpoint",
      endpoint: "http://hub.test",
    });
    yield* codex.limitHit("gpt-a", DateTime.add(yield* DateTime.now, { hours: 2 }));
    yield* codex.limitHit("gpt-b", DateTime.add(yield* DateTime.now, { hours: 1 }));
    const refilled = yield* codex.delegate("gpt-a");
    const spent = yield* codex.delegate("gpt-b");
    yield* codex.hub(["gpt-a", 100], ["gpt-b", 100], ["gpt-c", 0]);
    assert.isUndefined(refilled.pollUnsafe());
    // Each failed model keeps its own deadline when another one's route refills.
    yield* codex.hub(["gpt-a", 0], ["gpt-b", 100]);
    assert.isTrue(yield* Fiber.join(refilled));
    assert.isUndefined(spent.pollUnsafe());
    yield* codex.hub(["gpt-a", 0], ["gpt-b", 0]);
    assert.isTrue(yield* Fiber.join(spent));

    // The provider named no reset, so the hub estimated the model's from its spent accounts.
    yield* codex.limitHit("gpt-a", null, DateTime.add(yield* DateTime.now, { days: 1 }));
    const served = yield* codex.delegate("gpt-a");
    yield* codex.foreground("gpt-b", yield* DateTime.now);
    assert.isUndefined(served.pollUnsafe());
    yield* codex.foreground("gpt-a", yield* DateTime.now, modelUsage, "gpt-a-full");
    assert.isTrue(yield* Fiber.join(served));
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
