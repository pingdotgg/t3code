import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
} from "@t3tools/contracts/environmentHttp";
import {
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@t3tools/contracts/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { BearerConnectionProfile, type ConnectionRoute } from "./catalog.ts";
import { presentConnectionDiagnosis } from "./diagnosis.ts";
import {
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type ConnectionAttemptError,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";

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

const environmentId = EnvironmentId.make("environment-1");
const relay: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId, label: "Mac mini" }),
  profile: Option.none(),
};
const entry = { ...relay, enabled: true };
const bearer = (connectionId: string, httpBaseUrl: string, learned?: true): ConnectionRoute => ({
  target: new BearerConnectionTarget({ environmentId, label: "Mac mini", connectionId }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId,
      label: "Mac mini",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      ...(learned ? { learned } : {}),
    }),
  ),
});

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ entry, hostLabel: "Mac mini", state, via });

const results = (state: SupervisorConnectionState, via?: "relay" | "direct") =>
  diagnose(state, via)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("tells a working tunnel apart from T3 Code not answering", () => {
    expect(diagnose(backoff(unavailable("origin_unreachable")))?.headline).toBe(
      "Tunnel works, but T3 Code on Mac mini did not answer",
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
    expect(diagnosis?.headline).toBe("T3 Code on Mac mini returned an error");
    expect(diagnosis?.facts).toContainEqual(["HTTP status", "500"]);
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
    expect(diagnose(state)?.headline).toBe("This device can't reach T3 Connect");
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

  it("uses the relay health check before any connect attempt fails", () => {
    const diagnosis = presentConnectionDiagnosis({
      entry,
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "relay",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.headline).toBe("Mac mini's tunnel is offline");
    const origin = presentConnectionDiagnosis({
      entry,
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "origin_unreachable" },
    });
    expect(origin?.hops.map((hop) => hop.hop)).toEqual(["device", "relay", "tunnel", "server"]);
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
    expect(missing?.headline).toBe("T3 Code on Mac mini did not receive this device's sign-in");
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
      "T3 Code on Mac mini did not receive this device's sign-in",
    );
    expect(missingViaRelay?.steps.join(" ")).toContain("sign out of T3 Connect and sign in again");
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
      "T3 Code on Mac mini rejected this device's sign-in proof",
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
      "T3 Code on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).toContain(
      "sign out of T3 Connect and sign in again",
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
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure T3 Code is running");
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
    expect(legacy?.headline).toBe("T3 Code on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });

  it("offers pairing again only where a new code fixes the refusal", () => {
    const found = bearer("found", "http://192.0.2.10:3773/", true);
    const lan = bearer("lan", "http://192.0.2.11:3773/");
    const paired = bearer("paired", "https://mini.example.test/");
    const target = (
      [first, ...alternateRoutes]: readonly [ConnectionRoute, ...ConnectionRoute[]],
      state: SupervisorConnectionState,
    ) =>
      presentConnectionDiagnosis({
        entry: { ...first, alternateRoutes, enabled: true },
        hostLabel: "Mac mini",
        state,
        via: "direct",
      })?.pairAgain;
    const refused = (
      credentialFailureReason: "session_expired" | "session_revoked",
      via: "relay" | "direct" = "direct",
    ) =>
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason,
            traceId: "trace-pair-again",
          }),
          via,
        ),
      );

    // The form starts from the address the user paired, never one that was found.
    expect(target([found, paired, relay], refused("session_expired"))).toEqual({
      environmentId,
      label: "Mac mini",
      host: "https://mini.example.test/",
    });
    // If the LAN route never answered but the public route refused the credential, start from
    // the route that actually rejected the credential instead of the unreachable route.
    expect(
      target([lan, paired], {
        ...refused("session_expired"),
        refusedRouteIds: ["paired"],
      })?.host,
    ).toBe("https://mini.example.test/");
    expect(target([paired], refused("session_revoked"))?.host).toBe("https://mini.example.test/");

    // T3 Connect renews its own sign-in, and an offline machine needs no new code.
    expect(target([relay, found], refused("session_revoked"))).toBeNull();
    expect(target([paired, relay], refused("session_expired", "relay"))).toBeNull();
    expect(target([paired], backoff(unavailable("origin_unreachable")))).toBeNull();
    expect(
      target([paired], { ...refused("session_expired"), network: "offline", phase: "offline" }),
    ).toBeNull();
  });
});
