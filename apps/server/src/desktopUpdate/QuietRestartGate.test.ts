import {
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthClientSession,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as Admission from "./QuietRestartAdmission.ts";
import {
  evaluateQuietRestartQuorum,
  isRemoteConnectedClientSession,
  makeIdleMarkerSync,
  makeWithDeps,
  queryHasLiveBackgroundTask,
  runIdleStateSync,
} from "./QuietRestartGate.ts";

const now = DateTime.makeUnsafe("2026-12-03T12:00:00.000Z");

function makeSession(overrides: Partial<AuthClientSession> = {}): AuthClientSession {
  return {
    sessionId: AuthSessionId.make("sess-1"),
    subject: "desktop",
    scopes: [],
    method: "bearer-access-token",
    client: {
      deviceType: "desktop",
      ipAddress: "127.0.0.1",
    },
    issuedAt: now,
    expiresAt: now,
    lastConnectedAt: now,
    connected: true,
    current: false,
    ...overrides,
  };
}

describe("isRemoteConnectedClientSession", () => {
  it("treats disconnected sessions as non-blocking", () => {
    assert.isFalse(
      isRemoteConnectedClientSession(
        makeSession({
          connected: false,
          method: "dpop-access-token",
          client: { deviceType: "mobile", ipAddress: "100.64.0.2" },
        }),
      ),
    );
  });

  it("treats loopback desktop bearer sessions as local", () => {
    assert.isFalse(isRemoteConnectedClientSession(makeSession()));
    assert.isFalse(
      isRemoteConnectedClientSession(
        makeSession({ client: { deviceType: "desktop", ipAddress: "::1" } }),
      ),
    );
  });

  it("treats mobile, DPoP (T3 Connect / peer link), and non-loopback clients as remote", () => {
    assert.isTrue(
      isRemoteConnectedClientSession(
        makeSession({ client: { deviceType: "mobile", ipAddress: "127.0.0.1" } }),
      ),
    );
    assert.isTrue(isRemoteConnectedClientSession(makeSession({ method: "dpop-access-token" })));
    assert.isTrue(
      isRemoteConnectedClientSession(
        makeSession({ client: { deviceType: "desktop", ipAddress: "100.88.1.4" } }),
      ),
    );
  });
});

describe("evaluateQuietRestartQuorum", () => {
  it("admits full quiet restart when no blockers exist", () => {
    const decision = evaluateQuietRestartQuorum({
      requestId: "req-1",
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      allowUiOnlyDetach: true,
      serverVersion: "1.41.0",
      serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      hasActiveRun: false,
      remoteClientCount: 0,
      hasRunningTerminalSubprocess: false,
    });
    assert.equal(decision.admitted, true);
    assert.equal(decision.mode, "full");
    assert.deepEqual(decision.blockers, []);
    assert.equal(decision.pendingBackendRollover, false);
  });

  it("refuses Phase 1 when remote clients or active runs exist and UI-only detach is disabled", () => {
    const decision = evaluateQuietRestartQuorum({
      requestId: "req-2",
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      allowUiOnlyDetach: false,
      serverVersion: "1.41.0",
      serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      hasActiveRun: true,
      remoteClientCount: 1,
      hasRunningTerminalSubprocess: false,
    });
    assert.equal(decision.admitted, false);
    assert.equal(decision.mode, null);
    assert.deepEqual(decision.blockers, ["active_run", "remote_client"]);
  });

  it("admits Phase 2 UI-only detach when protocol-compatible even with active runs and remote clients", () => {
    const decision = evaluateQuietRestartQuorum({
      requestId: "req-3",
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      allowUiOnlyDetach: true,
      serverVersion: "1.41.0",
      serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      hasActiveRun: true,
      remoteClientCount: 2,
      hasRunningTerminalSubprocess: true,
    });
    assert.equal(decision.admitted, true);
    assert.equal(decision.mode, "ui-only");
    assert.deepEqual(decision.blockers, ["active_run", "remote_client", "terminal_process"]);
    assert.equal(decision.pendingBackendRollover, true);
  });

  it("refuses UI-only detach when protocol version is incompatible", () => {
    const decision = evaluateQuietRestartQuorum({
      requestId: "req-4",
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      allowUiOnlyDetach: true,
      serverVersion: "1.41.0",
      serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      hasActiveRun: false,
      remoteClientCount: 1,
      hasRunningTerminalSubprocess: false,
    });
    assert.equal(decision.admitted, false);
    assert.equal(decision.mode, null);
    assert.deepEqual(decision.blockers, ["remote_client", "protocol_incompatible"]);
    assert.equal(decision.pendingBackendRollover, false);
  });
});

describe("QuietRestartGate", () => {
  it.effect(
    "publishes update marker and sets draining on full admission, and clears on lease release",
    () =>
      Effect.gen(function* () {
        const markerPublishes = yield* Ref.make(0);
        const admission = yield* Admission.make();
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Effect.succeed(false),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Ref.update(markerPublishes, (n) => n + 1),
            serverVersion: "1.41.0",
          },
          admission,
        );

        const request = {
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-full",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: false,
        } as const;

        const busy = yield* admission.admit("active_run", gate.probe(request));
        assert.equal(busy.admitted, false);
        assert.deepEqual(busy.blockers, ["active_run"]);

        const res = yield* gate.probe(request);

        assert.equal(res.admitted, true);
        assert.equal(res.mode, "full");
        assert.equal(yield* Ref.get(markerPublishes), 1);
        assert.equal(yield* gate.isDraining, true);

        for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
          const work = admission.admit(kind, Effect.succeed("started"));
          const refusal = yield* Effect.flip(work);
          assert.instanceOf(refusal, Admission.QuietRestartDrainingError);
        }

        yield* gate.releaseLease("another-request");
        assert.equal(yield* gate.isDraining, true);
        yield* gate.releaseLease("req-full");
        assert.equal(yield* gate.isDraining, false);
        for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
          assert.equal(yield* admission.admit(kind, Effect.succeed("started")), "started");
        }
      }),
  );

  it.effect("fences admission from the final idle sample through backend stop", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const idleSampled = yield* Deferred.make<void>();
      const continueProbe = yield* Deferred.make<void>();
      const workStarted = yield* Ref.make(false);
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Deferred.succeed(idleSampled, undefined).pipe(
            Effect.andThen(Deferred.await(continueProbe)),
            Effect.as(false),
          ),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const probe = yield* gate
        .probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "stop",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: false,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(idleSampled);
      const work = admission.admit("active_run", Ref.set(workStarted, true));
      const competingRun = yield* Effect.flip(work).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(continueProbe, undefined);

      assert.equal((yield* Fiber.join(probe)).mode, "full");
      assert.instanceOf(yield* Fiber.join(competingRun), Admission.QuietRestartDrainingError);
      assert.instanceOf(yield* Effect.flip(work), Admission.QuietRestartDrainingError);
      assert.isFalse(yield* Ref.get(workStarted));

      // The desktop abandoned the stop, so its matching release reopens admission.
      yield* gate.releaseLease("stop");
      yield* work;
      assert.isTrue(yield* Ref.get(workStarted));
    }),
  );

  it.effect("retries refused work through release listeners when the lease is released", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const retries = yield* Ref.make(0);
      yield* admission.onLeaseReleased(Ref.update(retries, (n) => n + 1));
      yield* admission.onLeaseReleased(Effect.die("listener failed"));
      yield* admission.onLeaseReleased(Ref.update(retries, (n) => n + 1));
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const res = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-retry",
        targetVersion: "1.42.0",
        targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        allowUiOnlyDetach: false,
      });
      assert.equal(res.mode, "full");
      assert.instanceOf(
        yield* Effect.flip(admission.admit("active_run", Effect.void)),
        Admission.QuietRestartDrainingError,
      );

      yield* gate.releaseLease("another-request");
      assert.equal(yield* Ref.get(retries), 0);
      yield* gate.releaseLease("req-retry");
      assert.equal(yield* Ref.get(retries), 2);
      yield* gate.releaseLease("req-retry");
      assert.equal(yield* Ref.get(retries), 2);
    }),
  );

  it.effect(
    "does not publish update marker or drain on Phase 2 ui-only admission, and flags pendingBackendRollover",
    () =>
      Effect.gen(function* () {
        const markerPublishes = yield* Ref.make(0);
        const gate = yield* makeWithDeps({
          hasActiveRun: Effect.succeed(true),
          remoteClientCount: Effect.succeed(1),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Ref.update(markerPublishes, (n) => n + 1),
          serverVersion: "1.41.0",
        });

        const res = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-ui-only",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });

        assert.equal(res.admitted, true);
        assert.equal(res.mode, "ui-only");
        assert.equal(yield* Ref.get(markerPublishes), 0);
        assert.equal(yield* gate.isDraining, false);
        assert.equal(yield* gate.pendingBackendRollover, true);
      }),
  );

  it.effect(
    "clears pendingBackendRollover and skips idle marker publishing when an uncommitted ui-only probe is released",
    () =>
      Effect.gen(function* () {
        const busyRef = yield* Ref.make(true);
        const gate = yield* makeWithDeps({
          hasActiveRun: Ref.get(busyRef),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        });

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-abandoned-ui-only",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.admitted, true);
        assert.equal(decision.mode, "ui-only");
        assert.isTrue(yield* gate.pendingBackendRollover);

        yield* gate.releaseLease("req-abandoned-ui-only");
        assert.isFalse(yield* gate.pendingBackendRollover);

        yield* Ref.set(busyRef, false);
        const markerPublished = yield* Ref.make(false);
        const sync = yield* makeIdleMarkerSync({
          gate,
          publishIdleMarker: Ref.set(markerPublished, true),
          removeIdleMarker: Ref.set(markerPublished, false),
        });

        yield* sync(true);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);
      }),
  );

  it.effect("keeps pendingBackendRollover true after releasing a committed ui-only probe", () =>
    Effect.gen(function* () {
      const gate = yield* makeWithDeps({
        hasActiveRun: Effect.succeed(true),
        remoteClientCount: Effect.succeed(0),
        hasRunningTerminalSubprocess: Effect.succeed(false),
        publishUpdateMarker: Effect.void,
      });

      const decision = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-committed-ui-only",
        targetVersion: "1.42.0",
        targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        allowUiOnlyDetach: true,
      });
      assert.equal(decision.mode, "ui-only");

      yield* gate.commitBackendHandoff(true);
      yield* gate.releaseLease("req-committed-ui-only");
      assert.isTrue(yield* gate.pendingBackendRollover);
    }),
  );

  it.effect("clears pendingBackendRollover when a committed backend handoff is disarmed", () =>
    Effect.gen(function* () {
      const gate = yield* makeWithDeps({
        hasActiveRun: Effect.succeed(true),
        remoteClientCount: Effect.succeed(0),
        hasRunningTerminalSubprocess: Effect.succeed(false),
        publishUpdateMarker: Effect.void,
      });

      const decision = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-rearmed-ui-only",
        targetVersion: "1.42.0",
        targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        allowUiOnlyDetach: true,
      });
      assert.equal(decision.mode, "ui-only");

      yield* gate.commitBackendHandoff(true);
      yield* gate.commitBackendHandoff(false);
      assert.isFalse(yield* gate.pendingBackendRollover);
    }),
  );

  it.effect(
    "keeps pendingBackendRollover true when releaseLease receives a different requestId",
    () =>
      Effect.gen(function* () {
        const gate = yield* makeWithDeps({
          hasActiveRun: Effect.succeed(true),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        });

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-current-ui-only",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.mode, "ui-only");

        yield* gate.releaseLease("req-unrelated");
        assert.isTrue(yield* gate.pendingBackendRollover);
      }),
  );

  it.effect("closes admission while the backend rollover fence is held", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      assert.isTrue(yield* gate.acquireRolloverFence());
      assert.isTrue(yield* gate.isDraining);
      for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
        const refusal = yield* Effect.flip(admission.admit(kind, Effect.succeed("started")));
        assert.instanceOf(refusal, Admission.QuietRestartDrainingError);
      }

      const decision = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-live-desktop",
        targetVersion: "1.42.0",
        targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        allowUiOnlyDetach: true,
      });
      assert.isFalse(decision.admitted);
      assert.deepEqual(decision.blockers, ["active_run"]);

      assert.isTrue(yield* gate.acquireRolloverFence());
    }),
  );

  it.effect("refuses the rollover fence while work is in flight or the sample is busy", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const inFlight = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const work = yield* admission
        .admit(
          "terminal_process",
          Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(inFlight);

      assert.isFalse(yield* gate.acquireRolloverFence());
      assert.isFalse(yield* gate.isDraining);

      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(work);
      assert.isTrue(yield* gate.acquireRolloverFence());
      yield* gate.releaseRolloverFence();

      const runBusyGate = yield* makeWithDeps({
        hasActiveRun: Effect.succeed(true),
        remoteClientCount: Effect.succeed(0),
        hasRunningTerminalSubprocess: Effect.succeed(false),
        publishUpdateMarker: Effect.void,
      });
      assert.isFalse(yield* runBusyGate.acquireRolloverFence());

      const clientBusyGate = yield* makeWithDeps({
        hasActiveRun: Effect.succeed(false),
        remoteClientCount: Effect.succeed(1),
        hasRunningTerminalSubprocess: Effect.succeed(false),
        publishUpdateMarker: Effect.void,
      });
      assert.isFalse(yield* clientBusyGate.acquireRolloverFence());
    }),
  );

  it.effect("reopens admission when the backend rollover fence is released", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const retries = yield* Ref.make(0);
      yield* admission.onLeaseReleased(Ref.update(retries, (n) => n + 1));
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      assert.isTrue(yield* gate.acquireRolloverFence());
      assert.instanceOf(
        yield* Effect.flip(admission.admit("active_run", Effect.succeed("started"))),
        Admission.QuietRestartDrainingError,
      );

      yield* gate.releaseRolloverFence();
      assert.isFalse(yield* gate.isDraining);
      assert.equal(yield* Ref.get(retries), 1);
      for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
        assert.equal(yield* admission.admit(kind, Effect.succeed("started")), "started");
      }

      assert.isTrue(yield* gate.acquireRolloverFence());
      yield* gate.releaseRolloverFence();
      assert.equal(yield* Ref.get(retries), 2);
    }),
  );

  it.effect(
    "retries acquiring the rollover fence and publishes the idle marker after transient in-flight work finishes",
    () =>
      Effect.gen(function* () {
        const admission = yield* Admission.make();
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Effect.succeed(false),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Effect.void,
          },
          admission,
        );

        const inFlight = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const work = yield* admission
          .admit(
            "active_run",
            Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(inFlight);

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-ui-only-retry",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.mode, "ui-only");
        assert.isTrue(yield* gate.pendingBackendRollover);
        assert.isTrue(yield* gate.isServerIdle);

        const markerPublished = yield* Ref.make(false);
        const publishCount = yield* Ref.make(0);
        const sync = yield* makeIdleMarkerSync({
          gate,
          publishIdleMarker: Ref.set(markerPublished, true).pipe(
            Effect.andThen(Ref.update(publishCount, (n) => n + 1)),
          ),
          removeIdleMarker: Ref.set(markerPublished, false),
          retryInterval: Duration.seconds(1),
        });

        yield* sync(true);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.equal(yield* Ref.get(publishCount), 0);
        assert.isFalse(yield* gate.isDraining);

        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);

        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(work);

        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Ref.get(markerPublished));
        assert.equal(yield* Ref.get(publishCount), 1);
        assert.isTrue(yield* gate.isDraining);
        assert.instanceOf(
          yield* Effect.flip(admission.admit("active_run", Effect.succeed("started"))),
          Admission.QuietRestartDrainingError,
        );
      }),
  );

  it.effect(
    "retries re-acquiring the rollover fence inside holdRolloverFence and cancels retries on sync(false)",
    () =>
      Effect.gen(function* () {
        const admission = yield* Admission.make();
        const busyRef = yield* Ref.make(true);
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Ref.get(busyRef),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Effect.void,
          },
          admission,
        );

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-hold-retry",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.mode, "ui-only");
        yield* Ref.set(busyRef, false);

        const scope = yield* Effect.scope;
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const markerPublished = yield* Ref.make(false);
        const reAcquireInFlight = yield* Deferred.make<void>();
        const reAcquireProceed = yield* Deferred.make<void>();
        const spawnedWork = yield* Ref.make<Fiber.Fiber<
          void,
          Admission.QuietRestartDrainingError
        > | null>(null);
        const interceptNextRelease = yield* Ref.make(true);

        yield* admission.onLeaseReleased(
          Effect.gen(function* () {
            yield* Ref.update(events, (log) => [...log, "lease-released"]);
            const shouldIntercept = yield* Ref.getAndSet(interceptNextRelease, false);
            if (!shouldIntercept) return;
            const fiber = yield* admission
              .admit(
                "active_run",
                Deferred.succeed(reAcquireInFlight, undefined).pipe(
                  Effect.andThen(Deferred.await(reAcquireProceed)),
                ),
              )
              .pipe(Effect.forkIn(scope, { startImmediately: true }));
            yield* Ref.set(spawnedWork, fiber);
          }),
        );

        const sync = yield* makeIdleMarkerSync({
          gate,
          publishIdleMarker: Ref.set(markerPublished, true).pipe(
            Effect.andThen(Ref.update(events, (log) => [...log, "publish"])),
          ),
          removeIdleMarker: Ref.set(markerPublished, false).pipe(
            Effect.andThen(Ref.update(events, (log) => [...log, "remove"])),
          ),
          holdTimeout: Duration.seconds(5),
          retryInterval: Duration.seconds(1),
        });

        yield* sync(true);
        assert.isTrue(yield* Ref.get(markerPublished));
        assert.isTrue(yield* gate.isDraining);

        // Hold timeout withdraws the marker, releases the fence, and hits transient in-flight work on re-acquire.
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(reAcquireInFlight);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);

        // Completing the transient work lets the retry fiber re-acquire the fence and re-publish the marker.
        yield* Deferred.succeed(reAcquireProceed, undefined);
        const fiber = yield* Ref.get(spawnedWork);
        if (fiber !== null) {
          yield* Fiber.join(fiber);
        }
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Ref.get(markerPublished));
        assert.isTrue(yield* gate.isDraining);

        // sync(false) withdraws the marker before releasing the fence and clears the hold fiber.
        yield* Ref.set(events, []);
        yield* sync(false);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);
        assert.deepEqual(yield* Ref.get(events), ["remove", "lease-released"]);

        // sync(false) also cancels a pending retry fiber so advancing the clock does not publish later.
        const retryInFlight = yield* Deferred.make<void>();
        const retryProceed = yield* Deferred.make<void>();
        const retryWork = yield* admission
          .admit(
            "active_run",
            Deferred.succeed(retryInFlight, undefined).pipe(
              Effect.andThen(Deferred.await(retryProceed)),
            ),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(retryInFlight);

        yield* sync(true);
        assert.isFalse(yield* Ref.get(markerPublished));
        yield* sync(false);
        yield* Deferred.succeed(retryProceed, undefined);
        yield* Fiber.join(retryWork);

        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);
      }),
  );

  it.effect("keeps the rollover fence held until the idle marker is actually removed", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const busyRef = yield* Ref.make(true);
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Ref.get(busyRef),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const decision = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-remove-fails",
        targetVersion: "1.42.0",
        targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        allowUiOnlyDetach: true,
      });
      assert.equal(decision.mode, "ui-only");
      yield* Ref.set(busyRef, false);

      const markerPublished = yield* Ref.make(false);
      const removeFailures = yield* Ref.make(0);
      const sync = yield* makeIdleMarkerSync({
        gate,
        publishIdleMarker: Ref.set(markerPublished, true),
        removeIdleMarker: Effect.gen(function* () {
          if ((yield* Ref.get(removeFailures)) > 0) {
            yield* Ref.update(removeFailures, (n) => n - 1);
            return yield* Effect.fail("remove failed");
          }
          yield* Ref.set(markerPublished, false);
        }),
        holdTimeout: Duration.seconds(5),
        retryInterval: Duration.seconds(1),
      });

      yield* sync(true);
      assert.isTrue(yield* Ref.get(markerPublished));
      assert.isTrue(yield* gate.isDraining);

      // Hold timeout: removal fails, so the fence stays held while the marker is on disk.
      yield* Ref.set(removeFailures, 2);
      yield* TestClock.adjust("5 seconds");
      assert.isTrue(yield* Ref.get(markerPublished));
      assert.isTrue(yield* gate.isDraining);
      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* Ref.get(markerPublished));
      assert.isTrue(yield* gate.isDraining);

      // Once removal succeeds the hold releases and re-arms because the backend is still idle.
      yield* TestClock.adjust("1 second");
      assert.isTrue(yield* Ref.get(markerPublished));
      assert.isTrue(yield* gate.isDraining);

      // sync(false) with a failing removal keeps the fence held until a retry removes the marker.
      yield* Ref.set(removeFailures, 2);
      yield* sync(false);
      assert.isTrue(yield* Ref.get(markerPublished));
      assert.isTrue(yield* gate.isDraining);
      yield* TestClock.adjust("1 second");
      assert.isFalse(yield* Ref.get(markerPublished));
      assert.isFalse(yield* gate.isDraining);
    }),
  );

  it.effect(
    "emits pendingBackendRolloverChanges on ui-only probe, uncommitted release, and handoff commits",
    () =>
      Effect.gen(function* () {
        const admission = yield* Admission.make();
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Effect.succeed(false),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Effect.void,
          },
          admission,
        );

        const observed = yield* Queue.unbounded<boolean>();
        yield* gate.pendingBackendRolloverChanges.pipe(
          Stream.runForEach((pending) => Queue.offer(observed, pending).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );
        assert.isFalse(yield* Queue.take(observed));

        const inFlight = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const work = yield* admission
          .admit(
            "active_run",
            Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(inFlight);

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-ui-only-stream",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.mode, "ui-only");
        assert.isTrue(yield* gate.isServerIdle);
        assert.isTrue(yield* Queue.take(observed));

        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(work);

        yield* gate.releaseLease("req-ui-only-stream");
        assert.isFalse(yield* Queue.take(observed));

        yield* gate.commitBackendHandoff(true);
        assert.isTrue(yield* Queue.take(observed));

        yield* gate.commitBackendHandoff(false);
        assert.isFalse(yield* Queue.take(observed));
      }),
  );

  it.effect(
    "publishes and withdraws the idle marker on pendingBackendRolloverChanges while already idle without duplicate idle transitions",
    () =>
      Effect.gen(function* () {
        const admission = yield* Admission.make();
        const busyRef = yield* Ref.make(false);
        const externalTriggers = yield* PubSub.unbounded<void>();
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Ref.get(busyRef),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Effect.void,
          },
          admission,
        );

        const idleTransitions = yield* Ref.make<ReadonlyArray<boolean>>([]);
        const idleTransitionQueue = yield* Queue.unbounded<boolean>();
        const markerEvents = yield* Queue.unbounded<"publish" | "remove">();
        const orderingEvents = yield* Ref.make<ReadonlyArray<string>>([]);
        const leaseReleasedQueue = yield* Queue.unbounded<void>();
        const markerPublished = yield* Ref.make(false);

        yield* admission.onLeaseReleased(
          Ref.update(orderingEvents, (log) => [...log, "lease-released"]).pipe(
            Effect.andThen(Queue.offer(leaseReleasedQueue, undefined)),
            Effect.asVoid,
          ),
        );

        const syncIdleMarker = yield* makeIdleMarkerSync({
          gate,
          publishIdleMarker: Ref.set(markerPublished, true).pipe(
            Effect.andThen(Ref.update(orderingEvents, (log) => [...log, "publish"])),
            Effect.andThen(Queue.offer(markerEvents, "publish")),
            Effect.asVoid,
          ),
          removeIdleMarker: Ref.set(markerPublished, false).pipe(
            Effect.andThen(Ref.update(orderingEvents, (log) => [...log, "remove"])),
            Effect.andThen(Queue.offer(markerEvents, "remove")),
            Effect.asVoid,
          ),
          retryInterval: Duration.seconds(1),
        });

        yield* runIdleStateSync({
          gate,
          triggers: [Stream.fromPubSub(externalTriggers)],
          sendIdleTransition: (idle) =>
            Ref.update(idleTransitions, (history) => [...history, idle]).pipe(
              Effect.andThen(Queue.offer(idleTransitionQueue, idle)),
              Effect.asVoid,
            ),
          syncIdleMarker,
        }).pipe(Effect.forkScoped);

        assert.isTrue(yield* Queue.take(idleTransitionQueue));
        assert.equal(yield* Queue.take(markerEvents), "remove");
        assert.deepEqual(yield* Ref.get(idleTransitions), [true]);

        // UI-only probe on an already-idle server triggers marker sync with no run/session/terminal event.
        const inFlight = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const work = yield* admission
          .admit(
            "active_run",
            Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(inFlight);

        const decision = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-idle-ui-only",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });
        assert.equal(decision.mode, "ui-only");
        assert.isTrue(yield* gate.isServerIdle);
        assert.equal(yield* Queue.take(markerEvents), "remove");

        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(work);
        yield* TestClock.adjust("1 second");

        assert.equal(yield* Queue.take(markerEvents), "publish");
        assert.isTrue(yield* Ref.get(markerPublished));
        assert.isTrue(yield* gate.isDraining);
        assert.deepEqual(yield* Ref.get(idleTransitions), [true]);

        // Releasing the uncommitted probe withdraws the marker before releasing the rollover fence.
        yield* Ref.set(orderingEvents, []);
        yield* gate.releaseLease("req-idle-ui-only");
        assert.equal(yield* Queue.take(markerEvents), "remove");
        yield* Queue.take(leaseReleasedQueue);
        assert.deepEqual(yield* Ref.get(orderingEvents), ["remove", "lease-released"]);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);
        assert.deepEqual(yield* Ref.get(idleTransitions), [true]);

        // Committing and disarming backend handoff while already idle publishes and withdraws the marker.
        yield* gate.commitBackendHandoff(true);
        assert.equal(yield* Queue.take(markerEvents), "publish");
        assert.isTrue(yield* Ref.get(markerPublished));
        assert.isTrue(yield* gate.isDraining);
        assert.deepEqual(yield* Ref.get(idleTransitions), [true]);

        yield* Ref.set(orderingEvents, []);
        yield* gate.commitBackendHandoff(false);
        assert.equal(yield* Queue.take(markerEvents), "remove");
        yield* Queue.take(leaseReleasedQueue);
        assert.deepEqual(yield* Ref.get(orderingEvents), ["remove", "lease-released"]);
        assert.isFalse(yield* Ref.get(markerPublished));
        assert.isFalse(yield* gate.isDraining);
        assert.deepEqual(yield* Ref.get(idleTransitions), [true]);

        // Real idle transitions still propagate to sendIdleTransition.
        yield* Ref.set(busyRef, true);
        yield* PubSub.publish(externalTriggers, undefined);
        assert.isFalse(yield* Queue.take(idleTransitionQueue));
        assert.equal(yield* Queue.take(markerEvents), "remove");

        yield* Ref.set(busyRef, false);
        yield* PubSub.publish(externalTriggers, undefined);
        assert.isTrue(yield* Queue.take(idleTransitionQueue));
        assert.equal(yield* Queue.take(markerEvents), "remove");
        assert.deepEqual(yield* Ref.get(idleTransitions), [true, false, true]);
      }),
  );
});

describe("queryHasLiveBackgroundTask", () => {
  it.effect("reports a background task roster that outlives its completed root run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const insertProviderThread = (id: string, payload: unknown) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${id}, 'thread-1', 'claudeAgent', 'idle', '2026-01-01', ${JSON.stringify(payload)})
      `;

      assert.isFalse(yield* queryHasLiveBackgroundTask(sql));
      yield* insertProviderThread("provider-thread-empty", { pendingBackgroundTasks: [] });
      assert.isFalse(yield* queryHasLiveBackgroundTask(sql));
      yield* insertProviderThread("provider-thread-live", {
        pendingBackgroundTasks: [{ taskId: "task-1", runId: "run-1" }],
      });
      assert.isTrue(yield* queryHasLiveBackgroundTask(sql));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
