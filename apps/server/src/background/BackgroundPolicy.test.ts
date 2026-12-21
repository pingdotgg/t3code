import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  RpcClientId,
  type BackgroundActivityProfile,
  type HostPowerSnapshot,
  type ClientActivityReportInput,
} from "@t3tools/contracts";
import { getBackgroundActivityPresetSettings } from "@t3tools/shared/backgroundActivitySettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundPolicy from "./BackgroundPolicy.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

const TEST_NOW = DateTime.makeUnsafe("2026-05-13T00:00:00.000Z");

const nominalHostPower: HostPowerSnapshot = {
  source: "unknown",
  idle: "unknown",
  idleSeconds: null,
  locked: "unknown",
  suspended: false,
  onBattery: "unknown",
  lowPowerMode: "unknown",
  thermalState: "unknown",
  stale: true,
  updatedAt: TEST_NOW,
};

function makeReport(overrides: Partial<ClientActivityReportInput> = {}): ClientActivityReportInput {
  return {
    clientId: "client-1",
    clientKind: "web",
    visible: true,
    focused: true,
    recentlyInteracted: true,
    scopes: [{ type: "vcs-status", cwd: "/repo" }],
    ttlMs: 45_000,
    observedAt: TEST_NOW,
    ...overrides,
  };
}

function hostPowerLayer(hostPower: HostPowerSnapshot) {
  return Layer.effect(
    HostPowerMonitor.HostPowerMonitor,
    Effect.gen(function* () {
      const changes = yield* PubSub.sliding<HostPowerSnapshot>(1);
      let snapshot = hostPower;
      return HostPowerMonitor.HostPowerMonitor.of({
        snapshot: Effect.sync(() => snapshot),
        report: (next) =>
          Effect.sync(() => {
            snapshot = next;
          }).pipe(Effect.andThen(PubSub.publish(changes, next)), Effect.asVoid),
        streamChanges: Stream.fromPubSub(changes),
      });
    }),
  );
}

function layerFor(
  hostPower: HostPowerSnapshot,
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) {
  return BackgroundPolicy.layer.pipe(
    Layer.provide(
      Layer.merge(hostPowerLayer(hostPower), ServerSettings.layerTest(settingsOverrides)),
    ),
  );
}

describe("BackgroundPolicy", () => {
  it.effect("removes all leases for a disconnected websocket connection", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport(),
      );
      yield* policy.removeRpcClient(AuthSessionId.make("session-1"), RpcClientId.make(1));

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 0);
      assert.deepStrictEqual(snapshot.activeScopeKeys, []);
      assert.equal(snapshot.shouldRunOpportunisticWork, false);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("keeps leases from another session when rpc client ids are reused", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const rpcClientId = RpcClientId.make(1);
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        rpcClientId,
        makeReport({ clientId: "client-1" }),
      );
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-2"),
        rpcClientId,
        makeReport({ clientId: "client-2" }),
      );

      yield* policy.removeRpcClient(AuthSessionId.make("session-1"), rpcClientId);

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 1);
      assert.equal(snapshot.leases[0]?.sessionId, AuthSessionId.make("session-2"));
      assert.equal(snapshot.leases[0]?.clientId, "client-2");
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("host work follows host constraints without any client lease", () =>
    Effect.gen(function* () {
      const nominal = yield* BackgroundPolicy.BackgroundPolicy.pipe(
        Effect.provide(layerFor({ ...nominalHostPower, stale: false })),
      );
      assert.equal(yield* nominal.shouldRunHostWork, true);
      const locked = yield* BackgroundPolicy.BackgroundPolicy.pipe(
        Effect.provide(layerFor({ ...nominalHostPower, locked: "true", stale: false })),
      );
      assert.equal(yield* locked.shouldRunHostWork, false);
    }),
  );

  it.effect("keeps background demand visible while preventing scoped work", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport({ focused: false, visible: false }),
      );

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 0);
      assert.deepStrictEqual(snapshot.activeScopeKeys, ["vcs-status:/repo"]);
      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), false);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect(
    "performance profile keeps scoped work active for renewed hidden leases until expiry",
    () =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        const scope = { type: "vcs-status", cwd: "/repo" } as const;
        const hiddenReport = makeReport({
          visible: false,
          focused: false,
          recentlyInteracted: false,
          appState: "background",
          ttlMs: 120_000,
        });

        yield* policy.reportClientActivity(
          AuthSessionId.make("session-1"),
          RpcClientId.make(1),
          hiddenReport,
        );
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* TestClock.adjust("75 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* policy.reportClientActivity(
          AuthSessionId.make("session-1"),
          RpcClientId.make(1),
          hiddenReport,
        );
        yield* TestClock.adjust("75 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        yield* TestClock.adjust("50 seconds");
        assert.equal(yield* policy.shouldRunScopeWork(scope), false);
      }).pipe(
        Effect.provide(layerFor(nominalHostPower, { backgroundActivityProfile: "performance" })),
      ),
  );

  it.effect("keeps scoped work active after a recently used visible window loses focus", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport({ focused: false, recentlyInteracted: true }),
      );

      const snapshot = yield* policy.snapshot;
      assert.equal(snapshot.activeForegroundLeaseCount, 1);
      assert.equal(snapshot.shouldRunOpportunisticWork, true);
      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), true);
    }).pipe(Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("battery saver profile pauses scoped work on battery", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport(),
      );

      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), false);
    }).pipe(
      Effect.provide(
        layerFor(
          {
            ...nominalHostPower,
            onBattery: "true",
            stale: false,
          },
          { backgroundActivityProfile: "battery-saver" },
        ),
      ),
    ),
  );

  it.effect(
    "keeps the chosen base profile and hidden-client policy when custom values match another preset",
    () =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        const scope = { type: "vcs-status", cwd: "/repo" } as const;
        yield* policy.reportClientActivity(
          AuthSessionId.make("session-1"),
          RpcClientId.make(1),
          makeReport({ visible: false, focused: false, recentlyInteracted: false }),
        );

        const overridesFor = (profile: BackgroundActivityProfile) => {
          const { profile: _profile, ...overrides } = getBackgroundActivityPresetSettings(profile);
          return overrides;
        };

        // Tuning Balanced to match Performance keeps Balanced active for hidden clients.
        yield* settingsService.updateSettings({
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: overridesFor("performance"),
          },
        });
        const balancedAsPerf = yield* settingsService.getSettings;
        assert.equal(balancedAsPerf.backgroundActivity.profile, "custom");
        assert.equal(balancedAsPerf.backgroundActivity.baseProfile, "balanced");
        assert.equal(balancedAsPerf.backgroundActivityProfile, "balanced");
        assert.equal(yield* policy.shouldRunScopeWork(scope), false);

        // Switching Shared policy to Performance with those values collapses to Performance.
        yield* settingsService.updateSettings({
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "performance",
            overrides: overridesFor("performance"),
          },
        });
        const collapsedPerf = yield* settingsService.getSettings;
        assert.deepStrictEqual(collapsedPerf.backgroundActivity, {
          schemaVersion: 1,
          profile: "performance",
          overrides: {},
        });
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        // Tuning Performance to match Balanced keeps Performance active for hidden clients.
        yield* settingsService.updateSettings({
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "performance",
            overrides: overridesFor("balanced"),
          },
        });
        const perfAsBalanced = yield* settingsService.getSettings;
        assert.equal(perfAsBalanced.backgroundActivity.profile, "custom");
        assert.equal(perfAsBalanced.backgroundActivity.baseProfile, "performance");
        assert.equal(perfAsBalanced.backgroundActivityProfile, "performance");
        assert.equal(yield* policy.shouldRunScopeWork(scope), true);

        // Switching Shared policy back to Balanced collapses cleanly.
        yield* settingsService.updateSettings({
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: overridesFor("balanced"),
          },
        });
        const collapsedBalanced = yield* settingsService.getSettings;
        assert.deepStrictEqual(collapsedBalanced.backgroundActivity, {
          schemaVersion: 1,
          profile: "balanced",
          overrides: {},
        });
        assert.equal(yield* policy.shouldRunScopeWork(scope), false);
      }).pipe(
        Effect.provide(
          BackgroundPolicy.layer.pipe(
            Layer.provideMerge(
              Layer.merge(hostPowerLayer(nominalHostPower), ServerSettings.layerTest()),
            ),
          ),
        ),
      ),
  );
});
