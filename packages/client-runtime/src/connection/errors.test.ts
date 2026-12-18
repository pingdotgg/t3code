import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import { RelayEnvironmentConnectNotAuthorizedError } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import {
  isHostCredentialRefusal,
  mapCloudSessionTokenError,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";

describe("mapCloudSessionTokenError", () => {
  it.each([
    [401, "authentication"],
    [403, "authentication"],
    [429, "network"],
    [503, "network"],
  ] as const)("preserves the sign-in provider's HTTP %i response", (status, reason) => {
    const error = mapCloudSessionTokenError({
      message: "Could not read the session token",
      cause: { status },
    });
    expect(error).toMatchObject({ reason, httpStatus: status, hop: "relay" });
  });

  it("maps local keychain storage failures to device hop and fetch timeouts to relay timeout", () => {
    const storageError = mapCloudSessionTokenError({
      message: "Timed out obtaining the T3 Connect session token (storage).",
      cause: {
        stage: "storage",
        message: "Timed out during Clerk token storage getItem after 3500ms",
      },
    });
    expect(storageError).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "timeout",
      hop: "device",
    });

    const rawIpcStorageError = mapCloudSessionTokenError({
      message: "Could not obtain the T3 Connect session token.",
      cause: new Error(
        "Error invoking remote method 'clerk:token-cache:get': Error: Timed out during Clerk token storage getItem after 3500ms.",
      ),
    });
    expect(rawIpcStorageError).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "timeout",
      hop: "device",
    });

    const timeoutError = mapCloudSessionTokenError({
      message: "Timed out obtaining the T3 Connect session token (timeout).",
      cause: {
        stage: "timeout",
        message: "Clerk session token request timed out after 10000ms",
      },
    });
    expect(timeoutError).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "timeout",
      hop: "relay",
    });
  });
});

describe("mapManagedRelayError", () => {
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
      detail: "The environment's T3 Connect tunnel is still being set up.",
      traceId: "trace-connect-refused",
    });
    expect(mapConnectRefusal("endpoint_provider_not_managed")).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
      detail: expect.stringContaining("turn T3 Connect on"),
    });
    expect(mapConnectRefusal(undefined)).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
    });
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
