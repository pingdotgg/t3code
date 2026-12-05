import {
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthClientSession,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";

import * as Admission from "./QuietRestartAdmission.ts";
import {
  evaluateQuietRestartQuorum,
  isRemoteConnectedClientSession,
  makeWithDeps,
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
});
