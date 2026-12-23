import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import {
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { presentConnectionDiagnosis } from "./diagnosis.ts";
import {
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";
import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const fromRelay = (relayError: RelayProtectedError) =>
  mapManagedRelayError(
    new ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: relayError,
      relayError,
    }),
  );

const unavailable = (endpointFailure: "tunnel_down" | "origin_unreachable") =>
  fromRelay(
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      endpointFailure,
      endpointStatus: endpointFailure === "tunnel_down" ? 530 : 502,
      traceId: "trace-1",
    }),
  );

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state, via });

const results = (state: SupervisorConnectionState, via?: "relay" | "direct") =>
  diagnose(state, via)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("tells a working tunnel apart from AgentVela not answering", () => {
    expect(diagnose(backoff(unavailable("origin_unreachable")))?.headline).toBe(
      "Tunnel works, but AgentVela on Mac mini did not answer",
    );
    expect(results(backoff(unavailable("origin_unreachable")), "direct")).toEqual([
      "device:ok",
      "relay:ok",
      "tunnel:ok",
      "server:failed",
    ]);
  });

  it("says the host returned an error when it answered with an internal error", () => {
    const failure = mapRemoteDpopEnvironmentError(
      new EnvironmentInternalError({
        code: "internal_error",
        reason: "internal_error",
        traceId: "trace-500",
      }),
      "direct",
    );
    const diagnosis = diagnose(backoff(failure), "direct");
    expect(diagnosis?.headline).toBe("AgentVela on Mac mini returned an error");
    expect(diagnosis?.facts).toContainEqual(["HTTP status", "500"]);
  });

  it("blames this device when it cannot reach a tunnel the relay already reached", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
      "relay",
    );
    // A learned LAN route makes the environment's usual route direct; the failure still names the relay.
    const diagnosis = diagnose(backoff(failure), "direct");
    expect(diagnosis?.headline).toBe("This device can't reach Mac mini's tunnel");
    expect(diagnosis?.hops).toHaveLength(4);
    expect(diagnosis?.steps.join(" ")).not.toContain("On Mac mini");
  });

  it("stops at T3 Connect when this device cannot reach the relay", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        transportFailed: true,
        cause: new TypeError("Failed to fetch"),
      }),
    );
    const state = backoff(failure);
    expect(diagnose(state)?.headline).toBe("This device can't reach the AgentVela Connect server");
    expect(diagnose(state)?.retryAttempt).toBe(3);
    expect(
      diagnose({ ...state, phase: "connecting", attempt: 4, retryAt: null })?.retryAttempt,
    ).toBe(4);
    expect(diagnose({ ...state, phase: "offline", retryAt: null })?.retryAttempt).toBeNull();
    expect(results(state)).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
  });

  it("does not blame this device's network when T3 Connect answered with an error", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("Bad Gateway"),
        status: 502,
      }),
    );
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).toBe("The AgentVela Connect server returned an error");
    expect(diagnosis?.steps.join(" ")).not.toContain("this device");
  });

  it("reports this device as offline before any other hop", () => {
    const state = { ...backoff(unavailable("tunnel_down")), network: "offline" as const };
    expect(diagnose(state)?.headline).toBe("This device is offline");
    expect(results(state)?.[0]).toBe("device:failed");
  });

  it("uses the relay health check before any connect attempt fails", () => {
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "relay",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.headline).toBe("Mac mini's tunnel is offline");
    const origin = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "origin_unreachable" },
    });
    expect(origin?.hops.map((hop) => hop.hop)).toEqual(["device", "relay", "tunnel", "server"]);
  });

  it("blames this device, not the host, while its own T3 Connect sign-in loads", () => {
    const failure = new ConnectionTransientError({
      reason: "session-pending",
      detail: "Waiting for the T3 Connect sign-in to load.",
    });
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).not.toContain("did not answer");
    expect(diagnosis?.hops.find((hop) => hop.result === "failed")?.hop).toBe("device");
    expect(diagnosis?.steps.join(" ")).not.toContain("Mac mini");
    expect(diagnosis?.moreInfoUrl).toContain("sign-in-account-or-link-problems");
    // A host with a LAN route as well uses the direct route, still authorized through T3 Connect.
    expect(diagnose(backoff(failure), "direct")?.moreInfoUrl).toContain(
      "sign-in-account-or-link-problems",
    );
  });

  it("asks for approval on the host instead of reporting it unreachable", () => {
    const diagnosis = diagnose(
      backoff(
        new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          verificationCode: "K7QM-2XFD",
          hop: "server",
          via: "relay",
          failureCause: "approval_pending",
        }),
      ),
    );
    expect(diagnosis?.headline).toBe("Mac mini is waiting for someone to approve this device");
    expect(diagnosis?.steps.join(" ")).toContain("agentvela auth connect-device approve K7QM-2XFD");
  });

  it("tells a host that refused this device's login to sign in again, not to start AgentVela", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const steps = diagnose(backoff(failure), "direct")?.steps.join(" ");
    expect(steps).not.toContain("Make sure AgentVela is running");
    expect(steps).toMatch(/pair|sign in/i);
  });

  it("does not report hops as working when the failure names none", () => {
    const failure = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Your cloud sign-in changed. Sign in again to authorize the environment.",
    });
    expect(results(backoff(failure))).not.toContainEqual(expect.stringMatching(/:ok$/));
  });

  it("keeps the relay health status out of a failure that has its own cause", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: backoff(failure),
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.facts.map(([label]) => label)).not.toContain("HTTP status");
  });

  it("explains expired, revoked, missing, proof-rejected, and forbidden access instead of generic refusal", () => {
    const expired = diagnose(
      {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "blocked",
        attempt: 1,
        lastFailure: mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_expired",
            traceId: "trace-expired",
          }),
          "direct",
        ),
      },
      "direct",
    );
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.retryAttempt).toBeNull();
    expect(expired?.facts).toContainEqual(["Attempts", "1"]);
    expect(expired?.steps.join(" ")).toContain("session on Mac mini expired");
    expect(expired?.facts).toContainEqual(["Cause", "session_expired"]);

    const revoked = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(revoked?.headline).toBe("This device's access to Mac mini was revoked");
    expect(revoked?.steps.join(" ")).toContain("access to Mac mini was revoked");
    expect(revoked?.facts).toContainEqual(["Cause", "session_revoked"]);

    const missing = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(missing?.headline).toBe("AgentVela on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const missingViaRelay = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(missingViaRelay?.headline).toBe(
      "AgentVela on Mac mini did not receive this device's sign-in",
    );
    expect(missingViaRelay?.steps.join(" ")).toContain(
      "sign out of AgentVela Connect and sign in again",
    );
    expect(missingViaRelay?.steps.join(" ")).not.toContain("pair");

    const proofRejected = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(proofRejected?.headline).toBe(
      "AgentVela on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejected?.steps.join(" ")).not.toContain("expired or was revoked");
    expect(proofRejected?.steps.join(" ")).toContain("pair this device again");

    const proofRejectedViaRelay = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(proofRejectedViaRelay?.headline).toBe(
      "AgentVela on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).toContain(
      "sign out of AgentVela Connect and sign in again",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).not.toContain("pair");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(forbidden?.headline).toBe("This device does not have permission to access Mac mini");
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure AgentVela is running");
    expect(forbidden?.steps.join(" ")).toContain("permissions");

    const legacy = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-legacy",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(legacy?.headline).toBe("AgentVela on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });
});
