import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSubscriptionUsage,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  hydrateCachedProvider,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import { computeUsageCooldown } from "./providerSubscriptionUsageMerge.ts";
import * as ProviderSubscriptionUsageService from "./ProviderSubscriptionUsageService.ts";

const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const DRIVER = ProviderDriverKind.make("claudeAgent");

function makeSnapshot(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-29T12:00:00.000Z",
    supportsSubscriptionUsageQuery: true,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const makeFakeHarness = Effect.fn("ProviderSubscriptionUsageService.test.makeHarness")(
  function* (options: {
    readonly onQuery: (callIndex: number) => Effect.Effect<ServerProviderSubscriptionUsage>;
    readonly enabled?: boolean;
  }) {
    let queryCalls = 0;
    const passiveQueue = yield* Queue.unbounded<ServerProviderSubscriptionUsage>();
    const providerChangesPubSub = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const recordedUpdates: Array<{
      readonly instanceId: ProviderInstanceId;
      readonly usage: ServerProviderSubscriptionUsage | null;
    }> = [];

    const baseSnapshot = makeSnapshot({ enabled: options.enabled ?? true });
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([baseSnapshot]);
    const initialInstance: ProviderInstance = {
      instanceId: INSTANCE_ID,
      driverKind: DRIVER,
      continuationIdentity: { driverKind: DRIVER, continuationKey: "claude:test" },
      displayName: undefined,
      enabled: options.enabled ?? true,
      snapshot: {
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: DRIVER,
              packageName: null,
            }),
          ),
        getSnapshot: Effect.succeed(baseSnapshot),
        refresh: Effect.succeed(baseSnapshot),
        streamChanges: Stream.empty,
      },
      querySubscriptionUsage: Effect.suspend(() => {
        queryCalls += 1;
        return options.onQuery(queryCalls);
      }),
      passiveSubscriptionUsage: Stream.fromQueue(passiveQueue),
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
    };

    const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([initialInstance]);
    const changesPubSub = yield* PubSub.unbounded<void>();

    const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) =>
        Ref.get(instancesRef).pipe(
          Effect.map((list) => list.find((item) => item.instanceId === id)),
        ),
      listInstances: Ref.get(instancesRef),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changesPubSub),
      subscribeChanges: PubSub.subscribe(changesPubSub),
    });

    const fakeRegistryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      reloadSecretsAndRefresh: () => Ref.get(providersRef),
      rebuildMissingAndRefresh: Ref.get(providersRef),
      applySecretAndRefresh: () => Ref.get(providersRef),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => Ref.get(providersRef),
      refreshWorkspaceSnapshot: () => Ref.get(providersRef),
      rescanWorkspace: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
        ),
      setProviderMaintenanceActionState: () => Ref.get(providersRef),
      setProviderSubscriptionUsage: (input) =>
        Effect.gen(function* () {
          recordedUpdates.push(input);
          const next = yield* Ref.updateAndGet(providersRef, (current) =>
            current.map((provider) => {
              if (provider.instanceId !== input.instanceId) return provider;
              if (input.usage === null) {
                const { subscriptionUsage: _dropped, ...rest } = provider;
                return rest;
              }
              return { ...provider, subscriptionUsage: input.usage };
            }),
          );
          yield* PubSub.publish(providerChangesPubSub, next);
        }),
      streamChanges: Stream.fromPubSub(providerChangesPubSub),
    });

    const publishSnapshot = (snapshot: ServerProvider) =>
      Effect.gen(function* () {
        const next = yield* Ref.updateAndGet(providersRef, (current) =>
          current.map((provider) =>
            provider.instanceId === snapshot.instanceId ? snapshot : provider,
          ),
        );
        yield* PubSub.publish(providerChangesPubSub, next);
      });

    const serviceLayer = ProviderSubscriptionUsageService.layer.pipe(
      Layer.provideMerge(instanceRegistryLayer),
      Layer.provideMerge(fakeRegistryLayer),
    );

    return {
      serviceLayer,
      passiveQueue,
      recordedUpdates,
      instancesRef,
      changesPubSub,
      publishSnapshot,
      getQueryCalls: () => queryCalls,
    };
  },
);

it.layer(NodeServices.layer)("ProviderSubscriptionUsageService", (it) => {
  it.effect("deduplicates concurrent calls via single-flight and caches across 60s cooldown", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const harness = yield* makeFakeHarness({
          onQuery: (call) =>
            Deferred.await(gate).pipe(
              Effect.as({
                checkedAt: `1970-01-01T00:00:0${call}.000Z`,
                source: "manual" as const,
                windows: [
                  {
                    id: "five_hour",
                    kind: "session" as const,
                    label: "Session (5h)",
                    usedPercent: call * 10,
                  },
                ],
              }),
            ),
        });
        const services = yield* Layer.build(harness.serviceLayer);
        const service = Context.get(
          services,
          ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
        );

        const firstFiber = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.forkChild);
        const secondFiber = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);

        const first = yield* Fiber.join(firstFiber);
        const second = yield* Fiber.join(secondFiber);
        assert.strictEqual(harness.getQueryCalls(), 1);
        assert.strictEqual(first.cached, false);
        assert.deepStrictEqual(first.usage, second.usage);
        assert.strictEqual(first.usage.windows[0]?.usedPercent, 10);

        const cachedReply = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(harness.getQueryCalls(), 1);
        assert.strictEqual(cachedReply.cached, true);
        assert.strictEqual(cachedReply.usage.windows[0]?.usedPercent, 10);

        yield* TestClock.adjust(Duration.seconds(60));
        const refreshedReply = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(harness.getQueryCalls(), 2);
        assert.strictEqual(refreshedReply.cached, false);
        assert.strictEqual(refreshedReply.usage.windows[0]?.usedPercent, 20);
      }),
    ),
  );

  it.effect(
    "applies exponential backoff on rateLimited and probeFailed errors and resets on success",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const outcomes: Array<ServerProviderSubscriptionUsage> = [
            {
              checkedAt: "1970-01-01T00:00:00.000Z",
              source: "manual",
              windows: [],
              unavailable: { reason: "rateLimited", message: "429" },
            },
            {
              checkedAt: "1970-01-01T00:01:00.000Z",
              source: "manual",
              windows: [],
              unavailable: { reason: "rateLimited", message: "429" },
            },
            {
              checkedAt: "1970-01-01T00:03:00.000Z",
              source: "manual",
              windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 15 }],
            },
          ];
          const harness = yield* makeFakeHarness({
            onQuery: (call) => Effect.succeed(outcomes[call - 1]!),
          });
          const services = yield* Layer.build(harness.serviceLayer);
          const service = Context.get(
            services,
            ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
          );

          const t0 = yield* Clock.currentTimeMillis;
          const first = yield* service.queryUsage(INSTANCE_ID);
          assert.strictEqual(Date.parse(first.usage.cooldownUntil!), t0 + 60_000);

          yield* TestClock.adjust(Duration.seconds(59));
          const stillBackedOff = yield* service.queryUsage(INSTANCE_ID);
          assert.strictEqual(stillBackedOff.cached, true);
          assert.strictEqual(harness.getQueryCalls(), 1);

          yield* TestClock.adjust(Duration.seconds(1));
          const second = yield* service.queryUsage(INSTANCE_ID);
          assert.strictEqual(second.cached, false);
          assert.strictEqual(Date.parse(second.usage.cooldownUntil!), t0 + 60_000 + 120_000);

          yield* TestClock.adjust(Duration.seconds(120));
          const third = yield* service.queryUsage(INSTANCE_ID);
          assert.strictEqual(third.cached, false);
          assert.strictEqual(Date.parse(third.usage.cooldownUntil!), t0 + 180_000 + 60_000);
          assert.strictEqual(harness.getQueryCalls(), 3);

          const probeFailure = computeUsageCooldown(
            {
              checkedAt: "1970-01-01T00:00:00.000Z",
              source: "manual",
              windows: [],
              unavailable: { reason: "probeFailed" },
            },
            2,
          );
          assert.strictEqual(probeFailure.cooldownMs, 120_000);
          assert.strictEqual(probeFailure.failureStreak, 3);
        }),
      ),
  );

  it.effect("merges passive session updates without resetting manual cooldown timers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeFakeHarness({
          onQuery: () =>
            Effect.succeed({
              checkedAt: "1970-01-01T00:00:00.000Z",
              source: "manual",
              plan: "pro",
              windows: [
                { id: "five_hour", kind: "session", label: "Session (5h)", usedPercent: 20 },
                { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 },
              ],
            }),
        });
        const services = yield* Layer.build(harness.serviceLayer);
        const service = Context.get(
          services,
          ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
        );

        const t0 = yield* Clock.currentTimeMillis;
        const manual = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(Date.parse(manual.usage.cooldownUntil!), t0 + 60_000);

        yield* Queue.offer(harness.passiveQueue, {
          checkedAt: "1970-01-01T00:00:20.000Z",
          source: "session",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session (5h)",
              usedPercent: 55,
              status: "normal",
            },
          ],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const latest = harness.recordedUpdates.at(-1)?.usage;
        assert.strictEqual(latest?.source, "session");
        assert.strictEqual(latest?.plan, "pro");
        assert.strictEqual(Date.parse(latest!.cooldownUntil!), t0 + 60_000);
        assert.strictEqual(latest?.windows.find((w) => w.id === "five_hour")?.usedPercent, 55);
        assert.strictEqual(latest?.windows.find((w) => w.id === "seven_day")?.usedPercent, 40);

        const stillCached = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(stillCached.cached, true);
        assert.strictEqual(harness.getQueryCalls(), 1);
      }),
    ),
  );

  it.effect(
    "never calls querySubscriptionUsage during ProviderRegistry refresh and strips subscriptionUsage from disk cache",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let queryCalls = 0;
          const snapshot = makeSnapshot();
          const instance: ProviderInstance = {
            instanceId: INSTANCE_ID,
            driverKind: DRIVER,
            continuationIdentity: { driverKind: DRIVER, continuationKey: "claude:cache-test" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: DRIVER,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(snapshot),
              refresh: Effect.succeed(snapshot),
              streamChanges: Stream.empty,
            },
            querySubscriptionUsage: Effect.sync(() => {
              queryCalls += 1;
              return {
                checkedAt: "1970-01-01T00:00:00.000Z",
                source: "manual" as const,
                plan: "max",
                windows: [
                  {
                    id: "five_hour",
                    kind: "session" as const,
                    label: "Session (5h)",
                    usedPercent: 30,
                  },
                ],
              };
            }),
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          };

          const registryChanges = yield* PubSub.unbounded<void>();
          const instanceRegistryLayer = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (id) => Effect.succeed(id === INSTANCE_ID ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.fromPubSub(registryChanges),
              subscribeChanges: PubSub.subscribe(registryChanges),
            },
          );
          const registryLayer = ProviderRegistry.layer.pipe(
            Layer.provideMerge(
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
            ),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(ModelManifest.layerTest),
            Layer.provideMerge(ProviderLatestVersions.layer),
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-registry-test-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );
          const fullLayer = ProviderSubscriptionUsageService.layer.pipe(
            Layer.provideMerge(registryLayer),
          );

          const services = yield* Layer.build(fullLayer);
          const registry = Context.get(services, ProviderRegistry.ProviderRegistry);
          const usageService = Context.get(
            services,
            ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
          );
          const config = Context.get(services, ServerConfig.ServerConfig);

          yield* registry.refresh();
          assert.strictEqual(queryCalls, 0);

          yield* usageService.queryUsage(INSTANCE_ID);
          assert.strictEqual(queryCalls, 1);

          const providers = yield* registry.getProviders;
          assert.strictEqual(providers[0]?.subscriptionUsage?.plan, "max");
          assert.strictEqual(providers[0]?.subscriptionUsage?.windows[0]?.usedPercent, 30);

          const cachePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: INSTANCE_ID,
          }).pipe(Effect.provide(services));
          yield* writeProviderStatusCache({
            filePath: cachePath,
            provider: providers[0]!,
          }).pipe(Effect.provide(services));

          const cached = yield* readProviderStatusCache(cachePath).pipe(Effect.provide(services));
          assert.strictEqual(cached?.subscriptionUsage, undefined);
          const hydrated = hydrateCachedProvider({
            cachedProvider: cached!,
            fallbackProvider: makeSnapshot(),
          });
          assert.strictEqual(hydrated.subscriptionUsage, undefined);
        }),
      ),
  );

  it.effect(
    "prevents stale in-flight instance query from overwriting newer instance lock or cache",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gateA = yield* Deferred.make<void>();
          const gateB = yield* Deferred.make<void>();
          const startedA = yield* Deferred.make<void>();
          const startedB = yield* Deferred.make<void>();
          let callsB = 0;

          const harness = yield* makeFakeHarness({
            onQuery: () =>
              Deferred.succeed(startedA, undefined).pipe(
                Effect.andThen(Deferred.await(gateA)),
                Effect.as({
                  checkedAt: "1970-01-01T00:00:01.000Z",
                  source: "manual" as const,
                  plan: "old-instance",
                  windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 11 }],
                }),
              ),
          });

          const services = yield* Layer.build(harness.serviceLayer);
          const service = Context.get(
            services,
            ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
          );

          const fiberA = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.forkChild);
          yield* Deferred.await(startedA);

          const initialList = yield* Ref.get(harness.instancesRef);
          const baseInstance = initialList[0]!;
          const instanceB: ProviderInstance = {
            ...baseInstance,
            querySubscriptionUsage: Effect.suspend(() => {
              callsB += 1;
              return Deferred.succeed(startedB, undefined).pipe(
                Effect.andThen(Deferred.await(gateB)),
                Effect.as({
                  checkedAt: "1970-01-01T00:00:02.000Z",
                  source: "manual" as const,
                  plan: "new-instance",
                  windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: 77 }],
                }),
              );
            }),
          };

          yield* Ref.set(harness.instancesRef, [instanceB]);
          yield* PubSub.publish(harness.changesPubSub, undefined);
          yield* Effect.yieldNow;

          const fiberB1 = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.forkChild);
          yield* Deferred.await(startedB);

          yield* Deferred.succeed(gateA, undefined);
          const resultA = yield* Fiber.join(fiberA);
          assert.strictEqual(resultA.usage.plan, "old-instance");

          // Verify B's in-flight lock was not overwritten by A completing.
          const fiberB2 = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(callsB, 1);

          yield* Deferred.succeed(gateB, undefined);
          const [resultB1, resultB2] = yield* Effect.all([
            Fiber.join(fiberB1),
            Fiber.join(fiberB2),
          ]);
          assert.strictEqual(callsB, 1);
          assert.strictEqual(resultB1.usage.plan, "new-instance");
          assert.strictEqual(resultB2.usage.windows[0]?.usedPercent, 77);
          assert.strictEqual(harness.recordedUpdates.at(-1)?.usage?.plan, "new-instance");
        }),
      ),
  );

  it.effect("clears cached usage and cooldown when provider signs out or switches accounts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeFakeHarness({
          onQuery: (call) =>
            Effect.succeed({
              checkedAt: `1970-01-01T00:00:0${call}.000Z`,
              source: "manual" as const,
              plan: `plan-${call}`,
              windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent: call * 15 }],
            }),
        });
        const services = yield* Layer.build(harness.serviceLayer);
        const service = Context.get(
          services,
          ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
        );

        yield* harness.publishSnapshot(
          makeSnapshot({ auth: { status: "authenticated", email: "a@example.com" } }),
        );
        yield* Effect.yieldNow;

        const first = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(first.cached, false);
        assert.strictEqual(harness.getQueryCalls(), 1);

        // Same instance signs out then back in -> cache & 60s cooldown reset.
        yield* harness.publishSnapshot(makeSnapshot({ auth: { status: "unauthenticated" } }));
        yield* Effect.yieldNow;
        yield* harness.publishSnapshot(
          makeSnapshot({ auth: { status: "authenticated", email: "a@example.com" } }),
        );
        yield* Effect.yieldNow;

        const afterSignIn = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(afterSignIn.cached, false);
        assert.strictEqual(harness.getQueryCalls(), 2);

        // Direct account identity change (email a -> b) also clears cache and notifies registry.
        yield* harness.publishSnapshot(
          makeSnapshot({ auth: { status: "authenticated", email: "b@example.com" } }),
        );
        yield* Effect.yieldNow;
        assert.isNull(harness.recordedUpdates.at(-1)?.usage);

        const switched = yield* service.queryUsage(INSTANCE_ID);
        assert.strictEqual(switched.cached, false);
        assert.strictEqual(harness.getQueryCalls(), 3);
      }),
    ),
  );

  it.effect("interrupts awaiting queryUsage callers when the service scope closes mid-flight", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const harness = yield* makeFakeHarness({
        onQuery: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });

      const innerScope = yield* Scope.make();
      const services = yield* Layer.build(harness.serviceLayer).pipe(Scope.provide(innerScope));
      const service = Context.get(
        services,
        ProviderSubscriptionUsageService.ProviderSubscriptionUsageService,
      );

      const waiter = yield* service.queryUsage(INSTANCE_ID).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(started);

      yield* Scope.close(innerScope, Exit.void);
      const outcome = yield* Fiber.join(waiter);
      assert.isTrue(Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause));
    }),
  );
});
