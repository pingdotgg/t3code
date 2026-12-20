import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { RelayEnvironmentEndpointFailure } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";

import { MarkedText } from "../errors/translatable.ts";

const ConnectionTargetBase = {
  environmentId: EnvironmentId,
  label: Schema.String,
};

export class PrimaryConnectionTarget extends Schema.TaggedClass<
  PrimaryConnectionTarget,
  { readonly brand: unique symbol }
>()("PrimaryConnectionTarget", {
  ...ConnectionTargetBase,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
}) {}

export class BearerConnectionTarget extends Schema.TaggedClass<
  BearerConnectionTarget,
  { readonly brand: unique symbol }
>()("BearerConnectionTarget", {
  ...ConnectionTargetBase,
  connectionId: Schema.String,
}) {}

export class RelayConnectionTarget extends Schema.TaggedClass<
  RelayConnectionTarget,
  { readonly brand: unique symbol }
>()("RelayConnectionTarget", {
  ...ConnectionTargetBase,
}) {}

export class SshConnectionTarget extends Schema.TaggedClass<
  SshConnectionTarget,
  { readonly brand: unique symbol }
>()("SshConnectionTarget", {
  ...ConnectionTargetBase,
  connectionId: Schema.String,
}) {}

export class BridgedConnectionTarget extends Schema.TaggedClass<
  BridgedConnectionTarget,
  { readonly brand: unique symbol }
>()("BridgedConnectionTarget", {
  ...ConnectionTargetBase,
  connectionId: Schema.String,
}) {}

export const ConnectionTarget = Schema.Union([
  PrimaryConnectionTarget,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  BridgedConnectionTarget,
]);
export type ConnectionTarget = typeof ConnectionTarget.Type;

export const PersistedConnectionTarget = Schema.Union([
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  BridgedConnectionTarget,
]);
export type PersistedConnectionTarget = typeof PersistedConnectionTarget.Type;

export type NetworkStatus = "unknown" | "offline" | "online";

export const ConnectionTransientReason = Schema.Literals([
  "network",
  "timeout",
  "transport",
  "endpoint-unavailable",
  "relay-unavailable",
  "remote-unavailable",
  "session-pending",
  "approval-pending",
]);
export type ConnectionTransientReason = typeof ConnectionTransientReason.Type;

export const ConnectionBlockedReason = Schema.Literals([
  "authentication",
  "configuration",
  "permission",
  "unsupported",
]);
export type ConnectionBlockedReason = typeof ConnectionBlockedReason.Type;

/** A part of the path to an environment: this device, T3 Connect, the host's tunnel, or T3 Code on the host. */
export const ConnectionHop = Schema.Literals(["device", "relay", "tunnel", "server"]);
export type ConnectionHop = typeof ConnectionHop.Type;

/** The relay's endpoint failures plus the causes the client can name from other errors. */
export const ConnectionFailureCause = Schema.Literals([
  ...RelayEnvironmentEndpointFailure.literals,
  "clock_skew",
  "gateway_error",
  "session_expired",
  "session_revoked",
  "missing_credential",
  "dpop_proof_rejected",
  "not_linked",
  "relay_error",
  "tunnel_pending",
  "tunnel_not_enabled",
  "approval_pending",
]);
export type ConnectionFailureCause = typeof ConnectionFailureCause.Type;

/**
 * Where and why a failure happened, when the code that saw it knows. See
 * `presentConnectionDiagnosis`. `via` names the route when the hop alone does
 * not: T3 Code on the host can fail behind the tunnel or on a direct route.
 */
const ConnectionFailureFields = {
  hop: Schema.optionalKey(ConnectionHop),
  via: Schema.optionalKey(Schema.Literals(["relay", "direct"])),
  failureCause: Schema.optionalKey(ConnectionFailureCause),
  httpStatus: Schema.optionalKey(Schema.Number),
};

export class ConnectionTransientError extends Schema.TaggedError<
  ConnectionTransientError,
  { readonly brand: unique symbol }
>()("ConnectionTransientError", {
  reason: ConnectionTransientReason,
  detail: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  traceId: Schema.optionalKey(Schema.String),
  verificationCode: Schema.optionalKey(Schema.String),
  approvalMethod: Schema.optionalKey(Schema.Literal("host-cli")),
  ...ConnectionFailureFields,
}) {
  override get message(): string {
    return this.detail;
  }
}

export class ConnectionBlockedError extends Schema.TaggedError<
  ConnectionBlockedError,
  { readonly brand: unique symbol }
>()("ConnectionBlockedError", {
  reason: ConnectionBlockedReason,
  detail: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  traceId: Schema.optionalKey(Schema.String),
  ...ConnectionFailureFields,

  serverUpdateRequired: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type ConnectionAttemptError = ConnectionTransientError | ConnectionBlockedError;

export const DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;

export type PreparedHttpAuthorization =
  | {
      readonly _tag: "Bearer";
      readonly token: string;
    }
  | {
      readonly _tag: "Dpop";
      readonly accessToken: string;
      readonly expiresAtEpochMs: number;
      /** Set when the token renews directly with the host instead of through T3 Connect. */
      readonly directConnection?: DirectDpopConnection;
    };

export interface DirectDpopConnection {
  /** The credential store key. */
  readonly connectionId: string;
  readonly httpBaseUrl: string;
}

export type NoiseMediaOrigins = Readonly<
  Record<"asset" | "device" | "browser" | "tunnel", string>
> & {
  readonly bridge?: string;
};

/** Outer transport state for an SSH-bridged connection (`Client C -> Host A -> Host B`). */
export interface PreparedBridgeAuth {
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly bridgeId: string;
  /** HTTP client that attaches A's outer bridge auth (ticket header or Noise media fetch). */
  readonly httpClient?: import("effect/http/HttpClient").HttpClient;
  /** Path-prefixed asset base URL (includes `/a/<assetTicket>` on non-Noise HTTP/HTTPS). */
  readonly assetBaseUrl?: string;
  /** Current outer bridge ticket for non-Noise WS query params (`?t3BridgeTicket=`). */
  readonly wsTicketParam?: string;
  /** Refreshes a fresh outer API/asset ticket on demand when A is on non-Noise HTTP/HTTPS. */
  readonly refreshTickets?: () => import("effect/Effect").Effect<
    { readonly apiTicket: string; readonly assetBaseUrl: string },
    ConnectionAttemptError
  >;
  /** Opens a WebSocket through A's browser Noise media transport when A is over browser Noise. */
  readonly openBrowserSocket?: (url: string) => import("../device/hubAccess.ts").DeviceMediaSocket;
}

export interface PreparedConnection {
  readonly browserMedia?: import("../device/hubAccess.ts").DeviceMediaTransport;
  readonly mediaOrigins?: NoiseMediaOrigins;
  readonly noiseHttpClient?: import("effect/http/HttpClient").HttpClient;
  readonly bridgeAuth?: PreparedBridgeAuth;
  readonly transport?: "noise";
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly target: ConnectionTarget;
  /** What the server said about itself while this connection was prepared. */
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export type SupervisorConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "backoff"
  | "connected"
  | "blocked";

export type ConnectionAttemptStage = "preparing" | "opening" | "synchronizing";

export interface SupervisorConnectionState {
  readonly desired: boolean;
  readonly network: NetworkStatus;
  readonly phase: SupervisorConnectionPhase;
  readonly stage: ConnectionAttemptStage | null;
  readonly attempt: number;
  readonly generation: number;
  readonly lastFailure: ConnectionAttemptError | null;
  readonly retryAt: number | null;
  /** While connected: saved routes whose host refused this device's credential on the way. */
  readonly refusedRouteIds: ReadonlyArray<string>;
  /**
   * Counts returns of the app from the background after which the live socket answered its
   * probe, so it had delivered every earlier update. Missing until the first.
   */
  readonly confirmedResumes?: number;
}

export const NO_REFUSED_ROUTES: ReadonlyArray<string> = Object.freeze([]);

export type ConnectionProjectionPhase = "disconnected" | "synchronizing" | "ready";

export function connectionProjectionPhase(
  state: SupervisorConnectionState,
): ConnectionProjectionPhase {
  switch (state.phase) {
    case "connecting":
      return "synchronizing";
    case "connected":
      return "ready";
    case "available":
    case "offline":
    case "backoff":
    case "blocked":
      return "disconnected";
  }
}

export const AVAILABLE_CONNECTION_STATE: SupervisorConnectionState = Object.freeze({
  desired: false,
  network: "unknown",
  phase: "available",
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  retryAt: null,
  refusedRouteIds: NO_REFUSED_ROUTES,
});
