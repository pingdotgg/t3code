import { assert, describe, it } from "@effect/vitest";
import type { HostPowerSnapshot, ClientActivityReportInput } from "@t3tools/contracts/background";
import { AuthSessionId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

function layerFor(
  hostPower: HostPowerSnapshot,
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) {
  const layerHost = Layer.effect(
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
  return BackgroundPolicy.layer.pipe(
    Layer.provideMerge(Layer.merge(layerHost, ServerSettings.layerTest(settingsOverrides))),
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

  it.effect(
    "a scope waiter sleeps through a background client and wakes on a foreground report",
    () =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        const report = (overrides: Partial<ClientActivityReportInput>) =>
          policy.reportClientActivity(
            AuthSessionId.make("session-1"),
            RpcClientId.make(1),
            makeReport(overrides),
          );
        yield* report({ visible: false, focused: false, recentlyInteracted: false });
        const waiter = yield* policy
          .awaitScopeWork({ type: "vcs-status", cwd: "/repo" })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.isUndefined(waiter.pollUnsafe());

        yield* report({});
        yield* Fiber.join(waiter);
      }).pipe(Effect.scoped, Effect.provide(layerFor(nominalHostPower))),
  );

  it.effect("an unfocused client's renewal wakes a scope waiter once the host is unlocked", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const hostPower = yield* HostPowerMonitor.HostPowerMonitor;
      const renew = policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport({ focused: false, recentlyInteracted: false }),
      );
      yield* renew;
      const waiter = yield* policy
        .awaitScopeWork({ type: "vcs-status", cwd: "/repo" })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(waiter.pollUnsafe());

      yield* hostPower.report({ ...nominalHostPower, stale: false });
      yield* renew;
      yield* Fiber.join(waiter);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor(
          { ...nominalHostPower, locked: "true", stale: false },
          { backgroundActivity: { profile: "performance", schemaVersion: 1, overrides: {} } },
        ),
      ),
    ),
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
});
