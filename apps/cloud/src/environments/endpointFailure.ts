import type { RelayEnvironmentEndpointFailure } from "@t3tools/contracts/relay";
import * as HttpClientError from "effect/http/HttpClientError";

/** Turns a failed request through the tunnel into the cause the client shows the user. */
export const diagnoseEndpointFailure = (
  cause: unknown,
): {
  readonly endpointFailure: RelayEnvironmentEndpointFailure;
  readonly endpointStatus?: number;
} => {
  if (!HttpClientError.isHttpClientError(cause)) return { endpointFailure: "invalid_response" };
  const endpointStatus = cause.response?.status;
  if (endpointStatus === undefined) return { endpointFailure: "unknown" };
  // Statuses the tunnel itself answers with; any other came from the machine's own server.
  const byStatus: Record<number, RelayEnvironmentEndpointFailure> = {
    530: "tunnel_down",
    502: "origin_unreachable",
    503: "origin_unreachable",
    504: "timeout",
  };
  return { endpointFailure: byStatus[endpointStatus] ?? "invalid_response", endpointStatus };
};
