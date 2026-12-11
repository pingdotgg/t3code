import {
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentEndpointUnavailableError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { mapManagedRelayConnectError, mapManagedRelayError } from "./errors.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";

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

describe("mapManagedRelayConnectError", () => {
  const relayFailure = (
    relayError: RelayEnvironmentEndpointTimedOutError | RelayEnvironmentEndpointUnavailableError,
  ) =>
    new ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: relayError,
      relayError,
      traceId: relayError.traceId,
    });
  const wakeTimedOut = relayFailure(
    new RelayEnvironmentEndpointTimedOutError({
      code: "environment_endpoint_timed_out",
      traceId: "trace-wake",
    }),
  );
  const wakeFailed = relayFailure(
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      endpointFailure: "tunnel_down",
      traceId: "trace-wake-failed",
    }),
  );
  const deadlineExceeded = new ManagedRelayRequestFailedError({
    action: "connect relay environment",
    cause: new Error("relay_request_deadline_exceeded"),
    status: 504,
  });

  it("calls the account's sandbox waking only while the relay holds its connect", () => {
    expect(mapManagedRelayConnectError(wakeTimedOut, { sandbox: true })).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "sandbox-waking",
      traceId: "trace-wake",
    });
    expect(mapManagedRelayConnectError(deadlineExceeded, { sandbox: true })).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "sandbox-waking",
      httpStatus: 504,
    });
    expect(mapManagedRelayConnectError(wakeFailed, { sandbox: true })).toMatchObject({
      reason: "endpoint-unavailable",
      failureCause: "tunnel_down",
    });
    expect(mapManagedRelayConnectError(wakeTimedOut, { sandbox: false })).toMatchObject({
      reason: "timeout",
    });
    expect(mapManagedRelayConnectError(deadlineExceeded, { sandbox: false })).toMatchObject({
      reason: "relay-unavailable",
    });
  });
});
