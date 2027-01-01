import {
  RelayAuthInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointTimedOutError,
} from "@t3tools/contracts/relay";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  isHostCredentialRefusal,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import { DPOP_UNKNOWN_HINT } from "../relay/errorPresentation.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import { RemoteEnvironmentAuthFetchError, RemoteEnvironmentAuthTimeoutError } from "../rpc/http.ts";

describe("mapManagedRelayError", () => {
  it("keeps a timeout reported by the relay distinct from a local network failure", () => {
    const relayError = new RelayEnvironmentEndpointTimedOutError({
      code: "environment_endpoint_timed_out",
      traceId: "trace-server-timeout",
    });
    const mapped = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: relayError,
        relayError,
      }),
    );
    expect(mapped).toMatchObject({
      reason: "timeout",
      detail: "The AgentVela Connect server timed out waiting for the environment to respond.",
      traceId: "trace-server-timeout",
    });
  });

  it("retries a tunnel that is still being set up, and blocks other refusals", () => {
    const mapConnectRefusal = (reason: RelayEnvironmentConnectNotAuthorizedError["reason"]) => {
      const relayError = new RelayEnvironmentConnectNotAuthorizedError({
        code: "environment_connect_not_authorized",
        reason,
        traceId: "trace-connect-refused",
      });
      return mapManagedRelayError(
        new ManagedRelayRequestFailedError({
          action: "connect relay environment",
          cause: relayError,
          relayError,
        }),
      );
    };

    expect(mapConnectRefusal("managed_endpoint_allocation_not_ready")).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "endpoint-unavailable",
      detail: "The environment's AgentVela Connect tunnel is still being set up.",
      traceId: "trace-connect-refused",
    });
    expect(mapConnectRefusal("endpoint_provider_not_managed")).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
      detail: expect.stringContaining("turn AgentVela Connect on"),
    });
    expect(mapConnectRefusal(undefined)).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
    });
  });

  it("presents clock skew as one possible cause for a generic DPoP error", () => {
    const mapped = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("request failed"),
        relayError: new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_dpop",
          traceId: "trace-1",
        }),
        traceId: "trace-1",
      }),
    );

    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: `The AgentVela Connect server rejected the DPoP proof. ${DPOP_UNKNOWN_HINT}`,
      traceId: "trace-1",
    });
  });
});

describe("mapRemoteDpopEnvironmentError", () => {
  it.each([
    new RemoteEnvironmentAuthFetchError({
      message: "Failed to fetch remote environment endpoint.",
      cause: new TypeError("Failed to fetch"),
    }),
    new RemoteEnvironmentAuthTimeoutError({
      requestUrl: "https://environment.example.test",
      timeoutMs: 10_000,
    }),
  ])("suggests another network when the relay endpoint cannot be reached: $_tag", (error) => {
    const mapped = mapRemoteDpopEnvironmentError(error);
    expect(mapped).toMatchObject({
      _tag: "ConnectionTransientError",
      detail: `${error.message} ${NETWORK_BLOCKING_HINT}`,
    });
  });

  it("keeps a direct host's clock refusal apart from a refused pairing", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        dpopFailureReason: "time_window",
        traceId: "trace-clock",
      }),
      "direct",
    );
    expect(mapped).toMatchObject({ via: "direct", failureCause: "clock_skew" });
    expect(isHostCredentialRefusal(mapped)).toBe(false);
  });
});

describe("mapRemoteEnvironmentError / mapRemoteDpopEnvironmentError", () => {
  it("maps expired and revoked sessions without adding a clock-skew hint", () => {
    const expired = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      credentialFailureReason: "session_expired",
      traceId: "trace-expired",
    });
    const mappedDirect = mapRemoteEnvironmentError(expired, "direct");
    expect(mappedDirect).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "session_expired",
      detail: "The environment session has expired.",
      hop: "server",
      via: "direct",
    });
    expect(isHostCredentialRefusal(mappedDirect)).toBe(true);

    const mappedDpop = mapRemoteDpopEnvironmentError(expired, "direct");
    expect(mappedDpop).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "session_expired",
      detail: "The environment session has expired.",
    });
    expect(mappedDpop.detail).not.toContain("clock skew");

    const revoked = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        credentialFailureReason: "session_revoked",
        traceId: "trace-revoked",
      }),
      "direct",
    );
    expect(revoked).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "session_revoked",
      detail: "The environment session was revoked.",
    });
    expect(isHostCredentialRefusal(revoked)).toBe(true);
  });

  it("maps missing credentials and non-clock DPoP proof failures to distinct causes", () => {
    expect(
      mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "missing_credential",
          traceId: "trace-missing",
        }),
        "direct",
      ),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "missing_credential",
      detail: "The environment did not receive credentials for this request.",
    });

    expect(
      mapRemoteDpopEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          dpopFailureReason: "request_mismatch",
          traceId: "trace-dpop",
        }),
        "direct",
      ),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      failureCause: "dpop_proof_rejected",
    });
  });
});
