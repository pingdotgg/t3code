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

it.effect(
  "an Antigravity third-party quota limit holds 3p delegates without stalling Gemini and reconciles multi-window 3p pools",
  () =>
    Effect.gen(function* () {
      const instance = ProviderInstanceId.make("antigravity");
      const baseProvider = (
        checkedAt: string,
        windows: ReadonlyArray<{
          readonly id: string;
          readonly kind: "session" | "weekly";
          readonly label: string;
          readonly usedPercent: number;
          readonly resetsAt?: string;
        }>,
        defaultTarget: "gemini-4-neon" | "claude-opus-5-5" = "gemini-4-neon",
      ): ServerProvider => ({
        instanceId: instance,
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        installed: true,
        version: "1.6.1",
        status: "ready",
        auth: { status: "authenticated", type: "oauth", email: "dev@example.com" },
        checkedAt,
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            ...(defaultTarget === "gemini-4-neon" ? { aliases: ["antigravity-default"] } : {}),
            capabilities: null,
          },
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus 5.5",
            isCustom: false,
            aliases:
              defaultTarget === "claude-opus-5-5"
                ? ["opus-alias", "antigravity-default"]
                : ["opus-alias"],
            capabilities: null,
          },
          {
            slug: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
        usageLimits: { checkedAt, windows },
      });
      const instanceSnapshot = yield* Ref.make(baseProvider("1970-01-01T00:00:00.000Z", []));
      const currentSnapshots = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
      const changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const publishUsage = (snapshot: ServerProvider) =>
        Ref.set(instanceSnapshot, snapshot).pipe(
          Effect.andThen(Ref.set(currentSnapshots, [snapshot])),
          Effect.andThen(PubSub.publish(changes, [snapshot])),
        );
      // No credentialBinding: acquire and valid must still resolve aliases from the instance snapshot.
      const antigravityInstance = {
        instanceId: instance,
        driverKind: ProviderDriverKind.make("antigravity"),
        continuationIdentity: {
          driverKind: ProviderDriverKind.make("antigravity"),
          continuationKey: instance,
        },
        displayName: undefined,
        enabled: true,
        snapshot: { getSnapshot: Ref.get(instanceSnapshot) },
      } as unknown as ProviderInstance;
      const instanceRegistryLayer = Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
          ProviderInstanceRegistry.ProviderInstanceRegistry.of({
            ...empty,
            listInstances: Effect.succeed([antigravityInstance]),
            getInstance: (id) => Effect.succeed(id === instance ? antigravityInstance : undefined),
          }),
        ),
      ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
      const registryLayer = Layer.succeed(
        ProviderRegistry.ProviderRegistry,
        ProviderRegistry.ProviderRegistry.of({
          getProviders: Ref.get(currentSnapshots),
          preloadAdapter: () => Effect.void,
          refresh: () => Ref.get(currentSnapshots),
          refreshInstance: () => Ref.get(currentSnapshots),
          reloadSecretsAndRefresh: () => Ref.get(currentSnapshots),
          rebuildMissingAndRefresh: Ref.get(currentSnapshots),
          applySecretAndRefresh: () => Ref.get(currentSnapshots),
          prepareUpdate: () => Effect.void,
          refreshAfterUpdate: () => Ref.get(currentSnapshots),
          refreshWorkspaceSnapshot: () => Ref.get(currentSnapshots),
          rescanWorkspace: () => Effect.void,
          runtimeModeLimits: () => Effect.succeed([]),
          invalidateModelCaches: () => Effect.void,
          refreshModelCatalog: Effect.void,
          refreshUsageLimits: () => Effect.void,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
          setProviderMaintenanceActionState: () => Ref.get(currentSnapshots),
          streamChanges: Stream.fromPubSub(changes),
        }),
      );
      const launchesLayer = DelegateLaunches.layer.pipe(
        Layer.provide(Layer.merge(instanceRegistryLayer, registryLayer)),
      );

      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const slot = { capacity: 4, release: Effect.void };
        // A pre-granted alias launch must be rejected by valid() once its 3p pool is held.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const preGrantedAlias = yield* launches.acquire(
              instance,
              threadId,
              RunAttemptId.make("run-pregranted-opus-alias"),
              slot,
              "opus-alias",
            );
            const start = yield* DateTime.now;
            const resetAt = DateTime.formatIso(DateTime.add(start, { hours: 10 }));
            const context = {
              timedRetries: new Map<string, number>(),
              model: "claude-opus-5-5",
              modelCooldown: { model: "claude-opus-5-5", resetAt, windowId: "3p" },
            };
            yield* launches.observe(
              instance,
              {
                id: TurnItemId.make("antigravity-3p-limit"),
                providerThreadId,
                startedAt: start,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  code: "RESOURCE_EXHAUSTED",
                  message:
                    "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.",
                  retryable: true,
                  resetAt,
                },
                updatedAt: start,
              },
              context,
            );
            assert.isFalse(yield* preGrantedAlias.valid);
          }),
        );
        const start = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(start, { hours: 10 }));
        assert.deepEqual(yield* launches.quotaBlocks, [
          [instance, "claude-opus-5-5"],
          [instance, "opus-alias"],
          [instance, "claude-sonnet-5-5"],
        ]);
        // Without usage data, Gemini delegates (including default aliases) still launch immediately.
        for (const model of ["gemini-4-neon", "antigravity-default"]) {
          const attempt = RunAttemptId.make(`run-${model}`);
          const granted = yield* launches.acquire(instance, threadId, attempt, slot, model).pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.scoped,
          );
          assert.isTrue(granted);
          yield* launches.finish(attempt, true);
        }

        // Sibling third-party models and aliases for blocked 3p models wait behind the 3p pool hold.
        const sonnetStarted = yield* Deferred.make<void>();
        const sonnetFiber = yield* launches
          .acquire(instance, threadId, RunAttemptId.make("run-sonnet"), slot, "claude-sonnet-5-5")
          .pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.tap(() => Deferred.succeed(sonnetStarted, undefined)),
            Effect.scoped,
            Effect.forkScoped,
          );
        const aliasStarted = yield* Deferred.make<void>();
        const aliasFiber = yield* launches
          .acquire(instance, threadId, RunAttemptId.make("run-opus-alias"), slot, "opus-alias")
          .pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.tap(() => Deferred.succeed(aliasStarted, undefined)),
            Effect.scoped,
            Effect.forkScoped,
          );
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Deferred.isDone(sonnetStarted));
        assert.isFalse(yield* Deferred.isDone(aliasStarted));

        // A disabled/healthy 3p-5h window ahead of an exhausted 3p-weekly must not clear the hold.
        const t1 = DateTime.formatIso(yield* DateTime.now);
        yield* publishUsage(
          baseProvider(t1, [
            { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
            { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 24 },
            { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0 },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude and GPT weekly",
              usedPercent: 100,
              resetsAt: resetAt,
            },
          ]),
        );
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Deferred.isDone(sonnetStarted));

        // Gemini still launches while 3p-weekly is exhausted.
        const neonDuring3p = yield* launches
          .acquire(instance, threadId, RunAttemptId.make("run-neon-2"), slot, "gemini-4-neon")
          .pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.scoped,
          );
        assert.isTrue(neonDuring3p);

        // Once all 3p windows have room, the held 3p delegate releases early.
        const t2 = DateTime.formatIso(yield* DateTime.now);
        yield* publishUsage(
          baseProvider(t2, [
            { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 10 },
            { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 24 },
            { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0 },
            { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 0 },
          ]),
        );
        yield* Deferred.await(sonnetStarted);
        assert.isTrue(yield* Fiber.join(sonnetFiber));
        yield* launches.finish(RunAttemptId.make("run-sonnet"), true);
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.await(aliasStarted);
        assert.isTrue(yield* Fiber.join(aliasFiber));
        yield* launches.finish(RunAttemptId.make("run-opus-alias"), true);
        // Let the recovering pressure window settle so the next checks start from a healthy state.
        yield* TestClock.adjust("5 minutes");

        // An undated 3p cooldown still applies a scoped backoff without blocking Gemini.
        const undatedAt = yield* DateTime.now;
        yield* launches.observe(
          instance,
          {
            id: TurnItemId.make("antigravity-3p-undated"),
            providerThreadId,
            startedAt: undatedAt,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "RESOURCE_EXHAUSTED",
              message: "Third-party quota reached.",
              retryable: true,
              resetAt: null,
            },
            updatedAt: undatedAt,
          },
          {
            timedRetries: new Map<string, number>(),
            model: "claude-opus-5-5",
            modelCooldown: { model: "claude-opus-5-5", resetAt: null, windowId: "3p" },
          },
        );
        assert.isTrue(
          yield* launches
            .acquire(
              instance,
              threadId,
              RunAttemptId.make("run-neon-undated"),
              slot,
              "gemini-4-neon",
            )
            .pipe(
              Effect.flatMap(({ valid }) => valid),
              Effect.scoped,
            ),
        );
        const undated3pStarted = yield* Deferred.make<void>();
        const undated3pFiber = yield* launches
          .acquire(
            instance,
            threadId,
            RunAttemptId.make("run-sonnet-undated"),
            slot,
            "claude-sonnet-5-5",
          )
          .pipe(
            Effect.flatMap(({ valid }) => valid),
            Effect.tap(() => Deferred.succeed(undated3pStarted, undefined)),
            Effect.scoped,
            Effect.forkScoped,
          );
        yield* TestClock.adjust(1_999);
        assert.isFalse(yield* Deferred.isDone(undated3pStarted));
        yield* TestClock.adjust(1);
        yield* Deferred.await(undated3pStarted);
        assert.isTrue(yield* Fiber.join(undated3pFiber));
        yield* launches.finish(RunAttemptId.make("run-sonnet-undated"), true);

        // Undated exhausted 3p-weekly outranks finite exhausted 3p-5h in either order and stays held
        // past the finite reset; a queued default alias unblocks if the default moves to Gemini.
        for (const [label, weeklyFirst] of [
          ["5h-first", false],
          ["weekly-first", true],
        ] as const) {
          const roundStart = yield* DateTime.now;
          const shortReset = DateTime.formatIso(DateTime.add(roundStart, { minutes: 10 }));
          yield* publishUsage(baseProvider(DateTime.formatIso(roundStart), [], "claude-opus-5-5"));
          yield* launches.observe(
            instance,
            {
              id: TurnItemId.make(`antigravity-3p-${label}`),
              providerThreadId,
              startedAt: roundStart,
              status: "failed",
              failure: {
                class: "usage_limit",
                code: "RESOURCE_EXHAUSTED",
                message: "Third-party quota reached.",
                retryable: true,
                resetAt: shortReset,
              },
              updatedAt: roundStart,
            },
            {
              timedRetries: new Map<string, number>(),
              model: "claude-opus-5-5",
              modelCooldown: { model: "claude-opus-5-5", resetAt: shortReset, windowId: "3p" },
            },
          );
          const defaultMovedStarted = yield* Deferred.make<void>();
          const defaultMovedFiber = yield* launches
            .acquire(
              instance,
              threadId,
              RunAttemptId.make(`run-default-${label}`),
              slot,
              "antigravity-default",
            )
            .pipe(
              Effect.flatMap(({ valid }) => valid),
              Effect.tap(() => Deferred.succeed(defaultMovedStarted, undefined)),
              Effect.scoped,
              Effect.forkScoped,
            );
          const held3pStarted = yield* Deferred.make<void>();
          const held3pFiber = yield* launches
            .acquire(
              instance,
              threadId,
              RunAttemptId.make(`run-3p-undated-${label}`),
              slot,
              "claude-sonnet-5-5",
            )
            .pipe(
              Effect.flatMap(({ valid }) => valid),
              Effect.tap(() => Deferred.succeed(held3pStarted, undefined)),
              Effect.scoped,
              Effect.forkScoped,
            );
          yield* TestClock.adjust("1 minute");
          assert.isFalse(yield* Deferred.isDone(defaultMovedStarted));
          assert.isFalse(yield* Deferred.isDone(held3pStarted));

          const fiveHour = {
            id: "3p-5h",
            kind: "session" as const,
            label: "Claude and GPT session",
            usedPercent: 100,
            resetsAt: shortReset,
          };
          const undatedWeekly = {
            id: "3p-weekly",
            kind: "weekly" as const,
            label: "Claude and GPT weekly",
            usedPercent: 100,
          };
          // Move antigravity-default to Gemini while 3p-weekly stays undated and exhausted.
          yield* publishUsage(
            baseProvider(
              DateTime.formatIso(yield* DateTime.now),
              [
                { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 20 },
                ...(weeklyFirst ? [undatedWeekly, fiveHour] : [fiveHour, undatedWeekly]),
              ],
              "gemini-4-neon",
            ),
          );
          yield* Deferred.await(defaultMovedStarted);
          assert.isTrue(yield* Fiber.join(defaultMovedFiber));
          yield* launches.finish(RunAttemptId.make(`run-default-${label}`), true);

          // Advance past the finite 3p-5h reset: undated 3p-weekly must still hold 3p launches.
          yield* TestClock.adjust("15 minutes");
          assert.isFalse(yield* Deferred.isDone(held3pStarted));

          // Recovering 3p-weekly releases the held 3p delegate.
          yield* publishUsage(
            baseProvider(
              DateTime.formatIso(yield* DateTime.now),
              [
                { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 20 },
                { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0 },
                { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 0 },
              ],
              "gemini-4-neon",
            ),
          );
          yield* Deferred.await(held3pStarted);
          assert.isTrue(yield* Fiber.join(held3pFiber));
          yield* launches.finish(RunAttemptId.make(`run-3p-undated-${label}`), true);
        }
      }).pipe(Effect.provide(launchesLayer));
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
