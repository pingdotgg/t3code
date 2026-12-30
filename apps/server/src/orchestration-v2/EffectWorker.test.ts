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
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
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

it.effect("blocks only Antigravity third-party delegates until quota resets", () =>
  Effect.gen(function* () {
    const antigravityId = ProviderInstanceId.make("antigravity");
    const codexId = ProviderInstanceId.make("codex");
    const antigravityProvider: ServerProvider = {
      instanceId: antigravityId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
        {
          slug: "claude-opus-5-5",
          aliases: ["antigravity-default"],
          name: "Claude Opus 5.5",
          isCustom: false,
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
    };
    const codexProvider: ServerProvider = {
      ...antigravityProvider,
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
    };
    let currentAntigravity = antigravityProvider;
    let currentCodex = codexProvider;

    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      const slot = { capacity: 2, release: Effect.void };

      const geminiOnly: ServerProvider = {
        ...antigravityProvider,
        models: [antigravityProvider.models[0]!],
        usageLimits: {
          checkedAt: DateTime.formatIso(now),
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini",
              usedPercent: 100,
              resetsAt: resetAt,
            },
            { id: "3p-5h", kind: "session", label: "Claude and GPT", usedPercent: 0 },
          ],
        },
      };
      assert.deepEqual(yield* launches.activeQuotaLimit(antigravityId, null, geminiOnly), {
        resetsAt: resetAt,
      });

      const pending = yield* launches.acquire(
        antigravityId,
        threadId,
        RunAttemptId.make("agy-alias"),
        slot,
        "antigravity-default",
      );
      assert.equal(pending.outcome.kind, "granted");
      assert.deepEqual(yield* launches.activeQuotaLimit(antigravityId, null, geminiOnly), {
        resetsAt: resetAt,
      });
      yield* launches.observe(
        antigravityId,
        {
          id: TurnItemId.make("agy-3p-limit"),
          providerThreadId,
          startedAt: now,
          status: "failed",
          retry: undefined,
          failure: {
            class: "usage_limit",
            code: "QUOTA_EXHAUSTED",
            message: "Antigravity 3p quota exhausted.",
            retryable: true,
            resetAt,
          },
          updatedAt: now,
        },
        { timedRetries: new Map(), model: "claude-opus-5-5" },
      );

      assert.isFalse(yield* pending.valid);
      assert.equal((yield* pending.retry).kind, "quota_exhausted");
      assert.deepEqual(
        yield* launches.activeQuotaLimit(antigravityId, "claude-opus-5-5", {
          ...antigravityProvider,
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              {
                id: "3p-5h",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
              },
            ],
          },
        }),
        { resetsAt: resetAt },
      );
      assert.isUndefined(
        yield* launches.activeQuotaLimit(antigravityId, null, antigravityProvider),
      );
      assert.isUndefined(
        yield* launches.activeQuotaLimit(antigravityId, "gemini-4-neon", antigravityProvider),
      );
      assert.deepEqual(
        yield* launches.activeQuotaLimit(antigravityId, "claude-opus-5-5", antigravityProvider),
        { resetsAt: resetAt },
      );
      assert.deepEqual(
        yield* launches.activeQuotaLimit(antigravityId, "claude-sonnet-5-5", antigravityProvider),
        { resetsAt: resetAt },
      );

      const blocked3p = yield* launches
        .acquire(
          antigravityId,
          threadId,
          RunAttemptId.make("agy-3p"),
          slot,
          "claude-opus-5-5",
          undefined,
          {
            waitOnQuota: true,
          },
        )
        .pipe(Effect.scoped);
      assert.equal(blocked3p.outcome.kind, "quota_exhausted");

      const allowedGemini = yield* launches
        .acquire(antigravityId, threadId, RunAttemptId.make("agy-gem"), slot, "gemini-4-neon")
        .pipe(Effect.scoped);
      assert.equal(allowedGemini.outcome.kind, "granted");

      yield* TestClock.adjust("10 minutes");
      assert.isUndefined(
        yield* launches.activeQuotaLimit(antigravityId, "claude-opus-5-5", antigravityProvider),
      );

      const t1 = yield* DateTime.now;
      const antigravityReset = DateTime.formatIso(DateTime.add(t1, { hours: 1 }));
      currentAntigravity = {
        ...antigravityProvider,
        usageLimits: {
          checkedAt: DateTime.formatIso(t1),
          windows: ["gemini-5h", "3p-5h"].map((id) => ({
            id,
            label: "Session",
            kind: "session",
            usedPercent: 100,
            resetsAt: antigravityReset,
          })),
        },
      };
      assert.deepEqual(yield* launches.activeQuotaLimit(antigravityId), {
        resetsAt: antigravityReset,
      });
      yield* launches.finish(RunAttemptId.make("agy-gemini-ok"), true, {
        instanceId: antigravityId,
        model: "gemini-4-neon",
        startedAt: DateTime.toEpochMillis(t1) + 1,
      });
      assert.isUndefined(yield* launches.activeQuotaLimit(antigravityId, "gemini-4-neon"));
      assert.deepEqual(yield* launches.activeQuotaLimit(antigravityId, "antigravity-default"), {
        resetsAt: antigravityReset,
      });

      const weekly = {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 100,
      } as const;
      const exhausted = {
        ...codexProvider,
        usageLimits: { checkedAt: DateTime.formatIso(t1), windows: [weekly] },
      };
      currentCodex = exhausted;
      yield* launches.observe(
        codexId,
        {
          id: TurnItemId.make("codex-undated-limit"),
          providerThreadId,
          startedAt: t1,
          status: "failed",
          retry: undefined,
          failure: {
            class: "usage_limit",
            code: "usageLimitExceeded",
            message: "Weekly usage limit reached.",
            retryable: true,
            resetAt: null,
          },
          updatedAt: t1,
        },
        { timedRetries: new Map(), model: "gpt-5.4" },
      );
      assert.deepEqual(yield* launches.activeQuotaLimit(codexId, null, codexProvider), {
        resetsAt: null,
      });
      yield* TestClock.adjust("1 second");
      const turnStartedAt = DateTime.toEpochMillis(yield* DateTime.now);
      yield* launches.finish(RunAttemptId.make("codex-ok"), true, {
        instanceId: codexId,
        model: "gpt-5.4",
        startedAt: turnStartedAt,
      });
      currentCodex = {
        ...exhausted,
        usageLimits: { ...exhausted.usageLimits, windows: [{ ...weekly }] },
      };
      assert.isUndefined(yield* launches.activeQuotaLimit(codexId));

      yield* TestClock.adjust("1 second");
      currentCodex = {
        ...exhausted,
        usageLimits: {
          ...exhausted.usageLimits,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
        },
      };
      yield* launches.finish(RunAttemptId.make("codex-overlapping"), true, {
        instanceId: codexId,
        model: "gpt-5.4",
        startedAt: turnStartedAt,
      });
      assert.deepEqual(yield* launches.activeQuotaLimit(codexId), { resetsAt: null });
      yield* TestClock.adjust("5 minutes");
      assert.isUndefined(yield* launches.activeQuotaLimit(codexId));

      const queuedAt = yield* DateTime.now;
      const shortReset = DateTime.formatIso(DateTime.add(queuedAt, { seconds: 30 }));
      currentCodex = {
        ...exhausted,
        usageLimits: {
          checkedAt: DateTime.formatIso(queuedAt),
          windows: [{ ...weekly, resetsAt: shortReset }],
        },
      };
      const waiting = yield* Deferred.make<void>();
      const queuedAttempt = RunAttemptId.make("codex-short-snapshot-reset");
      const queued = yield* launches
        .acquire(
          codexId,
          threadId,
          queuedAttempt,
          {
            ...slot,
            setResendWaiting: (value) =>
              value ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void,
          },
          "gpt-5.4",
          undefined,
          { waitOnQuota: true },
        )
        .pipe(Effect.forkScoped);
      yield* Effect.raceFirst(
        Deferred.await(waiting),
        Fiber.join(queued).pipe(
          Effect.tap(() =>
            Effect.sync(() => assert.fail("Delegate did not wait for the quota reset")),
          ),
        ),
      );
      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(queued.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.equal((yield* Fiber.join(queued)).outcome.kind, "granted");
      yield* launches.finish(queuedAttempt, false);

      const failedAt = yield* DateTime.now;
      const longReset = DateTime.formatIso(DateTime.add(failedAt, { hours: 1 }));
      yield* launches.observe(
        codexId,
        {
          id: TurnItemId.make("codex-refilled-limit"),
          providerThreadId,
          startedAt: failedAt,
          updatedAt: failedAt,
          status: "failed",
          retry: undefined,
          failure: {
            class: "usage_limit",
            message: "Weekly usage limit reached.",
            retryable: true,
            code: "usageLimitExceeded",
            resetAt: longReset,
          },
        },
        { model: "gpt-5.4" },
      );
      assert.deepEqual(yield* launches.activeQuotaLimit(codexId), { resetsAt: longReset });
      yield* TestClock.adjust("1 second");
      currentCodex = {
        ...exhausted,
        usageLimits: {
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          windows: [{ ...weekly, usedPercent: 0 }],
        },
      };
      assert.isUndefined(yield* launches.activeQuotaLimit(codexId));
      const refilled = yield* launches.acquire(
        codexId,
        threadId,
        RunAttemptId.make("codex-refilled"),
        slot,
        "gpt-5.4",
      );
      assert.equal(refilled.outcome.kind, "granted");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DelegateLaunches.layer.pipe(
          Layer.provide(
            Layer.merge(
              ProviderInstanceRegistry.layerEmpty,
              Layer.effect(
                ProviderRegistry.ProviderRegistry,
                Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
                  ...registry,
                  getProviders: Effect.sync(() => [currentAntigravity, currentCodex]),
                })),
              ).pipe(Layer.provide(ProviderRegistryMock.layer())),
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("reports the latest applicable reset when a queued delegate loses quota", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const model = "claude-opus-5-5";
    const now = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(now, { seconds: 30 }));
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(now),
      models: [{ slug: model, name: "Claude Opus 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const snapshots = yield* Ref.make<ReadonlyArray<ServerProvider>>([provider]);
    const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const layerRegistry = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Ref.get(snapshots),
        streamChanges: Stream.fromQueue(changes),
      })),
    ).pipe(Layer.provide(ProviderRegistryMock.layer()));

    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* launches.observe(
        instanceId,
        {
          id: TurnItemId.make("claude-session-limit"),
          providerThreadId,
          startedAt: now,
          updatedAt: now,
          status: "failed",
          retry: undefined,
          failure: {
            class: "usage_limit",
            message: "Session usage limit reached.",
            retryable: true,
            code: "quota_exhausted",
            resetAt,
          },
        },
        { model },
      );
      const waiting = yield* Deferred.make<void>();
      const queued = yield* launches
        .acquire(
          instanceId,
          threadId,
          RunAttemptId.make("claude-queued-model-limit"),
          {
            capacity: 1,
            release: Effect.void,
            setResendWaiting: (value) =>
              value ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void,
          },
          model,
          undefined,
          { waitOnQuota: true },
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("1 second");
      assert.isUndefined(queued.pollUnsafe());

      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const accountResetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      const modelResetAt = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
      const updated: ReadonlyArray<ServerProvider> = [
        {
          ...provider,
          checkedAt,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: accountResetAt,
              },
              {
                id: "seven_day_opus",
                kind: "weekly",
                label: "Opus",
                usedPercent: 100,
                resetsAt: modelResetAt,
              },
            ],
          },
        },
      ];
      yield* Ref.set(snapshots, updated);
      yield* Queue.offer(changes, updated);

      assert.deepEqual((yield* Fiber.join(queued)).outcome, {
        kind: "quota_exhausted",
        quota: { resetsAt: modelResetAt },
      });
      assert.deepEqual(yield* launches.activeQuotaLimit(instanceId, model), {
        resetsAt: modelResetAt,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        DelegateLaunches.layer.pipe(
          Layer.provide(Layer.merge(ProviderInstanceRegistry.layerEmpty, layerRegistry)),
        ),
      ),
    );
  }),
);

it.effect.each([0, 100])(
  "preserves an OpenCode upstream cooldown with Go quota at %s percent",
  (usedPercent) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("opencode");
      const model = "anthropic/claude-opus-5-5";
      const now = yield* DateTime.now;
      let provider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: DateTime.formatIso(now),
        models: [{ slug: model, name: "Claude Opus 5.5", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      };
      const layerRegistry = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.sync(() => [provider]),
        })),
      ).pipe(Layer.provide(ProviderRegistryMock.layer()));
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const granted = yield* launches.acquire(
          instanceId,
          threadId,
          RunAttemptId.make("opencode-upstream-start"),
          { capacity: 1, release: Effect.void },
          model,
        );
        assert.equal(granted.outcome.kind, "granted");
        yield* launches.observe(
          instanceId,
          {
            id: TurnItemId.make("upstream-limit"),
            providerThreadId,
            startedAt: now,
            updatedAt: now,
            status: "failed",
            retry: undefined,
            failure: {
              class: "usage_limit",
              message: "Upstream usage limit reached.",
              retryable: true,
              code: "rate_limit",
              resetAt: null,
            },
          },
          { model },
        );
        yield* TestClock.adjust("1 second");
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const goResetAt = DateTime.formatIso(DateTime.add(now, { days: 1 }));
        provider = {
          ...provider,
          checkedAt,
          usageLimits: {
            checkedAt,
            credentialFingerprint: "workspace:go-test",
            windows: [
              { id: "go_rolling", kind: "session", label: "Go", usedPercent, resetsAt: goResetAt },
            ],
          },
        };
        assert.isFalse(yield* granted.valid);
        assert.deepEqual(yield* launches.activeQuotaLimit(instanceId, model), { resetsAt: null });
        provider = {
          ...provider,
          usageLimits: {
            ...provider.usageLimits!,
            windows: [
              ...provider.usageLimits!.windows,
              {
                id: "budget_opus",
                kind: "other",
                label: "Opus budget",
                usedPercent: 0,
                modelIds: [model],
              },
            ],
          },
        };
        assert.deepEqual(yield* launches.activeQuotaLimit(instanceId, model), { resetsAt: null });
        yield* TestClock.adjust("5 minutes");
        assert.isUndefined(yield* launches.activeQuotaLimit(instanceId, model));
        assert.deepEqual(
          yield* launches.activeQuotaLimit(instanceId, "opencode-go/glm-5"),
          usedPercent === 100 ? { resetsAt: goResetAt } : undefined,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          DelegateLaunches.layer.pipe(
            Layer.provide(Layer.merge(ProviderInstanceRegistry.layerEmpty, layerRegistry)),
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
