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
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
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
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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

const gatewayId = ProviderInstanceId.make("codex-t3");
const limitedModel = "codex/gpt-6.3-astra";
const otherModels = ["zcode/GLM-5.4", "capy/deepseek/deepseek-v4.1-flash-1214"];

const makeLimitedLaunches = Effect.fn("makeLimitedLaunches")(function* (
  auth: ServerProvider["auth"],
  owner: "t3" | "provider" = "provider",
) {
  const snapshot = yield* SubscriptionRef.make<ServerProvider>({
    instanceId: gatewayId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth,
    checkedAt: DateTime.formatIso(yield* DateTime.now),
    models: [limitedModel, ...otherModels].map((slug) => ({
      slug,
      name: slug,
      isCustom: true,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  });
  const instance = {
    instanceId: gatewayId,
    driverKind: ProviderDriverKind.make("codex"),
    auth: { credentialBinding: { owner, key: "shared" } },
    snapshot: { getSnapshot: SubscriptionRef.get(snapshot) },
  } as ProviderInstance;
  const layer = DelegateLaunches.layer.pipe(
    Layer.updateService(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
      ...empty,
      getInstance: () => Effect.succeed(instance),
      listInstances: Effect.succeed([instance]),
    })),
    Layer.updateService(ProviderRegistry.ProviderRegistry, (empty) => ({
      ...empty,
      getProviders: Effect.map(SubscriptionRef.get(snapshot), (provider) => [provider]),
      streamChanges: Stream.map(SubscriptionRef.changes(snapshot), (provider) => [provider]),
    })),
    Layer.provide(Layer.merge(ProviderInstanceRegistry.layerEmpty, ProviderRegistry.layerEmpty)),
  );
  const launches = Context.get(yield* Layer.build(layer), DelegateLaunches.DelegateLaunches);
  const failedAt = yield* DateTime.now;
  const refusal = {
    id: TurnItemId.make("quota"),
    providerThreadId,
    startedAt: failedAt,
    updatedAt: failedAt,
    status: "failed",
    failure: {
      class: "usage_limit",
      code: "usageLimitExceeded",
      message: "Usage limit reached",
      retryable: false,
      resetAt: DateTime.formatIso(DateTime.add(failedAt, { hours: 1 })),
    },
  } as const;
  yield* launches.observe(gatewayId, refusal, { model: limitedModel, timedRetries: new Map() });
  yield* TestClock.adjust(1);
  const slot = { capacity: 1, release: Effect.void };
  const start = (model: string) =>
    launches.acquire(gatewayId, threadId, RunAttemptId.make(model), slot, model).pipe(
      Effect.flatMap(({ valid }) => valid),
      Effect.scoped,
    );
  const succeed = (model: string, startedAt: number) =>
    launches.finish(RunAttemptId.make("foreground"), true, {
      instanceId: gatewayId,
      model,
      startedAt,
    });
  return {
    launches,
    snapshot,
    start,
    succeed,
    refusal,
    failedAt: DateTime.toEpochMillis(failedAt),
  };
});

it.effect.each([
  { auth: { type: "customEndpoint" }, owner: "t3" },
  { auth: { endpoint: "https://gateway.test" }, owner: "provider" },
] as const)(
  "isolates gateway upstreams and wakes queued delegates on a newer success (%o)",
  ({ auth, owner }) =>
    Effect.gen(function* () {
      const { launches, start, succeed, failedAt } = yield* makeLimitedLaunches(
        {
          status: "authenticated",
          ...auth,
        },
        owner,
      );
      assert.deepEqual(yield* launches.quotaBlocks, [[gatewayId, limitedModel]]);
      const waiting = yield* start("codex/another-model").pipe(Effect.forkScoped);
      for (const model of otherModels) assert.isTrue(yield* start(model));
      yield* succeed("zcode/GLM-5.4", failedAt + 1);
      yield* succeed(limitedModel, failedAt);
      yield* TestClock.adjust(1);
      assert.isUndefined(waiting.pollUnsafe());
      yield* succeed(limitedModel, failedAt + 1);
      assert.deepEqual(yield* launches.quotaBlocks, []);
      assert.isTrue(yield* Fiber.join(waiting));
    }),
);

it.effect("a confirmed gateway limit holds every upstream until its own reset", () =>
  Effect.gen(function* () {
    const { launches, snapshot, start, succeed, refusal } = yield* makeLimitedLaunches({
      status: "authenticated",
      type: "customEndpoint",
    });
    const now = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(now);
    const weekly = (hours: number) => [
      {
        id: "weekly",
        kind: "weekly" as const,
        label: "Weekly",
        usedPercent: 100,
        resetsAt: DateTime.formatIso(DateTime.add(now, { hours })),
      },
    ];
    yield* SubscriptionRef.update(snapshot, (provider) => ({
      ...provider,
      checkedAt,
      usageLimits: { checkedAt, windows: weekly(2) },
    }));
    yield* TestClock.adjust(1);
    // A tick from a running turn is not a full check, so it cannot extend the limit.
    const tickedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(snapshot, (provider) => ({
      ...provider,
      usageLimits: applyUsageLimitsUpdate({
        previous: provider.usageLimits,
        update: { windows: weekly(48) },
        checkedAt: tickedAt,
      }),
    }));
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* launches.quotaBlocks, [[gatewayId, null]]);
    const refusedAt = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(refusedAt, { days: 6 }));
    yield* launches.observe(
      gatewayId,
      {
        ...refusal,
        startedAt: refusedAt,
        updatedAt: refusedAt,
        failure: { ...refusal.failure, resetAt },
      },
      { model: limitedModel, timedRetries: new Map() },
    );
    const waiting = yield* Effect.forEach([limitedModel, ...otherModels], (model) =>
      start(model).pipe(Effect.forkScoped),
    );
    yield* succeed(limitedModel, DateTime.toEpochMillis(refusedAt) + 1);
    yield* TestClock.adjust("1 hour");
    assert.deepEqual(yield* launches.quotaBlocks, [[gatewayId, null]]);
    for (const fiber of waiting) assert.isUndefined(fiber.pollUnsafe());
    // The success disproved the six-day refusal, so only the confirmed reset is left.
    yield* TestClock.adjust("1 hour");
    for (const fiber of waiting) assert.isTrue(yield* Fiber.join(fiber));

    const opus = "claude-opus-4-6";
    const at = yield* DateTime.now;
    const opusResetAt = DateTime.formatIso(DateTime.add(at, { hours: 1 }));
    yield* launches.observe(
      gatewayId,
      { ...refusal, startedAt: at, updatedAt: at },
      {
        model: opus,
        timedRetries: new Map(),
        modelCooldown: { model: opus, resetAt: opusResetAt, windowId: "seven_day_opus" },
      },
    );
    const waitingOpus = yield* start(opus).pipe(Effect.forkScoped);
    yield* TestClock.adjust(1);
    const confirmedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(snapshot, (provider) => ({
      ...provider,
      checkedAt: confirmedAt,
      usageLimits: {
        checkedAt: confirmedAt,
        windows: [
          {
            id: "seven_day_opus",
            kind: "weekly" as const,
            label: "Weekly Opus",
            usedPercent: 100,
            resetsAt: opusResetAt,
          },
        ],
      },
    }));
    yield* TestClock.adjust(Duration.subtract(Duration.hours(1), Duration.millis(2)));
    assert.isUndefined(waitingOpus.pollUnsafe());
    yield* TestClock.adjust(1);
    assert.isDefined(waitingOpus.pollUnsafe());
    assert.isTrue(yield* Fiber.join(waitingOpus));
  }),
);

it.effect("a newer success lifts a gateway's model limit for that model only", () =>
  Effect.gen(function* () {
    const { launches, start, succeed, refusal, failedAt } = yield* makeLimitedLaunches({
      status: "authenticated",
      type: "customEndpoint",
    });
    yield* succeed(limitedModel, failedAt + 1);
    const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 3 }));
    const refuse = Effect.gen(function* () {
      const at = yield* DateTime.now;
      yield* launches.observe(
        gatewayId,
        { ...refusal, startedAt: at, updatedAt: at },
        {
          model: limitedModel,
          timedRetries: new Map(),
          modelCooldown: { model: limitedModel, resetAt },
        },
      );
    });
    yield* refuse;
    yield* TestClock.adjust(10);
    const refusedAt = yield* DateTime.now;
    yield* refuse;
    yield* succeed(limitedModel, DateTime.toEpochMillis(refusedAt) - 1);
    const waiting = yield* start(limitedModel).pipe(Effect.forkScoped);
    yield* succeed("codex/another-model", DateTime.toEpochMillis(refusedAt) + 1);
    yield* TestClock.adjust("1 minute");
    assert.isUndefined(waiting.pollUnsafe());
    yield* succeed(limitedModel, DateTime.toEpochMillis(refusedAt) + 1);
    yield* TestClock.adjust("1 minute");
    assert.isTrue(yield* Fiber.join(waiting));
  }),
);

it.effect("ordinary accounts share limits across model prefixes even after a success", () =>
  Effect.gen(function* () {
    const { launches, start, succeed, failedAt } = yield* makeLimitedLaunches(
      {
        status: "authenticated",
        type: "chatgpt",
        email: "user@example.test",
      },
      "provider",
    );
    const waiting = yield* start("zcode/GLM-5.4").pipe(Effect.forkScoped);
    yield* succeed(limitedModel, failedAt + 1);
    yield* TestClock.adjust(1);
    assert.deepEqual(yield* launches.quotaBlocks, [[gatewayId, null]]);
    assert.isUndefined(waiting.pollUnsafe());
    yield* TestClock.adjust("1 hour");
    assert.isTrue(yield* Fiber.join(waiting));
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
