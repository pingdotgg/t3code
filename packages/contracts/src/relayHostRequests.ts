import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * T3 Connect host requests: a machine without an account token asks to join an
 * account, and a signed-in device approves or rejects it. `linked` means the host
 * claimed the approval once. It never authorizes another link. Terminal states
 * never change again.
 */
export const RelayHostRequestStatus = Schema.Literals([
  "pending",
  "approved",
  "linked",
  "rejected",
  "cancelled",
  "expired",
]);
export type RelayHostRequestStatus = typeof RelayHostRequestStatus.Type;

export const RelayHostRequestId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^hr_[A-Za-z0-9_-]{16,64}$/u),
);
export type RelayHostRequestId = typeof RelayHostRequestId.Type;

const ShortText = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));

/** What the machine says about itself. Clients label it as reported, never as verified. */
export const RelayHostRequestReported = Schema.Struct({
  hostName: ShortText(128),
  platform: ShortText(32),
  arch: ShortText(32),
  version: ShortText(64),
});
export type RelayHostRequestReported = typeof RelayHostRequestReported.Type;

/** What the relay saw from the request's network. Never the IP address. */
export const RelayHostRequestObserved = Schema.Struct({
  country: Schema.NullOr(Schema.String),
  city: Schema.NullOr(Schema.String),
  asOrganization: Schema.NullOr(Schema.String),
});
export type RelayHostRequestObserved = typeof RelayHostRequestObserved.Type;

/** The account-side view of a request. Clients derive the verification code from these fields. */
export const RelayHostRequest = Schema.Struct({
  requestId: RelayHostRequestId,
  status: RelayHostRequestStatus,
  environmentId: EnvironmentId,
  environmentPublicKey: TrimmedNonEmptyString,
  hostKeyThumbprint: TrimmedNonEmptyString,
  managedTunnelsEnabled: Schema.Boolean,
  reported: RelayHostRequestReported,
  observed: Schema.NullOr(RelayHostRequestObserved),
  createdAt: TrimmedNonEmptyString,
  lastSeenAt: TrimmedNonEmptyString,
  expiresAt: TrimmedNonEmptyString,
  decidedAt: Schema.NullOr(TrimmedNonEmptyString),
});
export type RelayHostRequest = typeof RelayHostRequest.Type;

export const RelayListHostRequestsResponse = Schema.Struct({
  requests: Schema.Array(RelayHostRequest),
});
export type RelayListHostRequestsResponse = typeof RelayListHostRequestsResponse.Type;

export const RelayHostRequestParams = Schema.Struct({ requestId: RelayHostRequestId });

/** Approving names the exact key the approver saw, so a different key can never ride along. */
export const RelayApproveHostRequestPayload = Schema.Struct({
  hostKeyThumbprint: TrimmedNonEmptyString,
});
export type RelayApproveHostRequestPayload = typeof RelayApproveHostRequestPayload.Type;

// Host side. Every call carries a short-lived JWT signed by the environment's own key.

const HostProofClaims = {
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  sub: TrimmedNonEmptyString,
  jti: TrimmedNonEmptyString,
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: EnvironmentId,
  environmentPublicKey: TrimmedNonEmptyString,
} as const;

export const RelayHostRequestCreateProofPayload = Schema.Struct({
  ...HostProofClaims,
  action: Schema.Literal("create"),
  address: ShortText(320),
  managedTunnelsEnabled: Schema.Boolean,
  // The relay replaces an unusable name with "unknown" before it reaches clients.
  reported: Schema.Struct({
    ...RelayHostRequestReported.fields,
    hostName: Schema.String.check(Schema.isMaxLength(128)),
  }),
});
export type RelayHostRequestCreateProofPayload = typeof RelayHostRequestCreateProofPayload.Type;

export const RelayHostRequestActionProofPayload = Schema.Struct({
  ...HostProofClaims,
  action: Schema.Literals(["poll", "cancel"]),
  requestId: RelayHostRequestId,
});
export type RelayHostRequestActionProofPayload = typeof RelayHostRequestActionProofPayload.Type;

export const RelayHostRequestProofRequest = Schema.Struct({ proof: TrimmedNonEmptyString });
export type RelayHostRequestProofRequest = typeof RelayHostRequestProofRequest.Type;

/** The host-side view. It never names the account or address the request went to. */
export const RelayHostRequestHostView = Schema.Struct({
  requestId: RelayHostRequestId,
  status: RelayHostRequestStatus,
  expiresAt: TrimmedNonEmptyString,
  /** A link challenge for the approving account, present only while approved. */
  challenge: Schema.NullOr(TrimmedNonEmptyString),
  /** The relay takes proofs with the direct_access scope. An older one rejects them. */
  directAccess: Schema.optional(Schema.Boolean),
});
export type RelayHostRequestHostView = typeof RelayHostRequestHostView.Type;

export const RelayHostRequestInvalidReason = Schema.Literals([
  "invalid_proof",
  "invalid_address",
  "key_mismatch",
]);
export type RelayHostRequestInvalidReason = typeof RelayHostRequestInvalidReason.Type;

export class RelayHostRequestInvalidError extends Schema.TaggedError<RelayHostRequestInvalidError>()(
  "RelayHostRequestInvalidError",
  {
    code: Schema.Literal("host_request_invalid"),
    reason: RelayHostRequestInvalidReason,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `Host request is invalid: ${this.reason}`;
  }
}

/** Same answer for a missing request and one addressed to someone else. */
export class RelayHostRequestNotFoundError extends Schema.TaggedError<RelayHostRequestNotFoundError>()(
  "RelayHostRequestNotFoundError",
  {
    code: Schema.Literal("host_request_not_found"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return "Host request not found";
  }
}

/** The request already left the state this action needs; `status` is where it is now. */
export class RelayHostRequestConflictError extends Schema.TaggedError<RelayHostRequestConflictError>()(
  "RelayHostRequestConflictError",
  {
    code: Schema.Literal("host_request_conflict"),
    status: RelayHostRequestStatus,
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Host request is already ${this.status}`;
  }
}

export class RelayHostRequestRateLimitedError extends Schema.TaggedError<RelayHostRequestRateLimitedError>()(
  "RelayHostRequestRateLimitedError",
  {
    code: Schema.Literal("host_request_rate_limited"),
    traceId: TrimmedNonEmptyString,
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return "Too many host requests. Try again later.";
  }
}
