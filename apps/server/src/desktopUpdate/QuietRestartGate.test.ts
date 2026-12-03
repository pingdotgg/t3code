import {
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthClientSession,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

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
        const gate = yield* makeWithDeps({
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Ref.update(markerPublishes, (n) => n + 1),
          serverVersion: "1.41.0",
        });

        const res = yield* gate.probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-full",
          targetVersion: "1.42.0",
          targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          allowUiOnlyDetach: true,
        });

        assert.equal(res.admitted, true);
        assert.equal(res.mode, "full");
        assert.equal(yield* Ref.get(markerPublishes), 1);
        assert.equal(yield* gate.isDraining, true);

        yield* gate.releaseLease("req-full");
        assert.equal(yield* gate.isDraining, false);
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
});
