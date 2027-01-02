import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import { mSource, msg, type M } from "gt-i18n";

import { orchestrationProtocolCompatibilityError } from "./connection/compatibility.ts";
import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { relayOfflineReasonMessage } from "./relay/index.ts";

export interface AvailableCloudEnvironmentPresentation {
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly statusText: string;
  /** The same in a few words, for a list that has the full text behind a tap. */
  readonly summary: string;
}

export function availableCloudEnvironmentPresentation(
  input: {
    readonly isStatusPending: boolean;
    readonly status: RelayEnvironmentStatusResponse | null;
    readonly statusError: string | null;
    readonly statusErrorTraceId: string | null;
  },
  resolve: M = mSource,
): AvailableCloudEnvironmentPresentation {
  const compatibilityError =
    input.status?.descriptor === undefined
      ? null
      : orchestrationProtocolCompatibilityError(input.status.descriptor);
  if (compatibilityError !== null) {
    const message = errorDisplayMessage(compatibilityError, resolve) ?? compatibilityError.message;
    return {
      connectionError: message,
      connectionErrorTraceId: null,
      connectionState: "unsupported",
      statusText: message,
      summary: resolve(msg("Client not supported")),
    };
  }
  if (input.status?.status === "online") {
    return {
      connectionError: null,
      connectionErrorTraceId: null,
      connectionState: "available",
      statusText: resolve(msg("Available · Relay online")),
      summary: resolve(msg("Not on this device")),
    };
  }

  if (input.status?.status === "offline") {
    const connectionError =
      relayOfflineReasonMessage(input.status, resolve) ??
      input.status.error ??
      resolve(msg("Relay is offline."));
    return {
      connectionError,
      connectionErrorTraceId: input.status.traceId ?? null,
      connectionState: "error",
      statusText: connectionError,
      summary: resolve(msg({ context: "connection status" })`Offline`),
    };
  }

  if (input.statusError) {
    return {
      connectionError: input.statusError,
      connectionErrorTraceId: input.statusErrorTraceId,
      connectionState: "error",
      statusText: input.statusError,
      summary: resolve(msg("Status unknown")),
    };
  }

  return {
    connectionError: null,
    connectionErrorTraceId: null,
    connectionState: "available",
    statusText: input.isStatusPending
      ? resolve(msg("Available · Checking relay status..."))
      : resolve(msg("Available · Relay status unknown")),
    summary: resolve(msg("Not on this device")),
  };
}

export type CloudEnvironmentDiscoveryState = "rows" | "loading" | "error" | "offline" | "empty";

/**
 * What the T3 Connect list shows when discovery settles. Offline discovery
 * carries no error, so without its own state it reads as an empty account.
 * A real error outranks offline so its message and trace ID stay visible.
 */
export function cloudEnvironmentDiscoveryState(input: {
  readonly hasRows: boolean;
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly hasError: boolean;
}): CloudEnvironmentDiscoveryState {
  if (input.hasRows) return "rows";
  if (input.refreshing) return "loading";
  if (input.hasError) return "error";
  if (input.offline) return "offline";
  return "empty";
}
