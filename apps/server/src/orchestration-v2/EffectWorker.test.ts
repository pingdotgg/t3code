import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  type ServerProviderUsageWindow,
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

function makeAntigravityLaunchEnv(initialWindows: ReadonlyArray<ServerProviderUsageWindow> = []) {
  const instanceId = ProviderInstanceId.make("antigravity");
  const driver = ProviderDriverKind.make("antigravity");
  const makeSnapshot = (
    checkedAt: string,
    windows: ReadonlyArray<ServerProviderUsageWindow>,
  ): ServerProvider => ({
    instanceId,
    driver,
    status: "ready",
    enabled: true,
    installed: true,
    version: null,
    auth: { status: "authenticated", email: "user@example.com", profileId: "regular-ag" },
    checkedAt,
    models: [
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      {
        slug: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        isCustom: false,
        aliases: ["antigravity-default"],
        capabilities: null,
      },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      {
        slug: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        isCustom: false,
        capabilities: null,
      },
      { slug: "gpt-6.3-astra", name: "GPT 6.3 Astra", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    ...(windows.length === 0 ? {} : { usageLimits: { checkedAt, windows } }),
  });

  return Effect.gen(function* () {
    const initialCheckedAt = DateTime.formatIso(yield* DateTime.now);
    const currentSnapshot = yield* Ref.make(makeSnapshot(initialCheckedAt, initialWindows));
    const changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const instance = {
      instanceId,
      driverKind: driver,
      enabled: true,
      snapshot: {
        getSnapshot: Ref.get(currentSnapshot),
        isAwaitingFirstCheck: Effect.succeed(false),
      },
    } as unknown as import("@t3tools/provider-core/server/driver").ProviderInstance;

    const instancesLayer = Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
        listInstances: Effect.succeed([instance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded<void>()),
      }),
    );
    const providersLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Ref.get(currentSnapshot).pipe(Effect.map((snapshot) => [snapshot])),
      streamChanges: Stream.fromPubSub(changes),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
    const layer = DelegateLaunches.layer.pipe(
      Layer.provide(Layer.merge(instancesLayer, providersLayer)),
    );
    const publishUsage = (windows: ReadonlyArray<ServerProviderUsageWindow>) =>
      Effect.gen(function* () {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const snapshot = makeSnapshot(checkedAt, windows);
        yield* Ref.set(currentSnapshot, snapshot);
        yield* PubSub.publish(changes, [snapshot]);
        yield* Effect.yieldNow;
      });
    return { instanceId, layer, publishUsage };
  });
}

it.effect(
  "an Antigravity third-party quota limit cools down third-party models without holding delegated Gemini runs",
  () =>
    Effect.gen(function* () {
      const { instanceId, layer } = yield* makeAntigravityLaunchEnv();
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 4, minutes: 40 }));
        const slot = { capacity: 4, release: Effect.void };

        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("ag-3p-limit"),
            providerThreadId,
            startedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "You have reached your Antigravity third-party model quota for this period.",
              retryable: true,
              resetAt,
            },
            updatedAt: now,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "claude-opus-5-5",
            modelCooldown: {
              model: "claude-opus-5-5",
              resetAt,
              windowId: "3p-5h",
            },
          },
        );

        // Only third-party models are marked blocked; Gemini models and the account itself stay open.
        const blocks = yield* launches.quotaBlocks;
        assert.deepEqual(blocks.map(([, model]) => model).toSorted(), [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-6.3-astra",
        ]);

        // Delegated Gemini runs (direct slug and default alias) acquire immediately without stalling.
        for (const [index, model] of ["gemini-4-neon", "antigravity-default"].entries()) {
          const admitted = yield* launches
            .acquire(instanceId, threadId, RunAttemptId.make(`gemini-${index}`), slot, model)
            .pipe(
              Effect.flatMap((admission) => admission.valid),
              Effect.scoped,
            );
          assert.isTrue(admitted);
        }

        // A delegated third-party model on the same account stays held past the 10-minute stall window.
        const startedThirdParty: string[] = [];
        const thirdPartyJob = yield* Effect.gen(function* () {
          const attempt = RunAttemptId.make("claude-sonnet-blocked");
          const { valid } = yield* launches.acquire(
            instanceId,
            threadId,
            attempt,
            slot,
            "claude-sonnet-5-5",
          );
          assert.isTrue(yield* valid);
          startedThirdParty.push("claude-sonnet-5-5");
          yield* launches.finish(attempt, true);
        }).pipe(Effect.scoped, Effect.forkScoped);

        yield* TestClock.adjust("15 minutes");
        assert.deepEqual(startedThirdParty, []);

        // Once the 3p-5h cooldown resets, the held third-party run wakes and starts.
        yield* TestClock.adjust("265 minutes");
        yield* Fiber.join(thirdPartyJob);
        assert.deepEqual(startedThirdParty, ["claude-sonnet-5-5"]);
        assert.deepEqual(yield* launches.quotaBlocks, []);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "a generic Antigravity third-party cooldown clears when a confirmed usage snapshot shows the 3p pool refilled",
  () =>
    Effect.gen(function* () {
      const { instanceId, layer, publishUsage } = yield* makeAntigravityLaunchEnv();
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 146 }));
        const slot = { capacity: 4, release: Effect.void };

        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("ag-3p-generic"),
            providerThreadId,
            startedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "You have reached your Antigravity third-party model quota for this period.",
              retryable: true,
              resetAt,
            },
            updatedAt: now,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "claude-opus-5-5",
            modelCooldown: {
              model: "claude-opus-5-5",
              resetAt,
              windowId: "3p-quota",
            },
          },
        );

        // Gemini starts immediately while Claude Opus stays parked on the generic 3p-quota hold.
        const geminiOk = yield* launches
          .acquire(instanceId, threadId, RunAttemptId.make("gemini-now"), slot, "gemini-4-neon")
          .pipe(
            Effect.flatMap((admission) => admission.valid),
            Effect.scoped,
          );
        assert.isTrue(geminiOk);

        const resumed: string[] = [];
        const parked = yield* Effect.gen(function* () {
          const attempt = RunAttemptId.make("opus-parked");
          const { valid } = yield* launches.acquire(
            instanceId,
            threadId,
            attempt,
            slot,
            "claude-opus-5-5",
          );
          assert.isTrue(yield* valid);
          resumed.push("claude-opus-5-5");
          yield* launches.finish(attempt, true);
        }).pipe(Effect.scoped, Effect.forkScoped);

        yield* TestClock.adjust("1 minute");
        assert.deepEqual(resumed, []);

        // A confirmed snapshot showing only Gemini windows does not clear the 3p hold.
        yield* publishUsage([
          { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
        ]);
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(resumed, []);

        // A confirmed snapshot showing both 3p windows refilled releases the hold early.
        yield* publishUsage([
          { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
          { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 5 },
          { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 15 },
        ]);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(parked);
        assert.deepEqual(resumed, ["claude-opus-5-5"]);
        assert.deepEqual(yield* launches.quotaBlocks, []);

        // A confirmed snapshot with only 3p exhausted narrows a restored hold off Gemini.
        const later = yield* DateTime.now;
        const futureReset = DateTime.formatIso(DateTime.add(later, { hours: 3 }));
        yield* launches.observe(instanceId, {
          resetAt: futureReset,
          model: "claude-opus-5-5",
          updatedAt: later,
        });
        yield* TestClock.adjust("1 second");
        yield* publishUsage([
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 100,
            resetsAt: futureReset,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 20,
          },
        ]);
        yield* TestClock.adjust("1 second");
        assert.deepEqual((yield* launches.quotaBlocks).map(([, model]) => model).toSorted(), [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-6.3-astra",
        ]);
        const geminiAfterNarrow = yield* launches
          .acquire(
            instanceId,
            threadId,
            RunAttemptId.make("gemini-after-narrow"),
            slot,
            "gemini-4-neon",
          )
          .pipe(
            Effect.flatMap((admission) => admission.valid),
            Effect.scoped,
          );
        assert.isTrue(geminiAfterNarrow);

        // An undated exhausted pool window preserves the longer existing hold deadline.
        yield* publishUsage([
          { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
          { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 5 },
          { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 10 },
        ]);
        yield* TestClock.adjust("1 second");
        const undatedAt = yield* DateTime.now;
        const longReset = DateTime.formatIso(DateTime.add(undatedAt, { hours: 10 }));
        const shortReset = DateTime.formatIso(DateTime.add(undatedAt, { hours: 1 }));
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("ag-3p-long"),
            providerThreadId,
            startedAt: undatedAt,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "You have reached your Antigravity third-party model quota for this period.",
              retryable: true,
              resetAt: longReset,
            },
            updatedAt: undatedAt,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "claude-opus-5-5",
            modelCooldown: { model: "claude-opus-5-5", resetAt: longReset, windowId: "3p-quota" },
          },
        );
        yield* TestClock.adjust("1 second");
        yield* publishUsage([
          { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
          { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 100 },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude and GPT weekly",
            usedPercent: 100,
            resetsAt: shortReset,
          },
        ]);
        yield* TestClock.adjust("2 hours");
        assert.deepEqual((yield* launches.quotaBlocks).map(([, model]) => model).toSorted(), [
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "gpt-6.3-astra",
        ]);

        // Clear via refill, then verify undated 3p rejections still apply pool-scoped backoff without blocking Gemini.
        yield* publishUsage([
          { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
          { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0 },
          { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 0 },
        ]);
        yield* TestClock.adjust("1 second");
        const noResetAt = yield* DateTime.now;
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("ag-3p-undated"),
            providerThreadId,
            startedAt: noResetAt,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "Weekly third-party usage limit reached. Switch to Gemini models.",
              retryable: true,
            },
            updatedAt: noResetAt,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "claude-opus-5-5",
            modelCooldown: { model: "claude-opus-5-5", resetAt: null, windowId: "3p-weekly" },
          },
        );
        const geminiDuringUndated = yield* launches
          .acquire(
            instanceId,
            threadId,
            RunAttemptId.make("gemini-during-undated"),
            slot,
            "gemini-4-neon",
          )
          .pipe(
            Effect.flatMap((admission) => admission.valid),
            Effect.scoped,
          );
        assert.isTrue(geminiDuringUndated);
        const undated3pStarted: string[] = [];
        const undated3pJob = yield* Effect.gen(function* () {
          const attempt = RunAttemptId.make("opus-undated-backoff");
          const { valid } = yield* launches.acquire(
            instanceId,
            threadId,
            attempt,
            slot,
            "claude-opus-5-5",
          );
          assert.isTrue(yield* valid);
          undated3pStarted.push("claude-opus-5-5");
          yield* launches.finish(attempt, true);
        }).pipe(Effect.scoped, Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(undated3pStarted, []);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(undated3pJob);
        assert.deepEqual(undated3pStarted, ["claude-opus-5-5"]);

        // An alias resolves via the instance snapshot even when the instance has no credentialBinding.
        const geminiLimitAt = yield* DateTime.now;
        const geminiReset = DateTime.formatIso(DateTime.add(geminiLimitAt, { hours: 2 }));
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("ag-gemini-limit"),
            providerThreadId,
            startedAt: geminiLimitAt,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "Gemini quota reached.",
              retryable: true,
              resetAt: geminiReset,
            },
            updatedAt: geminiLimitAt,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "gemini-4-carbon",
            modelCooldown: {
              model: "gemini-4-carbon",
              resetAt: geminiReset,
              windowId: "gemini-5h",
            },
          },
        );
        const aliasStarted: string[] = [];
        const aliasJob = yield* Effect.gen(function* () {
          const attempt = RunAttemptId.make("alias-gemini-blocked");
          const { valid } = yield* launches.acquire(
            instanceId,
            threadId,
            attempt,
            slot,
            "antigravity-default",
          );
          assert.isTrue(yield* valid);
          aliasStarted.push("antigravity-default");
          yield* launches.finish(attempt, true);
        }).pipe(Effect.scoped, Effect.forkScoped);
        yield* TestClock.adjust("5 minutes");
        assert.deepEqual(aliasStarted, []);
        yield* TestClock.adjust("120 minutes");
        yield* Fiber.join(aliasJob);
        assert.deepEqual(aliasStarted, ["antigravity-default"]);
      }).pipe(Effect.provide(layer));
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
