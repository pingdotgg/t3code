import {
  EnvironmentAuthInvalidError,
  EnvironmentId,
  EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import {
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@t3tools/contracts/relay";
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
  ConnectionBlockedError,
  RelayConnectionTarget,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId, mergeLearnedRoutes } from "./routes.ts";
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

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state, via });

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

  it("stops at T3 Connect when this device cannot reach the relay", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        transportFailed: true,
        cause: new TypeError("Failed to fetch"),
      }),
    );
    expect(diagnose(backoff(failure))?.headline).toBe("This device can't reach T3 Connect");
    expect(results(backoff(failure))).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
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

  it("explains expired, revoked, missing, proof-rejected, and forbidden access instead of generic refusal", () => {
    const expired = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_expired",
            traceId: "trace-expired",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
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

  it("names the attempted found route when T3 Connect reports not_linked", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const relayRoute: ConnectionRoute = {
      target: new RelayConnectionTarget({ environmentId, label: "Mac mini" }),
      profile: Option.none(),
    };
    const routes = mergeLearnedRoutes({
      entry: { target: relayRoute.target, profile: relayRoute.profile, enabled: true },
      activeRoute: relayRoute,
      reported: [
        { kind: "tailnet", httpBaseUrl: "http://100.64.1.2:3773/" },
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      ],
      allowInsecure: true,
    })!;
    const tailscale = routes.find((route) =>
      connectionRouteId(route.target).includes("100.64.1.2"),
    )!;
    const baseNotLinked = fromRelay(
      new RelayEnvironmentConnectNotAuthorizedError({
        code: "environment_connect_not_authorized",
        reason: "environment_link_not_found",
        traceId: "trace-not-linked",
      }),
    );
    expect(baseNotLinked._tag).toBe("ConnectionBlockedError");
    if (baseNotLinked._tag !== "ConnectionBlockedError") return;

    const overTailscale = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      via: "direct",
      routes,
      state: {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "blocked",
        attempt: 1,
        lastFailure: new ConnectionBlockedError({
          reason: baseNotLinked.reason,
          detail: baseNotLinked.detail,
          hop: "relay",
          failureCause: "not_linked",
          routeId: connectionRouteId(tailscale.target),
          traceId: "trace-not-linked",
        }),
      },
    });
    expect(overTailscale?.headline).toBe(
      "Tailscale signs in through T3 Connect, and Mac mini is not linked",
    );
    expect(overTailscale?.hops.map((hop) => `${hop.hop}:${hop.result}`)).toEqual([
      "device:ok",
      "relay:failed",
      "server:unchecked",
    ]);
    expect(overTailscale?.facts).toContainEqual(["Route", "Tailscale"]);
    expect(overTailscale?.steps[0]).toBe(
      "To connect over Tailscale without T3 Connect, pair it with a pairing code from Mac mini.",
    );

    const overRelay = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      via: "direct",
      routes,
      state: {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "blocked",
        attempt: 1,
        lastFailure: new ConnectionBlockedError({
          reason: baseNotLinked.reason,
          detail: baseNotLinked.detail,
          hop: "relay",
          failureCause: "not_linked",
          routeId: "relay",
          traceId: "trace-not-linked",
        }),
      },
    });
    expect(overRelay?.headline).toBe("Mac mini is not linked to your T3 Connect account");
    expect(overRelay?.hops.map((hop) => `${hop.hop}:${hop.result}`)).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
    expect(overRelay?.facts).toContainEqual(["Route", "T3 Connect"]);

    const pairedLan: ConnectionRoute = {
      target: new BearerConnectionTarget({
        environmentId,
        label: "Mac mini",
        connectionId: "paired-lan",
      }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: "paired-lan",
          environmentId,
          label: "Mac mini",
          httpBaseUrl: "http://192.168.1.10:3773/",
          wsBaseUrl: "ws://192.168.1.10:3773/",
        }),
      ),
    };
    const overPairedLan = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      via: "direct",
      routes: [pairedLan],
      state: backoff(
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "The environment session has expired.",
          hop: "server",
          via: "direct",
          failureCause: "session_expired",
          routeId: "paired-lan",
        }),
      ),
    });
    expect(overPairedLan?.facts).toContainEqual(["Route", "LAN"]);
  });
});
