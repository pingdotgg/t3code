import { describe, it, assert } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import { deterministicUsageResetJitterMs } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "./ProviderHost.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";
import { makeUnavailableUsageLimits } from "./usageLimits.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const fastModeCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const enrichedSnapshot: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: fastModeCapabilities,
    },
  ],
};

const refreshedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshot,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Refreshed provider availability again.",
};

function layerProviderHost(input: {
  readonly runBackgroundWork: boolean;
  readonly settings?: Pick<ProviderHost.ProviderHost["Service"], "settings">["settings"];
  readonly awaitServerReady?: Effect.Effect<void>;
}) {
  return Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: process.cwd(),
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: input.settings ?? {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(input.runBackgroundWork),
      ...(input.awaitServerReady ? { awaitServerReady: input.awaitServerReady } : {}),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
}

const layerAlwaysRunTest = layerProviderHost({ runBackgroundWork: true });

const enrichedSnapshotSecond: ServerProvider = {
  ...refreshedSnapshotSecond,
  checkedAt: "2026-04-10T00:00:04.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    },
  ],
};

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("makeManagedServerProvider", () => {
  it.effect(
    "runs the initial provider check in the background and streams the refreshed snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const checkCalls = yield* Ref.make(0);
          const releaseCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.flatMap(() => Deferred.await(releaseCheck)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          const initial = yield* provider.getSnapshot;
          assert.deepStrictEqual(initial, initialSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, true);

          const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(checkCalls), 1);

          yield* Deferred.succeed(releaseCheck, undefined);

          const updates = Array.from(yield* Fiber.join(updatesFiber));
          const latest = yield* provider.getSnapshot;

          assert.deepStrictEqual(updates, [refreshedSnapshot]);
          assert.deepStrictEqual(latest, refreshedSnapshot);
          assert.strictEqual(yield* provider.isAwaitingFirstCheck!, false);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("holds the first provider check until server startup finishes", () =>
    Effect.gen(function* () {
      const serverReady = yield* Deferred.make<void>();
      const checkStarted = yield* Deferred.make<void>();
      const checkCalls = yield* Ref.make(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(checkCalls, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(checkStarted, undefined)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 hour",
          });

          yield* TestClock.adjust("10 seconds");
          assert.strictEqual(yield* Ref.get(checkCalls), 0);
          assert.deepStrictEqual(yield* provider.getSnapshot, initialSnapshot);
          assert.isTrue(yield* provider.isAwaitingFirstCheck!);

          yield* Deferred.succeed(serverReady, undefined);
          yield* Deferred.await(checkStarted);
          assert.strictEqual(yield* Ref.get(checkCalls), 1);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerProviderHost({
              runBackgroundWork: false,
              awaitServerReady: Deferred.await(serverReady),
            }),
            TestClock.layer(),
          ),
        ),
      );
    }),
  );

  it.effect("skips periodic provider refreshes without foreground provider-status demand", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: () => true,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.as(refreshedSnapshot),
          ),
          refreshInterval: "1 second",
        });

        yield* Deferred.await(initialCheckDone);
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;

        assert.strictEqual(yield* Ref.get(checkCalls), 1);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(layerProviderHost({ runBackgroundWork: false }), TestClock.layer()),
      ),
    ),
  );

  it.effect("stops periodic recovery checks once the snapshot is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const failedSnapshot = { ...refreshedSnapshot, status: "error" as const };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          refreshOnInterval: (snapshot) => snapshot.status === "error",
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseInitialCheck).pipe(
            Effect.andThen(Ref.updateAndGet(checkCalls, (count) => count + 1)),
            Effect.map((count) => (count === 1 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "1 second",
        });
        const updates = yield* provider.streamChanges.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* TestClock.adjust("1 second");

        assert.deepStrictEqual(Array.from(yield* Fiber.join(updates)), [
          failedSnapshot,
          refreshedSnapshot,
        ]);
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "runs each periodic check in its own trace, not the trace that built the provider",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const owner = yield* Effect.makeSpan("owner");
          const checkTraceIds = yield* Queue.unbounded<string>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.currentSpan.pipe(
              Effect.orDie,
              Effect.flatMap((span) => Queue.offer(checkTraceIds, span.traceId)),
              Effect.as(refreshedSnapshot),
            ),
            refreshInterval: "1 second",
          }).pipe(Effect.withParentSpan(owner));
          yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);
          yield* Queue.take(checkTraceIds);

          yield* TestClock.adjust("1 second");
          const first = yield* Queue.take(checkTraceIds);
          yield* TestClock.adjust("1 second");
          const second = yield* Queue.take(checkTraceIds);

          assert.notStrictEqual(first, owner.traceId);
          assert.notStrictEqual(second, owner.traceId);
          assert.notStrictEqual(first, second);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("rechecks a ready provider after one failed periodic check before publishing it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const initialCheckDone = yield* Deferred.make<void>();
        const failedSnapshot: ServerProvider = {
          ...refreshedSnapshot,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: workspace routing discovery timed out.",
        };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 1
                ? Deferred.succeed(initialCheckDone, undefined).pipe(Effect.ignore)
                : Effect.void,
            ),
            Effect.map((count) => (count === 2 ? failedSnapshot : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });
        yield* Deferred.await(initialCheckDone);
        const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
        yield* provider.streamChanges.pipe(
          Stream.runForEach((snapshot) => Ref.update(published, (all) => [...all, snapshot])),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* TestClock.adjust("5 minutes");
        yield* TestClock.adjust("1 minute");

        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        assert.strictEqual((yield* provider.getSnapshot).status, "ready");
        assert.deepStrictEqual(
          (yield* Ref.get(published)).filter((snapshot) => snapshot.status === "error"),
          [],
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect("reruns the provider check when streamed settings change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<TestSettings>({ enabled: true });
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const releaseSettingsCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Ref.get(settingsRef),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : Deferred.await(releaseSettingsCheck).pipe(Effect.as(refreshedSnapshotSecond)),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInitialCheck, undefined);
        yield* Ref.set(settingsRef, { enabled: false });
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.succeed(releaseSettingsCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(latest, refreshedSnapshotSecond);
        assert.strictEqual(yield* Ref.get(checkCalls), 2);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps consuming settings changes after a provider check fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const settingsChanges = yield* PubSub.unbounded<TestSettings>();
        const checkCalls = yield* Ref.make(0);
        const releaseInitialCheck = yield* Deferred.make<void>();
        const thirdCheckStarted = yield* Deferred.make<void>();
        const releaseRecoveredCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.fromPubSub(settingsChanges),
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(releaseInitialCheck).pipe(Effect.as(refreshedSnapshot))
                : count === 2
                  ? Effect.fail(
                      new ServerSettingsError({
                        settingsPath: "/t3/userdata/settings.json",
                        operation: "read-file",
                      }),
                    )
                  : Deferred.succeed(thirdCheckStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseRecoveredCheck)),
                      Effect.as(refreshedSnapshotSecond),
                    ),
            ),
          ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInitialCheck, undefined);

        // The first change fails its provider check; the failed application never
        // advances the stored settings, so the same change still differs next time.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Ref.get(checkCalls), 2);

        // The subscription must survive that failure and retry on the next change;
        // on main the dead consumer never starts the third check and this times out.
        yield* PubSub.publish(settingsChanges, { enabled: false });
        yield* Deferred.await(thirdCheckStarted);
        assert.strictEqual(yield* Ref.get(checkCalls), 3);
        yield* Deferred.succeed(releaseRecoveredCheck, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        assert.deepStrictEqual(updates, [refreshedSnapshot, refreshedSnapshotSecond]);
        assert.deepStrictEqual(yield* provider.getSnapshot, refreshedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("streams supplemental snapshot updates after the base provider check completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const releaseEnrichment = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Deferred.await(releaseCheck).pipe(Effect.as(refreshedSnapshot)),
          enrichSnapshot: ({ publishSnapshot }) =>
            Deferred.await(releaseEnrichment).pipe(
              Effect.flatMap(() => publishSnapshot(enrichedSnapshot)),
            ),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 2).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseCheck, undefined);

        yield* Deferred.succeed(releaseEnrichment, undefined);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [refreshedSnapshot, enrichedSnapshot]);
        assert.deepStrictEqual(latest, enrichedSnapshot);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("keeps a known update through a recheck of the same installed version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const advisory = (currentVersion: string, latestVersion: string | null) => ({
          status: latestVersion === null ? ("unknown" as const) : ("behind_latest" as const),
          currentVersion,
          latestVersion,
          updateCommand: maintenanceCapabilities.update.command,
          canUpdate: true,
          checkedAt: null,
          message: null,
        });
        const installedVersion = yield* Ref.make("1.0.0");
        const enrichments =
          yield* Queue.unbounded<(snapshot: ServerProvider) => Effect.Effect<void>>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          // Like a real probe, this reports the installed version but not the latest one.
          checkProvider: Ref.get(installedVersion).pipe(
            Effect.map((version) => ({
              ...refreshedSnapshot,
              version,
              versionAdvisory: advisory(version, null),
            })),
          ),
          enrichSnapshot: ({ publishSnapshot }) => Queue.offer(enrichments, publishSnapshot),
          refreshInterval: "1 hour",
        });
        const publishFirstEnrichment = yield* Queue.take(enrichments);
        yield* publishFirstEnrichment({
          ...refreshedSnapshot,
          version: "1.0.0",
          versionAdvisory: advisory("1.0.0", "2.0.0"),
        });

        const rechecked = yield* provider.refresh;
        assert.deepStrictEqual(rechecked.versionAdvisory, advisory("1.0.0", "2.0.0"));

        yield* Ref.set(installedVersion, "2.0.0");
        const updated = yield* provider.refresh;
        assert.deepStrictEqual(updated.versionAdvisory, advisory("2.0.0", null));
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("refreshes a disabled provider without resolving maintenance", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const disabledSnapshot = { ...initialSnapshot, enabled: false };
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.die("disabled providers must not look up versions"),
          getSettings: Effect.succeed({ enabled: false }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(disabledSnapshot),
          checkProvider: Effect.succeed(disabledSnapshot),
          refreshInterval: "1 hour",
        });

        assert.deepStrictEqual(yield* provider.refresh, disabledSnapshot);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("ignores stale enrichment callbacks after a newer refresh advances generation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const publishCallbacks: Array<(snapshot: ServerProvider) => Effect.Effect<void>> = [];
        const refreshCount = yield* Ref.make(0);
        const firstCallbackReady = yield* Deferred.make<void>();
        const secondCallbackReady = yield* Deferred.make<void>();
        const allowFirstRefresh = yield* Deferred.make<void>();
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(refreshCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Deferred.await(allowFirstRefresh).pipe(Effect.as(refreshedSnapshot))
                : Effect.succeed(refreshedSnapshotSecond),
            ),
          ),
          enrichSnapshot: ({ publishSnapshot }) =>
            Effect.gen(function* () {
              publishCallbacks.push(publishSnapshot);
              if (publishCallbacks.length === 1) {
                yield* Deferred.succeed(firstCallbackReady, undefined).pipe(Effect.ignore);
              } else if (publishCallbacks.length === 2) {
                yield* Deferred.succeed(secondCallbackReady, undefined).pipe(Effect.ignore);
              }
            }),
          refreshInterval: "1 hour",
        });

        const updatesFiber = yield* Stream.take(provider.streamChanges, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(allowFirstRefresh, undefined);
        yield* Deferred.await(firstCallbackReady);

        yield* provider.refresh;
        yield* Deferred.await(secondCallbackReady);

        yield* publishCallbacks[0]!(enrichedSnapshot);
        yield* publishCallbacks[1]!(enrichedSnapshotSecond);

        const updates = Array.from(yield* Fiber.join(updatesFiber));
        const latest = yield* provider.getSnapshot;

        assert.deepStrictEqual(updates, [
          refreshedSnapshot,
          refreshedSnapshotSecond,
          enrichedSnapshotSecond,
        ]);
        assert.deepStrictEqual(latest, enrichedSnapshotSecond);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect("applies runtime usage updates onto the published snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Effect.succeed({
            ...refreshedSnapshot,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:01.000Z",
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: 20,
                  resetsAt: "2026-04-17T00:00:00.000Z",
                },
              ],
            },
          } satisfies ServerProvider),
          refreshInterval: "1 hour",
        });
        yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);

        const updatesFiber = yield* Stream.take(provider.streamChanges, 1).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 25 }],
          authLabel: "tier-1",
        });
        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:06:00.000Z",
          windows: [],
          authLabel: "tier-2",
        });

        const [update] = Array.from(yield* Fiber.join(updatesFiber));
        assert.strictEqual(update?.auth.label, "tier-1");
        assert.deepStrictEqual(update?.usageLimits, {
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 10 },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 25,
              resetsAt: "2026-04-17T00:00:00.000Z",
            },
          ],
        });
        assert.deepStrictEqual(yield* provider.getSnapshot, update);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "refreshUsage uses checkUsageLimits directly without probing provider or maintenance",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const providerChecks = yield* Ref.make(0);
          const usageChecks = yield* Ref.make(0);
          const updatedLimits = {
            checkedAt: "2026-04-10T00:05:00.000Z",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 42 }],
          } as const;
          const switchedFailure = {
            checkedAt: "2026-04-10T00:06:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" as const },
          };
          const probeResults = yield* Ref.make<
            ReadonlyArray<{
              readonly usageLimits: ServerProvider["usageLimits"];
              readonly auth: { readonly email: string; readonly label?: string };
            }>
          >([
            { usageLimits: updatedLimits, auth: { email: "a@example.com", label: "Pro" } },
            { usageLimits: switchedFailure, auth: { email: "b@example.com" } },
          ]);
          const staleEnrichment = yield* Deferred.make<() => Effect.Effect<void>>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.die("usage refresh must not resolve maintenance"),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.update(providerChecks, (count) => count + 1).pipe(
              Effect.as({
                ...refreshedSnapshot,
                auth: { status: "authenticated", email: "a@example.com", label: "Plus" },
                usageLimits: {
                  checkedAt: "2026-04-10T00:00:01.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported" },
                },
              }),
            ),
            checkUsageLimits: Ref.update(usageChecks, (count) => count + 1).pipe(
              Effect.andThen(Ref.modify(probeResults, ([head, ...rest]) => [head, rest] as const)),
            ),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Deferred.succeed(staleEnrichment, () => publishSnapshot(snapshot)),
            refreshOnInterval: false,
          });
          yield* Stream.take(provider.streamChanges, 1).pipe(Stream.runDrain);
          yield* provider.refreshUsage!();
          assert.strictEqual(yield* Ref.get(providerChecks), 1);
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          const sameAccount = yield* provider.getSnapshot;
          assert.deepStrictEqual(sameAccount.usageLimits, updatedLimits);
          assert.strictEqual(sameAccount.auth.label, "Pro");
          yield* provider.refreshUsage!();
          const switched = yield* provider.getSnapshot;
          assert.strictEqual(switched.auth.email, "b@example.com");
          assert.deepStrictEqual(switched.usageLimits, switchedFailure);
          yield* (yield* Deferred.await(staleEnrichment))();
          assert.strictEqual((yield* provider.getSnapshot).auth.email, "b@example.com");
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "awaits one-shot enrichment on explicit refresh without publishing an un-enriched snapshot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const enrichCalls = yield* Ref.make(0);
          const secondEnrichStarted = yield* Deferred.make<void>();
          const releaseSecondEnrich = yield* Deferred.make<void>();
          const behindAdvisory = {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "2.0.0",
            updateCommand: "npm install -g @openai/codex@latest",
            canUpdate: true,
            canInstallVersion: true,
            checkedAt: "2026-04-10T00:00:02.000Z",
            message: "Install the update now or review provider settings.",
          } as const;
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed({ ...refreshedSnapshot, version: "1.0.0" }),
            refreshOnInterval: false,
            awaitEnrichmentOnRefresh: true,
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Effect.gen(function* () {
                const call = yield* Ref.updateAndGet(enrichCalls, (n) => n + 1);
                if (call === 1) {
                  yield* publishSnapshot({
                    ...snapshot,
                    versionAdvisory: {
                      ...behindAdvisory,
                      status: "current",
                      latestVersion: "1.0.0",
                      message: null,
                    },
                  });
                  return;
                }
                yield* Deferred.succeed(secondEnrichStarted, undefined);
                yield* Deferred.await(releaseSecondEnrich);
                yield* publishSnapshot({ ...snapshot, versionAdvisory: behindAdvisory });
              }),
          });
          yield* provider.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.versionAdvisory?.status === "current"),
            Stream.take(1),
            Stream.runDrain,
          );

          const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
          const behindPublished = yield* Deferred.make<void>();
          yield* provider.streamChanges.pipe(
            Stream.runForEach((snapshot) =>
              Ref.update(published, (all) => [...all, snapshot]).pipe(
                Effect.andThen(
                  snapshot.versionAdvisory?.status === "behind_latest"
                    ? Deferred.succeed(behindPublished, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const refresh = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(secondEnrichStarted);
          assert.isUndefined(refresh.pollUnsafe());
          assert.deepStrictEqual(yield* Ref.get(published), []);

          yield* Deferred.succeed(releaseSecondEnrich, undefined);
          const refreshed = yield* Fiber.join(refresh);
          assert.deepStrictEqual(refreshed.versionAdvisory, behindAdvisory);
          yield* Deferred.await(behindPublished);
          assert.deepStrictEqual(
            (yield* Ref.get(published)).map((snapshot) => snapshot.versionAdvisory),
            [behindAdvisory],
          );
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "completes an overlapping explicit refresh when a newer refresh supersedes its enrichment",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const probeCalls = yield* Ref.make(0);
          const initialEnrichDone = yield* Deferred.make<void>();
          const firstEnrichStarted = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Ref.updateAndGet(probeCalls, (n) => n + 1).pipe(
              Effect.map((call) => ({
                ...refreshedSnapshot,
                version: `1.0.${call}`,
              })),
            ),
            refreshOnInterval: false,
            awaitEnrichmentOnRefresh: true,
            enrichSnapshot: ({ snapshot, publishSnapshot }) => {
              if (snapshot.version === "1.0.2") {
                return Deferred.succeed(firstEnrichStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                );
              }
              if (snapshot.version === "1.0.4") {
                return Effect.never;
              }
              return publishSnapshot({
                ...snapshot,
                versionAdvisory: {
                  status: "behind_latest",
                  currentVersion: snapshot.version,
                  latestVersion: "2.0.0",
                  updateCommand: "npm install -g @openai/codex@latest",
                  canUpdate: true,
                  canInstallVersion: true,
                  checkedAt: "2026-04-10T00:00:02.000Z",
                  message: "Update available.",
                },
              }).pipe(Effect.andThen(Deferred.succeed(initialEnrichDone, undefined)));
            },
          });
          yield* Deferred.await(initialEnrichDone);

          // Case 1: first enrichment is actively running when the second refresh supersedes it.
          const first = yield* Effect.forkChild(provider.refresh, { startImmediately: true });
          yield* Deferred.await(firstEnrichStarted);
          assert.isUndefined(first.pollUnsafe());
          const secondSnapshot = yield* provider.refresh;
          const firstSnapshot = yield* Fiber.join(first);
          assert.strictEqual(firstSnapshot.version, "1.0.3");
          assert.strictEqual(secondSnapshot.version, "1.0.3");
          assert.strictEqual(firstSnapshot.versionAdvisory?.currentVersion, "1.0.3");
          assert.strictEqual(secondSnapshot.versionAdvisory?.currentVersion, "1.0.3");

          // Case 2: back-to-back refreshes where the newer one can interrupt the earlier
          // enrichment fiber before its `onExit` handler runs; 1.0.4 never finishes on its own.
          const third = yield* Effect.forkChild(provider.refresh, { startImmediately: true });
          const fourth = yield* Effect.forkChild(provider.refresh, { startImmediately: true });
          const [thirdSnapshot, fourthSnapshot] = yield* Effect.all([
            Fiber.join(third),
            Fiber.join(fourth),
          ]);
          assert.strictEqual(thirdSnapshot.version, "1.0.5");
          assert.strictEqual(fourthSnapshot.version, "1.0.5");
          assert.strictEqual(thirdSnapshot.versionAdvisory?.currentVersion, "1.0.5");
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "publishes the probed snapshot when one-shot enrichment skips publishing or times out, without letting an older refresh flush a newer one",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const modeRef = yield* Ref.make<"noop" | "hang" | "gated" | "final-hang">("noop");
          const hungEnrichStarted = yield* Deferred.make<void>();
          const finalHangStarted = yield* Deferred.make<void>();
          const gatedEnrichStarted = yield* Deferred.make<void>();
          const releaseGatedEnrich = yield* Deferred.make<void>();
          const behindAdvisory = {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "2.0.0",
            updateCommand: "npm install -g @openai/codex@latest",
            canUpdate: true,
            canInstallVersion: true,
            checkedAt: "2026-04-10T00:00:02.000Z",
            message: "Update available.",
          } as const;
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed({ ...refreshedSnapshot, version: "1.0.0" }),
            refreshOnInterval: false,
            awaitEnrichmentOnRefresh: true,
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Effect.gen(function* () {
                const mode = yield* Ref.get(modeRef);
                if (mode === "noop") {
                  return;
                }
                if (mode === "hang") {
                  yield* Deferred.succeed(hungEnrichStarted, undefined);
                  return yield* Effect.never;
                }
                if (mode === "final-hang") {
                  yield* Deferred.succeed(finalHangStarted, undefined);
                  return yield* Effect.never;
                }
                yield* Deferred.succeed(gatedEnrichStarted, undefined);
                yield* Deferred.await(releaseGatedEnrich);
                yield* publishSnapshot({ ...snapshot, versionAdvisory: behindAdvisory });
              }),
          });
          yield* provider.streamChanges.pipe(Stream.take(1), Stream.runDrain);

          const baseSnapshot = { ...refreshedSnapshot, version: "1.0.0" };

          // Enrichment exits without publishing -> pending snapshot is published on exit.
          const noopPublished = yield* provider.streamChanges.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          assert.deepStrictEqual(yield* provider.refresh, baseSnapshot);
          assert.deepStrictEqual(Array.from(yield* Fiber.join(noopPublished)), [baseSnapshot]);

          // Refresh A hangs for 24s, then Refresh B replaces it; advancing past A's original 25s
          // mark must not flush B's pending probe before B finishes.
          yield* Ref.set(modeRef, "hang");
          const publishedDuringReplacement = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
          const replacementPublished = yield* Deferred.make<void>();
          yield* provider.streamChanges.pipe(
            Stream.runForEach((snapshot) =>
              Ref.update(publishedDuringReplacement, (all) => [...all, snapshot]).pipe(
                Effect.andThen(
                  snapshot.versionAdvisory?.status === "behind_latest"
                    ? Deferred.succeed(replacementPublished, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
            ),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;

          const refreshA = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(hungEnrichStarted);
          yield* TestClock.adjust("24 seconds");
          assert.isUndefined(refreshA.pollUnsafe());

          yield* Ref.set(modeRef, "gated");
          const refreshB = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(gatedEnrichStarted);

          // 2s later (t = 26s, past A's original 25s deadline), B still has its own 25s window.
          yield* TestClock.adjust("2 seconds");
          assert.isUndefined(refreshA.pollUnsafe());
          assert.isUndefined(refreshB.pollUnsafe());
          assert.deepStrictEqual(yield* Ref.get(publishedDuringReplacement), []);

          yield* Deferred.succeed(releaseGatedEnrich, undefined);
          const [snapshotA, snapshotB] = yield* Effect.all([
            Fiber.join(refreshA),
            Fiber.join(refreshB),
          ]);
          yield* Deferred.await(replacementPublished);
          assert.deepStrictEqual(snapshotA.versionAdvisory, behindAdvisory);
          assert.deepStrictEqual(snapshotB.versionAdvisory, behindAdvisory);
          assert.deepStrictEqual(
            (yield* Ref.get(publishedDuringReplacement)).map((s) => s.versionAdvisory),
            [behindAdvisory],
          );

          // When the active enrichment itself hangs for the full 25s, refresh times out and publishes.
          yield* Ref.set(modeRef, "final-hang");
          const timeoutPublished = yield* provider.streamChanges.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          const hungRefresh = yield* provider.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(finalHangStarted);
          yield* TestClock.adjust("24 seconds");
          assert.isUndefined(hungRefresh.pollUnsafe());
          yield* TestClock.adjust("1 second");
          assert.deepStrictEqual(yield* Fiber.join(hungRefresh), {
            ...baseSnapshot,
            versionAdvisory: behindAdvisory,
          });
          assert.deepStrictEqual(Array.from(yield* Fiber.join(timeoutPublished)), [
            { ...baseSnapshot, versionAdvisory: behindAdvisory },
          ]);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "does not block explicit refresh by default and supports signalEnriched for long-lived streams",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const streamOnly = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed(refreshedSnapshot),
            refreshOnInterval: false,
            enrichSnapshot: () => Effect.never,
          });
          yield* streamOnly.streamChanges.pipe(Stream.take(1), Stream.runDrain);
          assert.deepStrictEqual(yield* streamOnly.refresh, refreshedSnapshot);

          const behindAdvisory = {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "2.0.0",
            updateCommand: "npm install -g @openai/codex@latest",
            canUpdate: true,
            canInstallVersion: true,
            checkedAt: "2026-04-10T00:00:02.000Z",
            message: "Update available.",
          } as const;
          const hybrid = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Effect.succeed({ ...refreshedSnapshot, version: "1.0.0" }),
            refreshOnInterval: false,
            awaitEnrichmentOnRefresh: true,
            enrichSnapshot: ({ snapshot, publishSnapshot, signalEnriched }) =>
              Effect.all(
                [
                  publishSnapshot({ ...snapshot, versionAdvisory: behindAdvisory }).pipe(
                    Effect.andThen(signalEnriched),
                  ),
                  Effect.never,
                ],
                { concurrency: "unbounded", discard: true },
              ),
          });
          yield* hybrid.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.versionAdvisory?.status === "behind_latest"),
            Stream.take(1),
            Stream.runDrain,
          );
          const refreshed = yield* hybrid.refresh;
          assert.deepStrictEqual(refreshed.versionAdvisory, behindAdvisory);
        }),
      ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  it.effect(
    "fires a one-shot usage refresh after resetsAt + jitter even when refreshOnInterval is false",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const t0 = Date.parse("2026-04-10T10:00:00.000Z");
          const resetsAt1 = isoAt(t0 + 60 * 60_000);
          const resetsAt2 = isoAt(t0 + 7 * 24 * 60 * 60_000);
          const jitterMs = deterministicUsageResetJitterMs(refreshedSnapshot.instanceId);
          yield* TestClock.setTime(t0);

          const providerChecks = yield* Ref.make(0);
          const usageChecks = yield* Ref.make(0);
          const releaseInitialCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Deferred.await(releaseInitialCheck).pipe(
              Effect.andThen(Ref.update(providerChecks, (count) => count + 1)),
              Effect.as({
                ...refreshedSnapshot,
                checkedAt: isoAt(t0),
                usageLimits: {
                  checkedAt: isoAt(t0),
                  windows: [
                    {
                      id: "secondary",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: resetsAt1,
                    },
                  ],
                },
              }),
            ),
            checkUsageLimits: Effect.gen(function* () {
              yield* Ref.update(usageChecks, (count) => count + 1);
              const nowMs = yield* Clock.currentTimeMillis;
              return {
                checkedAt: isoAt(nowMs),
                windows: [
                  {
                    id: "secondary",
                    kind: "weekly" as const,
                    label: "Weekly",
                    usedPercent: 0,
                    resetsAt: resetsAt2,
                  },
                ],
              };
            }),
            refreshOnInterval: () => false,
          });

          const published = yield* Queue.unbounded<ServerProvider>();
          yield* Effect.forkChild(
            provider.streamChanges.pipe(
              Stream.runForEach((snapshot) => Queue.offer(published, snapshot)),
            ),
            { startImmediately: true },
          );
          yield* Deferred.succeed(releaseInitialCheck, undefined);
          const initialPublished = yield* Queue.take(published);
          assert.strictEqual(initialPublished.usageLimits?.windows[0]?.usedPercent, 100);

          // At T0 + 1h and right before jitter elapses, no refresh has fired yet.
          yield* TestClock.adjust("1 hour");
          assert.strictEqual(yield* Ref.get(usageChecks), 0);
          yield* TestClock.adjust(Duration.millis(jitterMs - 1));
          assert.strictEqual(yield* Ref.get(usageChecks), 0);

          // Crossing T0 + 1h + jitter fires a single one-shot usage refresh.
          yield* TestClock.adjust(Duration.millis(1));
          const refreshedPublished = yield* Queue.take(published);
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          assert.strictEqual(yield* Ref.get(providerChecks), 1);
          assert.strictEqual(refreshedPublished.usageLimits?.windows[0]?.usedPercent, 0);
          assert.strictEqual(refreshedPublished.usageLimits?.windows[0]?.resetsAt, resetsAt2);

          // Advancing another 2 hours triggers zero additional calls.
          yield* TestClock.adjust("2 hours");
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          assert.strictEqual(yield* Ref.get(providerChecks), 1);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "retains last good bars with lastRefreshFailedAt and retries with capped exponential backoff until recovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const t0 = Date.parse("2026-04-10T10:00:00.000Z");
          const initialCheckedAt = isoAt(t0);
          const resetsAt1 = isoAt(t0 + 60 * 60_000);
          const resetsAt2 = isoAt(t0 + 7 * 24 * 60 * 60_000);
          const jitterMs = deterministicUsageResetJitterMs(refreshedSnapshot.instanceId);
          yield* TestClock.setTime(t0);

          const initialWindows = [
            {
              id: "secondary",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100,
              resetsAt: resetsAt1,
            },
          ];
          const usageChecks = yield* Ref.make(0);
          const releaseInitialCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Deferred.await(releaseInitialCheck).pipe(
              Effect.as({
                ...refreshedSnapshot,
                checkedAt: initialCheckedAt,
                usageLimits: {
                  checkedAt: initialCheckedAt,
                  windows: initialWindows,
                },
              }),
            ),
            checkUsageLimits: Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(usageChecks, (count) => count + 1);
              const nowIso = isoAt(yield* Clock.currentTimeMillis);
              if (attempt <= 6) {
                return makeUnavailableUsageLimits({ checkedAt: nowIso, reason: "probeFailed" });
              }
              return {
                checkedAt: nowIso,
                windows: [
                  {
                    id: "secondary",
                    kind: "weekly" as const,
                    label: "Weekly",
                    usedPercent: 0,
                    resetsAt: resetsAt2,
                  },
                ],
              };
            }),
            refreshOnInterval: () => false,
          });

          const published = yield* Queue.unbounded<ServerProvider>();
          yield* Effect.forkChild(
            provider.streamChanges.pipe(
              Stream.runForEach((snapshot) => Queue.offer(published, snapshot)),
            ),
            { startImmediately: true },
          );
          yield* Deferred.succeed(releaseInitialCheck, undefined);
          yield* Queue.take(published);

          // Attempt 1 fails at T0 + 1h + jitter -> keeps bars + original checkedAt, stamps lastRefreshFailedAt.
          yield* TestClock.adjust(Duration.millis(60 * 60_000 + jitterMs));
          const firstFailedAt = isoAt(t0 + 60 * 60_000 + jitterMs);
          const afterFirstFailure = yield* Queue.take(published);
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          assert.deepStrictEqual(afterFirstFailure.usageLimits?.windows, initialWindows);
          assert.strictEqual(afterFirstFailure.usageLimits?.checkedAt, initialCheckedAt);
          assert.strictEqual(afterFirstFailure.usageLimits?.lastRefreshFailedAt, firstFailedAt);

          // Exponential backoff schedule: 30s -> 60s -> 120s -> 240s -> 480s -> 900s (15m cap).
          // Consecutive failures keep the original lastRefreshFailedAt stamp without republishing churn.
          const expectedBackoffsMs = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000] as const;
          let expectedAttempt = 1;
          for (const backoffMs of expectedBackoffsMs) {
            yield* TestClock.adjust(Duration.millis(backoffMs - 1));
            assert.strictEqual(yield* Ref.get(usageChecks), expectedAttempt);
            yield* TestClock.adjust(Duration.millis(1));
            expectedAttempt += 1;
            assert.strictEqual(yield* Ref.get(usageChecks), expectedAttempt);
            if (expectedAttempt <= 6) {
              const current = yield* provider.getSnapshot;
              assert.deepStrictEqual(current.usageLimits?.windows, initialWindows);
              assert.strictEqual(current.usageLimits?.checkedAt, initialCheckedAt);
              assert.strictEqual(current.usageLimits?.lastRefreshFailedAt, firstFailedAt);
            } else {
              const nextPublished = yield* Queue.take(published);
              assert.strictEqual(nextPublished.usageLimits?.windows[0]?.usedPercent, 0);
              assert.strictEqual(nextPublished.usageLimits?.windows[0]?.resetsAt, resetsAt2);
              assert.isUndefined(nextPublished.usageLimits?.lastRefreshFailedAt);
            }
          }

          // After recovery, retries stop completely.
          yield* TestClock.adjust("1 hour");
          assert.strictEqual(yield* Ref.get(usageChecks), 7);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "cancels the pending expired-reset refresh when a turn or manual refresh already updated the window",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const t0 = Date.parse("2026-04-10T10:00:00.000Z");
          const resetsAt1 = isoAt(t0 + 60 * 60_000);
          const resetsAt2 = isoAt(t0 + 5 * 60 * 60_000);
          const resetsAt3 = isoAt(t0 + 7 * 24 * 60 * 60_000);
          const jitterMs = deterministicUsageResetJitterMs(refreshedSnapshot.instanceId);
          yield* TestClock.setTime(t0);

          const usageChecks = yield* Ref.make(0);
          const releaseInitialCheck = yield* Deferred.make<void>();
          const provider = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(initialSnapshot),
            checkProvider: Deferred.await(releaseInitialCheck).pipe(
              Effect.as({
                ...refreshedSnapshot,
                checkedAt: isoAt(t0),
                usageLimits: {
                  checkedAt: isoAt(t0),
                  windows: [
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "Session",
                      usedPercent: 100,
                      resetsAt: resetsAt1,
                    },
                  ],
                },
              }),
            ),
            checkUsageLimits: Effect.gen(function* () {
              yield* Ref.update(usageChecks, (count) => count + 1);
              const nowIso = isoAt(yield* Clock.currentTimeMillis);
              return {
                checkedAt: nowIso,
                windows: [
                  {
                    id: "five_hour",
                    kind: "session" as const,
                    label: "Session",
                    usedPercent: 0,
                    resetsAt: resetsAt3,
                  },
                ],
              };
            }),
            refreshOnInterval: () => false,
          });

          const published = yield* Queue.unbounded<ServerProvider>();
          yield* Effect.forkChild(
            provider.streamChanges.pipe(
              Stream.runForEach((snapshot) => Queue.offer(published, snapshot)),
            ),
            { startImmediately: true },
          );
          yield* Deferred.succeed(releaseInitialCheck, undefined);
          yield* Queue.take(published);

          // Case 1: a turn update moves resetsAt before T0 + 1h + jitter -> old timer is cancelled.
          yield* TestClock.adjust("30 minutes");
          yield* provider.applyUsageLimits({
            checkedAt: isoAt(t0 + 30 * 60_000),
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 10,
                resetsAt: resetsAt2,
              },
            ],
          });
          yield* Queue.take(published);

          yield* TestClock.adjust(Duration.millis(30 * 60_000 + jitterMs + 1_000));
          assert.strictEqual(yield* Ref.get(usageChecks), 0);

          // Case 2: a manual refreshUsage before resetsAt2 + jitter cancels the resetAt2 timer too.
          yield* provider.refreshUsage!();
          const manuallyRefreshed = yield* Queue.take(published);
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
          assert.strictEqual(manuallyRefreshed.usageLimits?.windows[0]?.resetsAt, resetsAt3);

          // Passing resetsAt2 + jitter does not trigger a duplicate call.
          yield* TestClock.adjust(Duration.millis(4 * 60 * 60_000 + jitterMs + 1_000));
          assert.strictEqual(yield* Ref.get(usageChecks), 1);
        }),
      ).pipe(Effect.provide(Layer.mergeAll(layerAlwaysRunTest, TestClock.layer()))),
  );

  it.effect(
    "defers expired-reset refreshes while inactive without backoff and supports refreshExpiredUsageLimits + complete lastRefreshFailedAt",
    () =>
      Effect.gen(function* () {
        const activeRef = yield* Ref.make(false);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const t0 = Date.parse("2026-04-10T10:00:00.000Z");
            const resetsAt1 = isoAt(t0 + 60 * 60_000);
            const resetsAt2 = isoAt(t0 + 7 * 24 * 60 * 60_000);
            const jitterMs = deterministicUsageResetJitterMs(refreshedSnapshot.instanceId);
            yield* TestClock.setTime(t0);

            const customRefreshes = yield* Ref.make(0);
            const releaseInitialCheck = yield* Deferred.make<void>();
            let providerRef: Effect.Success<ReturnType<typeof makeManagedServerProvider>>;

            const provider = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(initialSnapshot),
              checkProvider: Deferred.await(releaseInitialCheck).pipe(
                Effect.as({
                  ...refreshedSnapshot,
                  checkedAt: isoAt(t0),
                  usageLimits: {
                    checkedAt: isoAt(t0),
                    windows: [
                      {
                        id: "secondary",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 100,
                        resetsAt: resetsAt1,
                      },
                    ],
                  },
                }),
              ),
              refreshExpiredUsageLimits: Effect.gen(function* () {
                const call = yield* Ref.updateAndGet(customRefreshes, (count) => count + 1);
                const nowIso = isoAt(yield* Clock.currentTimeMillis);
                if (call === 1) {
                  yield* providerRef.applyUsageLimits({
                    checkedAt: isoAt(t0),
                    complete: true,
                    lastRefreshFailedAt: nowIso,
                    windows: [
                      {
                        id: "secondary",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 100,
                        resetsAt: resetsAt1,
                      },
                    ],
                  });
                  return;
                }
                yield* providerRef.applyUsageLimits({
                  checkedAt: nowIso,
                  complete: true,
                  windows: [
                    {
                      id: "secondary",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 0,
                      resetsAt: resetsAt2,
                    },
                  ],
                });
              }),
              refreshOnInterval: () => false,
            });
            providerRef = provider;

            const published = yield* Queue.unbounded<ServerProvider>();
            yield* Effect.forkChild(
              provider.streamChanges.pipe(
                Stream.runForEach((snapshot) => Queue.offer(published, snapshot)),
              ),
              { startImmediately: true },
            );
            yield* Deferred.succeed(releaseInitialCheck, undefined);
            yield* Queue.take(published);

            // While inactive, crossing resetsAt + jitter defers by 60s without incrementing backoff.
            yield* TestClock.adjust(Duration.millis(60 * 60_000 + jitterMs));
            assert.strictEqual(yield* Ref.get(customRefreshes), 0);

            yield* Ref.set(activeRef, true);
            yield* TestClock.adjust("59 seconds");
            assert.strictEqual(yield* Ref.get(customRefreshes), 0);
            yield* TestClock.adjust("1 second");

            const stamped = yield* Queue.take(published);
            assert.strictEqual(yield* Ref.get(customRefreshes), 1);
            assert.strictEqual(
              stamped.usageLimits?.lastRefreshFailedAt,
              isoAt(t0 + 60 * 60_000 + jitterMs + 60_000),
            );

            // First real failure still uses initial 30s backoff (inactive defer did not escalate it).
            yield* TestClock.adjust("29 seconds");
            assert.strictEqual(yield* Ref.get(customRefreshes), 1);
            yield* TestClock.adjust("1 second");
            const recovered = yield* Queue.take(published);
            assert.strictEqual(yield* Ref.get(customRefreshes), 2);
            assert.strictEqual(recovered.usageLimits?.windows[0]?.usedPercent, 0);
            assert.isUndefined(recovered.usageLimits?.lastRefreshFailedAt);
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                ProviderHost.ProviderHost,
                ProviderHost.ProviderHost.of({
                  compatibility: () => Effect.undefined,
                  paths: {
                    cwd: process.cwd(),
                    baseDir: "/t3",
                    stateDir: "/t3/userdata",
                    providerStatusCacheDir: "/t3/caches",
                    attachmentsDir: "/t3/userdata/attachments",
                  },
                  settings: {
                    get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                    withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                    changes: Stream.empty,
                    subscribe: Effect.succeed(Stream.empty),
                  },
                  shouldRunBackgroundWork: () => Ref.get(activeRef),
                  resolveAttachmentPath: () => null,
                  credentials: () => Effect.die("unused"),
                }),
              ),
              TestClock.layer(),
            ),
          ),
        );
      }),
  );
});
