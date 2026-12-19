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
  type ServerProviderUsageWindow,
  ThreadId,
  TurnItemId,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  VcsProcessExitError,
} from "@t3tools/contracts";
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

it.effect(
  "hub-backed delegate quota holds clear on hub refill and foreground success while respecting empty windows and scoped holds",
  () =>
    Effect.gen(function* () {
      const endpoint = "http://opad.test";
      const codexInstanceId = ProviderInstanceId.make("codex_opad");
      const codexDriver = ProviderDriverKind.make("codex");
      const codexModel = "gpt-6.1-sol";
      const claudeInstanceId = ProviderInstanceId.make("claude_opad");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const claudeModel = "claude-opus-4-6";
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { days: 3 }));
      const makeInstance = (
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        model: string,
      ) => {
        const snapshot: ServerProvider = {
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "0.179.0",
          status: "ready",
          auth: { status: "authenticated", type: "customEndpoint", endpoint },
          checkedAt: DateTime.formatIso(now),
          models: [{ slug: model, name: model, isCustom: true, capabilities: null }],
          slashCommands: [],
          skills: [],
        };
        return {
          instanceId,
          driverKind: driver,
          snapshot: {
            getSnapshot: Effect.succeed(snapshot),
            isAwaitingFirstCheck: Effect.succeed(false),
          },
        } as unknown as ProviderInstance;
      };
      const codexInstance = makeInstance(codexInstanceId, codexDriver, codexModel);
      const claudeInstance = makeInstance(claudeInstanceId, claudeDriver, claudeModel);
      const fakeInstances = new Map<ProviderInstanceId, ProviderInstance>([
        [codexInstanceId, codexInstance],
        [claudeInstanceId, claudeInstance],
      ]);
      const hubSnapshot = (
        driver: ProviderDriverKind,
        checkedAt: DateTime.Utc,
        windows: ReadonlyArray<ServerProviderUsageWindow>,
      ): ReadonlyArray<UsageLimitSourceSnapshot> => [
        {
          id: UsageLimitSourceId.make("opad"),
          kind: "cliproxy",
          label: "opad",
          origin: endpoint,
          endpoint,
          checkedAt: DateTime.formatIso(checkedAt),
          accounts: [
            {
              id: "acct-1",
              driver,
              usageLimits: {
                checkedAt: DateTime.formatIso(checkedAt),
                windows,
              },
            },
          ],
        },
      ];
      const hubChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      const currentHub = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>(
        hubSnapshot(codexDriver, now, [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: resetAt,
          },
        ]),
      );
      const publishHub = (snapshots: ReadonlyArray<UsageLimitSourceSnapshot>) =>
        Ref.set(currentHub, snapshots).pipe(Effect.andThen(PubSub.publish(hubChanges, snapshots)));
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const currentProviders = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
      const publishProviders = (snapshots: ReadonlyArray<ServerProvider>) =>
        Ref.set(currentProviders, snapshots).pipe(
          Effect.andThen(PubSub.publish(providerChanges, snapshots)),
        );
      const testLayer = DelegateLaunches.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.effect(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              Effect.map(PubSub.unbounded<void>(), (changes) =>
                ProviderInstanceRegistry.ProviderInstanceRegistry.of({
                  getInstance: (id) => Effect.succeed(fakeInstances.get(id)),
                  listInstances: Effect.succeed([...fakeInstances.values()]),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.fromPubSub(changes),
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
            Layer.succeed(ProviderRegistry.ProviderRegistry, {
              getProviders: Ref.get(currentProviders),
              streamChanges: Stream.fromPubSub(providerChanges),
            } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            Layer.succeed(
              UsageLimitSources.UsageLimitSources,
              UsageLimitSources.UsageLimitSources.of({
                current: Ref.get(currentHub),
                streamChanges: Stream.fromPubSub(hubChanges),
                refresh: Effect.void,
                consumeResetCredit: () => Effect.die("unused"),
              }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const context = { timedRetries: new Map<string, number>() };
        const observeLimit = (
          instanceId: ProviderInstanceId,
          itemId: string,
          at: DateTime.Utc,
          model: string,
          windowId?: string,
        ) =>
          launches.observe(
            instanceId,
            {
              id: TurnItemId.make(itemId),
              providerThreadId,
              startedAt: at,
              status: "failed",
              updatedAt: at,
              failure: {
                class: "usage_limit",
                code: "responseStreamDisconnected",
                message: "Usage limit reached: exceeded retry limit, last status: 429",
                retryable: false,
                resetAt,
              },
            },
            {
              ...context,
              model,
              rateLimited: true,
              modelCooldown: { model, resetAt, ...(windowId ? { windowId } : {}) },
            },
          );
        const parkedAcquire = (instanceId: ProviderInstanceId, attemptId: string, model: string) =>
          Effect.gen(function* () {
            const parked = yield* Deferred.make<void>();
            const fiber = yield* launches
              .acquire(
                instanceId,
                threadId,
                RunAttemptId.make(attemptId),
                { capacity: 1, release: Deferred.succeed(parked, undefined) },
                model,
              )
              .pipe(
                Effect.flatMap((admission) => admission.valid),
                Effect.scoped,
                Effect.forkScoped,
              );
            yield* Deferred.await(parked);
            return fiber;
          });

        yield* observeLimit(codexInstanceId, "limit-hub", now, codexModel);
        const waitingForHub = yield* parkedAcquire(codexInstanceId, "wait-hub", codexModel);
        yield* TestClock.adjust("1 minute");
        yield* publishHub(hubSnapshot(codexDriver, yield* DateTime.now, []));
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, [[codexInstanceId, codexModel]]);
        assert.isUndefined(waitingForHub.pollUnsafe());

        yield* TestClock.adjust("1 minute");
        const multiHubCheckedAt = DateTime.formatIso(yield* DateTime.now);
        yield* publishHub([
          {
            id: UsageLimitSourceId.make("opad-a"),
            kind: "cliproxy",
            label: "opad-a",
            origin: endpoint,
            endpoint: `${endpoint}/hub-a`,
            checkedAt: multiHubCheckedAt,
            accounts: [
              {
                id: "acct-a",
                driver: codexDriver,
                usageLimits: {
                  checkedAt: multiHubCheckedAt,
                  windows: [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: resetAt,
                    },
                  ],
                },
              },
            ],
          },
          {
            id: UsageLimitSourceId.make("opad-b"),
            kind: "cliproxy",
            label: "opad-b",
            origin: endpoint,
            endpoint: `${endpoint}/hub-b`,
            checkedAt: multiHubCheckedAt,
            accounts: [
              {
                id: "acct-b",
                driver: codexDriver,
                usageLimits: {
                  checkedAt: multiHubCheckedAt,
                  windows: [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 10,
                      resetsAt: resetAt,
                    },
                  ],
                },
              },
            ],
          },
        ]);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, [[codexInstanceId, codexModel]]);
        assert.isUndefined(waitingForHub.pollUnsafe());

        yield* TestClock.adjust("1 minute");
        yield* publishHub(
          hubSnapshot(codexDriver, yield* DateTime.now, [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 10,
              resetsAt: resetAt,
            },
          ]),
        );
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, []);
        assert.isTrue(yield* Fiber.join(waitingForHub));

        const accountQuotaAt = yield* DateTime.now;
        yield* launches.observe(
          codexInstanceId,
          {
            id: TurnItemId.make("limit-account-window"),
            providerThreadId,
            startedAt: accountQuotaAt,
            status: "failed",
            updatedAt: accountQuotaAt,
            failure: {
              class: "usage_limit",
              code: "responseStreamDisconnected",
              message: "Usage limit reached: exceeded retry limit, last status: 429",
              retryable: false,
              resetAt,
            },
          },
          {
            ...context,
            model: codexModel,
            rateLimited: true,
          },
        );
        const waitingForProviderWindow = yield* parkedAcquire(
          codexInstanceId,
          "wait-provider-window",
          codexModel,
        );
        yield* TestClock.adjust("1 minute");
        const providerCheckedAt = DateTime.formatIso(yield* DateTime.now);
        const codexSnapshot = yield* codexInstance.snapshot.getSnapshot;
        yield* publishProviders([
          {
            ...codexSnapshot,
            checkedAt: providerCheckedAt,
            usageLimits: {
              checkedAt: providerCheckedAt,
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 10,
                  resetsAt: resetAt,
                },
              ],
            },
          },
        ]);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, []);
        assert.isTrue(yield* Fiber.join(waitingForProviderWindow));

        yield* observeLimit(codexInstanceId, "limit-fg", yield* DateTime.now, codexModel);
        const waitingForForeground = yield* parkedAcquire(codexInstanceId, "wait-fg", codexModel);
        yield* TestClock.adjust("30 seconds");
        const foregroundStartedAt = DateTime.toEpochMillis(yield* DateTime.now);
        yield* TestClock.adjust("60 seconds");
        yield* publishHub(
          hubSnapshot(codexDriver, yield* DateTime.now, [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: resetAt,
            },
          ]),
        );
        yield* TestClock.adjust("5 seconds");
        assert.isUndefined(waitingForForeground.pollUnsafe());
        yield* launches.finish(RunAttemptId.make("foreground-attempt"), true, {
          instanceId: codexInstanceId,
          model: codexModel,
          startedAt: foregroundStartedAt,
        });
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, []);
        assert.isTrue(yield* Fiber.join(waitingForForeground));

        yield* observeLimit(
          claudeInstanceId,
          "limit-opus",
          yield* DateTime.now,
          claudeModel,
          "seven_day_opus",
        );
        const waitingForOpus = yield* parkedAcquire(claudeInstanceId, "wait-opus", claudeModel);
        yield* TestClock.adjust("1 minute");
        yield* publishHub(
          hubSnapshot(claudeDriver, yield* DateTime.now, [
            {
              id: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 10,
              resetsAt: resetAt,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "7-day",
              usedPercent: 20,
              resetsAt: resetAt,
            },
          ]),
        );
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, [[claudeInstanceId, claudeModel]]);
        assert.isUndefined(waitingForOpus.pollUnsafe());

        yield* TestClock.adjust("1 minute");
        const splitOpusCheckedAt = DateTime.formatIso(yield* DateTime.now);
        yield* publishHub([
          {
            id: UsageLimitSourceId.make("opad"),
            kind: "cliproxy",
            label: "opad",
            origin: endpoint,
            endpoint,
            checkedAt: splitOpusCheckedAt,
            accounts: [
              {
                id: "acct-opus-45",
                driver: claudeDriver,
                models: ["claude-opus-4-5"],
                usageLimits: {
                  checkedAt: splitOpusCheckedAt,
                  windows: [
                    {
                      id: "seven_day_opus",
                      kind: "weekly",
                      label: "7-day Opus",
                      usedPercent: 10,
                      resetsAt: resetAt,
                    },
                  ],
                },
              },
              {
                id: "acct-opus-46",
                driver: claudeDriver,
                models: [claudeModel],
                usageLimits: {
                  checkedAt: splitOpusCheckedAt,
                  windows: [
                    {
                      id: "seven_day_opus",
                      kind: "weekly",
                      label: "7-day Opus",
                      usedPercent: 100,
                      resetsAt: resetAt,
                    },
                  ],
                },
              },
            ],
          },
        ]);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, [[claudeInstanceId, claudeModel]]);
        assert.isUndefined(waitingForOpus.pollUnsafe());

        yield* launches.finish(RunAttemptId.make("foreground-opus-45"), true, {
          instanceId: claudeInstanceId,
          model: "claude-opus-4-5",
          startedAt: DateTime.toEpochMillis(yield* DateTime.now),
        });
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, [[claudeInstanceId, claudeModel]]);
        assert.isUndefined(waitingForOpus.pollUnsafe());

        yield* TestClock.adjust("1 minute");
        yield* publishHub(
          hubSnapshot(claudeDriver, yield* DateTime.now, [
            {
              id: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 10,
              resetsAt: resetAt,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "7-day",
              usedPercent: 20,
              resetsAt: resetAt,
            },
            {
              id: "seven_day_opus",
              kind: "weekly",
              label: "7-day Opus",
              usedPercent: 10,
              resetsAt: resetAt,
            },
            {
              id: "monthly_spend",
              kind: "monthly",
              label: "Monthly spend",
              usedPercent: 100,
              resetsAt: resetAt,
            },
          ]),
        );
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* launches.quotaBlocks, []);
        assert.isTrue(yield* Fiber.join(waitingForOpus));
      }).pipe(Effect.provide(testLayer));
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
