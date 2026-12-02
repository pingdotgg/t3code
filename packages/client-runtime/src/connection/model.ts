import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { RelayEnvironmentEndpointFailure } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";

import { MarkedText } from "../errors/translatable.ts";

const ConnectionTargetBase = {
  environmentId: EnvironmentId,
  label: Schema.String,
};

export class PrimaryConnectionTarget extends Schema.TaggedClass<PrimaryConnectionTarget>()(
  "PrimaryConnectionTarget",
  {
    ...ConnectionTargetBase,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
  },
) {}

export class BearerConnectionTarget extends Schema.TaggedClass<BearerConnectionTarget>()(
  "BearerConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export class RelayConnectionTarget extends Schema.TaggedClass<RelayConnectionTarget>()(
  "RelayConnectionTarget",
  {
    ...ConnectionTargetBase,
  },
) {}

export class SshConnectionTarget extends Schema.TaggedClass<SshConnectionTarget>()(
  "SshConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export const ConnectionTarget = Schema.Union([
  PrimaryConnectionTarget,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
]);
export type ConnectionTarget = typeof ConnectionTarget.Type;

export const PersistedConnectionTarget = Schema.Union([
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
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

/** A part of the path to an environment: this device, OpenConnect, the host's tunnel, or mncode on the host. */
export const ConnectionHop = Schema.Literals(["device", "relay", "tunnel", "server"]);
export type ConnectionHop = typeof ConnectionHop.Type;

/** The relay's endpoint failures plus the causes the client can name from other errors. */
export const ConnectionFailureCause = Schema.Literals([
  ...RelayEnvironmentEndpointFailure.literals,
  "clock_skew",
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
 * not: mncode on the host can fail behind the tunnel or on a direct route.
 */
const ConnectionFailureFields = {
  hop: Schema.optionalKey(ConnectionHop),
  via: Schema.optionalKey(Schema.Literals(["relay", "direct"])),
  failureCause: Schema.optionalKey(ConnectionFailureCause),
  httpStatus: Schema.optionalKey(Schema.Number),
};

export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()(
  "ConnectionTransientError",
  {
    reason: ConnectionTransientReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    /** The code this device shows while the host decides whether to trust it. */
    verificationCode: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ConnectionBlockedError extends Schema.TaggedError<ConnectionBlockedError>()(
  "ConnectionBlockedError",
  {
    reason: ConnectionBlockedReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,

    serverUpdateRequired: Schema.optionalKey(Schema.Boolean),
  },
) {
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
      /** Set when the token renews directly with the host instead of through OpenConnect. */
      readonly directConnection?: DirectDpopConnection;
    };

export interface DirectDpopConnection {
  /** The credential store key. */
  readonly connectionId: string;
  readonly httpBaseUrl: string;
}

export interface PreparedConnection {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly target: ConnectionTarget;
  /** What the server said about itself while this connection was prepared. */
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  readonly e2ee?: {
    readonly environmentPublicKey: string;
    readonly clientDpopThumbprint?: string;
  };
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

/**
 * Returns a human-readable invariant violation if `state` encodes an illegal
 * combination of supervisor phase and payload fields, or `null` when valid.
 */
export function validateSupervisorConnectionState(state: SupervisorConnectionState): string | null {
  if (!Number.isInteger(state.attempt) || state.attempt < 0) {
    return `attempt must be a non-negative integer (got ${state.attempt})`;
  }
  if (!Number.isInteger(state.generation) || state.generation < 0) {
    return `generation must be a non-negative integer (got ${state.generation})`;
  }
  if (state.phase === "connecting") {
    if (state.stage === null) return "connecting state must specify an attempt stage";
    if (!state.desired) return "connecting state requires desired=true";
    if (state.retryAt !== null) return "connecting state must not carry retryAt";
  } else if (state.stage !== null) {
    return `${state.phase} state must not carry an attempt stage (${state.stage})`;
  }

  if (state.phase === "backoff") {
    if (state.retryAt === null || !Number.isFinite(state.retryAt)) {
      return "backoff state must carry a finite retryAt timestamp";
    }
  } else if (state.retryAt !== null) {
    return `${state.phase} state must not carry retryAt`;
  }

  if (state.phase === "connected") {
    if (!state.desired) return "connected state requires desired=true";
    if (state.lastFailure !== null) return "connected state must clear lastFailure";
  } else if (state.refusedRouteIds.length > 0) {
    return `${state.phase} state must not carry refusedRouteIds`;
  }

  if (state.phase === "available") {
    if (state.desired) return "available state requires desired=false";
    if (state.lastFailure !== null) return "available state must clear lastFailure";
  }

  if (state.phase === "blocked" && state.lastFailure === null) {
    return "blocked state must carry lastFailure";
  }

  return null;
}

export function isValidSupervisorConnectionState(state: SupervisorConnectionState): boolean {
  return validateSupervisorConnectionState(state) === null;
}

export function assertValidSupervisorConnectionState(
  state: SupervisorConnectionState,
): SupervisorConnectionState {
  const violation = validateSupervisorConnectionState(state);
  if (violation !== null) {
    throw new Error(`Invalid SupervisorConnectionState: ${violation}`);
  }
  return state;
}
