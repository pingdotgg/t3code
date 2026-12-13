import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  RpcClientId,
  type HostPowerSnapshot,
  type ClientActivityReportInput,
} from "@t3tools/contracts";
import { ROUTINE_ATTRIBUTE } from "@t3tools/shared/routineSpan";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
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
    Layer.provide(Layer.merge(layerHost, ServerSettings.layerTest(settingsOverrides))),
  );
}

describe("BackgroundPolicy", () => {
  it.effect("removes all leases for a disconnected websocket connection", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy
        .reportClientActivity(AuthSessionId.make("session-1"), RpcClientId.make(1), makeReport())
        .pipe(Effect.withTracer(tracer));
      assert.equal(
        spans
          .find((span) => span.name === "BackgroundPolicy.reportClientActivity")
          ?.attributes.get(ROUTINE_ATTRIBUTE),
        true,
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

  it.effect("does not gate work on stale host power values", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport(),
      );

      assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), true);
    }).pipe(
      Effect.provide(
        layerFor(
          {
            ...nominalHostPower,
            locked: "true",
            onBattery: "true",
            lowPowerMode: "true",
            thermalState: "critical",
            stale: true,
          },
          { backgroundActivityProfile: "battery-saver" },
        ),
      ),
    ),
  );

  it.effect(
    "fails closed when a real power telemetry source becomes stale while locked or suspended",
    () =>
      Effect.gen(function* () {
        const lockedPolicy = yield* BackgroundPolicy.BackgroundPolicy.pipe(
          Effect.provide(
            layerFor({
              ...nominalHostPower,
              source: "electron-main",
              locked: "true",
              stale: true,
            }),
          ),
        );
        assert.equal(yield* lockedPolicy.shouldRunHostWork, false);

        const suspendedPolicy = yield* BackgroundPolicy.BackgroundPolicy.pipe(
          Effect.provide(
            layerFor({
              ...nominalHostPower,
              source: "electron-main",
              suspended: true,
              stale: true,
            }),
          ),
        );
        assert.equal(yield* suspendedPolicy.shouldRunHostWork, false);
      }),
  );

  it.effect("pauses host work after prolonged host idle unless a foreground client is active", () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      assert.equal(yield* policy.shouldRunHostWork, false);

      yield* policy.reportClientActivity(
        AuthSessionId.make("session-1"),
        RpcClientId.make(1),
        makeReport(),
      );
      assert.equal(yield* policy.shouldRunHostWork, true);
    }).pipe(
      Effect.provide(
        layerFor({
          ...nominalHostPower,
          source: "electron-main",
          idle: "true",
          idleSeconds: BackgroundPolicy.HOST_IDLE_PAUSE_SECONDS,
          locked: "false",
          stale: false,
        }),
      ),
    ),
  );

  it.effect(
    "keeps mobile foreground clients working remotely when host is locked or stale-suspended without waking locked desktop-only scopes",
    () =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        assert.equal(yield* policy.shouldRunHostWork, false);
        assert.equal(yield* policy.shouldRunOpportunisticWork, false);

        // Locked local desktop renderer holds a lease on /repo-desktop.
        yield* policy.reportClientActivity(
          AuthSessionId.make("session-desktop"),
          RpcClientId.make(1),
          makeReport({
            clientId: "desktop-1",
            clientKind: "desktop-renderer",
            scopes: [{ type: "vcs-status", cwd: "/repo-desktop" }],
          }),
        );
        // Active mobile client connects remotely and views /repo-mobile.
        yield* policy.reportClientActivity(
          AuthSessionId.make("session-mobile"),
          RpcClientId.make(2),
          makeReport({
            clientId: "mobile-1",
            clientKind: "mobile",
            scopes: [{ type: "vcs-status", cwd: "/repo-mobile" }],
          }),
        );
        assert.equal(yield* policy.shouldRunHostWork, true);
        assert.equal(yield* policy.shouldRunOpportunisticWork, true);
        assert.equal(
          yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo-mobile" }),
          true,
        );
        assert.equal(
          yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo-desktop" }),
          false,
        );
      }).pipe(
        Effect.provide(
          layerFor({
            ...nominalHostPower,
            source: "electron-main",
            locked: "true",
            suspended: true,
            stale: true,
          }),
        ),
      ),
  );

  it.effect(
    "pauses host maintenance work when EventLoopMonitor reports resource pressure while keeping foreground clients served",
    () =>
      Effect.gen(function* () {
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        yield* policy.reportClientActivity(
          AuthSessionId.make("session-mobile"),
          RpcClientId.make(3),
          makeReport({ clientId: "mobile-2", clientKind: "mobile" }),
        );
        assert.equal(yield* policy.shouldRunHostWork, false);
        assert.equal(yield* policy.shouldRunOpportunisticWork, true);
        assert.equal(yield* policy.shouldRunScopeWork({ type: "vcs-status", cwd: "/repo" }), true);
      }).pipe(
        Effect.provide(
          layerFor({ ...nominalHostPower, stale: false }).pipe(
            Layer.provide(
              Layer.succeed(EventLoopMonitor.EventLoopMonitor, {
                latestNoticeableStall: Effect.undefined,
                isUnderResourcePressure: Effect.succeed(true),
              }),
            ),
          ),
        ),
      ),
  );
});
