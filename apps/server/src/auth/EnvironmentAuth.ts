import {
  AuthAccessTokenType,
  AuthAccessWriteScope,
  AuthMcpClientAccess,
  AuthOrchestrationOperateScope,
  AuthAdministrativeClientScopes,
  AuthStandardClientScopes,
  type AuthAccessTokenResult,
  type AuthBrowserSessionResult,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthConnectDevice,
  type AuthCreatePairingCredentialInput,
  type AuthEnvironmentScope,
  type AuthPairingLink,
  type AuthPairingCredentialResult,
  type AuthProxySessionRequest,
  type AuthProxySessionResult,
  AuthSessionId,
  type AuthSessionState,
  authScopeResponse,
  type ServerAuthDescriptor,
  type ServerAuthSessionMethod,
  type AuthWebSocketTicketResult,
  type AuthWebSocketTicketUse,
  DpopFailureReason,
  type DpopFailureReason as DpopFailureReasonType,
  EnvironmentAuthCredentialFailureReason,
  type EnvironmentAuthCredentialFailureReason as EnvironmentAuthCredentialFailureReasonType,
  mcpClientScopes,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as ProxyIdentity from "./ProxyIdentity.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import { REUSABLE_DEV_SESSION_EXPIRES_AT, resolveReusableDevAuth } from "./ReusableDevAuth.ts";
import { checkRequestDpopProof, verifyRequestDpopProof } from "./dpop.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  MCP_APPROVAL_SUBJECT_PREFIX,
  PEER_LINK_PAIRING_SUBJECT_PREFIX,
} from "../persistence/AuthPairingLinks.ts";
import { requestUrl } from "../requestUrl.ts";

const DEFAULT_SESSION_SUBJECT = "cli-issued-session";
export const INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT = "administrative-bootstrap";
/** Sessions and pairing links T3 Connect minted for a device signed in to the linked account. */
export const CLOUD_CONNECT_SUBJECT = "cloud-connect";
/** Sessions a person got by signing in through the organization's identity gateway. */
const PROXY_SIGN_IN_SUBJECT = "proxy-sign-in";
// New proxy sessions per minute. Each sign-in on a device needs one, so the per-person limit
// only slows a client that loops. Requests through a remote gateway all arrive from its
// address, so the per-source limit is a budget for everyone behind it, checked before any
// signature work; the per-person limit is the one that tells clients apart.
const PROXY_SESSIONS_PER_PRINCIPAL = 10;
const PROXY_SESSIONS_PER_SOURCE = 120;
const PROXY_SESSION_RATE_WINDOW = Duration.minutes(1);

export interface IssuedPairingLink {
  readonly id: string;
  readonly credential: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: DateTime.Utc;
  readonly expiresAt: DateTime.Utc;
}

export interface IssuedBearerSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly method: "bearer-access-token";
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
  readonly client: AuthClientMetadata;
  readonly expiresAt: DateTime.Utc;
}

// MCP client tokens are restricted to /mcp; HTTP API and WebSocket RPC would bypass their access cap.
const MCP_CLIENT_SUBJECT = "mcp-client";
const MCP_CLIENT_SESSION_TTL = Duration.days(30);
// A peer link's session moves back out to its full lifetime when a call finds it this far
// short, so a used link never expires and a busy one writes at most once per step.
const PEER_LINK_RENEWAL_STEP = Duration.days(1);

// A device pairing with its DPoP key renews the session itself, so the token can be short and
// the device stays signed in while used. One idle for the whole window pairs again.
const RENEWABLE_ACCESS_TOKEN_TTL = Duration.hours(1);
const RENEWABLE_SESSION_WINDOW = Duration.days(30);
const PAIRING_LINK_SUBJECT = "one-time-token";

export interface McpClientSession {
  readonly sessionId: AuthSessionId;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  /** Another T3 Code environment's link, whose work here stays within it. */
  readonly peerLink: boolean;
  /** When a peer link's session ends unless it is used again; the linking side keeps this. */
  readonly linkExpiresAt?: DateTime.Utc;
}

/** What Connections calls a client session: its label, or its browser and system. */
export const clientSessionLabel = (client: AuthClientMetadata | undefined): string =>
  client?.label ??
  ([client?.browser, client?.os].filter((part) => part !== undefined).join(" on ") ||
    "T3 Code client");

export interface AuthenticatedSession {
  readonly sessionId: AuthSessionId;
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
  readonly expiresAt?: DateTime.DateTime;
  /** Set when a person got this session by signing in through the identity gateway. */
  readonly proxy?: SessionStore.ProxySessionBinding;
}

const serverAuthInternalErrorContext = {
  cause: Schema.Defect(),
};

export class ServerAuthBootstrapCredentialValidationError extends Schema.TaggedError<ServerAuthBootstrapCredentialValidationError>()(
  "ServerAuthBootstrapCredentialValidationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to validate bootstrap credential.";
  }
}

export class ServerAuthSessionCredentialValidationError extends Schema.TaggedError<ServerAuthSessionCredentialValidationError>()(
  "ServerAuthSessionCredentialValidationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to validate session credential.";
  }
}

export class ServerAuthAuthenticatedSessionIssueError extends Schema.TaggedError<ServerAuthAuthenticatedSessionIssueError>()(
  "ServerAuthAuthenticatedSessionIssueError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue authenticated session.";
  }
}

export class ServerAuthAuthenticatedAccessTokenIssueError extends Schema.TaggedError<ServerAuthAuthenticatedAccessTokenIssueError>()(
  "ServerAuthAuthenticatedAccessTokenIssueError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue authenticated access token.";
  }
}

export class ServerAuthPairingLinkCreationError extends Schema.TaggedError<ServerAuthPairingLinkCreationError>()(
  "ServerAuthPairingLinkCreationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to create pairing link.";
  }
}

export class ServerAuthPairingLinksListError extends Schema.TaggedError<ServerAuthPairingLinksListError>()(
  "ServerAuthPairingLinksListError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to list pairing links.";
  }
}

export class ServerAuthPairingLinkRevocationError extends Schema.TaggedError<ServerAuthPairingLinkRevocationError>()(
  "ServerAuthPairingLinkRevocationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke pairing link.";
  }
}

export class ServerAuthSessionTokenIssueError extends Schema.TaggedError<ServerAuthSessionTokenIssueError>()(
  "ServerAuthSessionTokenIssueError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue session token.";
  }
}

export class ServerAuthSessionsListError extends Schema.TaggedError<ServerAuthSessionsListError>()(
  "ServerAuthSessionsListError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to list sessions.";
  }
}

export class ServerAuthSessionRevocationError extends Schema.TaggedError<ServerAuthSessionRevocationError>()(
  "ServerAuthSessionRevocationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke session.";
  }
}

export class ServerAuthOtherSessionsRevocationError extends Schema.TaggedError<ServerAuthOtherSessionsRevocationError>()(
  "ServerAuthOtherSessionsRevocationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke other sessions.";
  }
}

export class ServerAuthWebSocketTokenIssueError extends Schema.TaggedError<ServerAuthWebSocketTokenIssueError>()(
  "ServerAuthWebSocketTokenIssueError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue websocket token.";
  }
}

export class ServerAuthDpopReplayStateRecordError extends Schema.TaggedError<ServerAuthDpopReplayStateRecordError>()(
  "ServerAuthDpopReplayStateRecordError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to record DPoP proof replay state.";
  }
}

export class ServerAuthDpopReplayKeyCalculationError extends Schema.TaggedError<ServerAuthDpopReplayKeyCalculationError>()(
  "ServerAuthDpopReplayKeyCalculationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to calculate DPoP replay key.";
  }
}

export class ServerAuthLinkedCloudAccountVerificationError extends Schema.TaggedError<ServerAuthLinkedCloudAccountVerificationError>()(
  "ServerAuthLinkedCloudAccountVerificationError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Could not verify the linked cloud account.";
  }
}

export class ServerAuthLinkedCloudAccountReadError extends Schema.TaggedError<ServerAuthLinkedCloudAccountReadError>()(
  "ServerAuthLinkedCloudAccountReadError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Could not read the linked cloud account.";
  }
}

export class ServerAuthLinkedCloudAccountMissingError extends Schema.TaggedError<ServerAuthLinkedCloudAccountMissingError>()(
  "ServerAuthLinkedCloudAccountMissingError",
  {},
) {
  override get message(): string {
    return "Cloud linked user is not installed for this environment.";
  }
}

export class ServerAuthCloudLinkJwtSigningError extends Schema.TaggedError<ServerAuthCloudLinkJwtSigningError>()(
  "ServerAuthCloudLinkJwtSigningError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to sign cloud link JWT.";
  }
}

export class ServerAuthCloudMintPublicKeyMissingError extends Schema.TaggedError<ServerAuthCloudMintPublicKeyMissingError>()(
  "ServerAuthCloudMintPublicKeyMissingError",
  {},
) {
  override get message(): string {
    return "Cloud mint public key is not installed for this environment.";
  }
}

export class ServerAuthCloudRelayIssuerMissingError extends Schema.TaggedError<ServerAuthCloudRelayIssuerMissingError>()(
  "ServerAuthCloudRelayIssuerMissingError",
  {},
) {
  override get message(): string {
    return "Cloud relay issuer is not installed for this environment.";
  }
}

export class ServerAuthCloudHealthJwtSigningError extends Schema.TaggedError<ServerAuthCloudHealthJwtSigningError>()(
  "ServerAuthCloudHealthJwtSigningError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to sign cloud health JWT.";
  }
}

export class ServerAuthCloudMintJwtSigningError extends Schema.TaggedError<ServerAuthCloudMintJwtSigningError>()(
  "ServerAuthCloudMintJwtSigningError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to sign cloud mint JWT.";
  }
}

export class ServerAuthConnectDevicesError extends Schema.TaggedError<ServerAuthConnectDevicesError>()(
  "ServerAuthConnectDevicesError",
  {
    ...serverAuthInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to update T3 Connect devices.";
  }
}

export const ServerAuthInternalError = Schema.Union([
  ServerAuthBootstrapCredentialValidationError,
  ServerAuthSessionCredentialValidationError,
  ServerAuthAuthenticatedSessionIssueError,
  ServerAuthAuthenticatedAccessTokenIssueError,
  ServerAuthPairingLinkCreationError,
  ServerAuthPairingLinksListError,
  ServerAuthPairingLinkRevocationError,
  ServerAuthSessionTokenIssueError,
  ServerAuthSessionsListError,
  ServerAuthSessionRevocationError,
  ServerAuthOtherSessionsRevocationError,
  ServerAuthWebSocketTokenIssueError,
  ServerAuthDpopReplayStateRecordError,
  ServerAuthDpopReplayKeyCalculationError,
  ServerAuthLinkedCloudAccountVerificationError,
  ServerAuthLinkedCloudAccountReadError,
  ServerAuthLinkedCloudAccountMissingError,
  ServerAuthCloudLinkJwtSigningError,
  ServerAuthCloudMintPublicKeyMissingError,
  ServerAuthCloudRelayIssuerMissingError,
  ServerAuthCloudHealthJwtSigningError,
  ServerAuthCloudMintJwtSigningError,
  ServerAuthConnectDevicesError,
]);
export type ServerAuthInternalError = typeof ServerAuthInternalError.Type;
export const isServerAuthInternalError = Schema.is(ServerAuthInternalError);

export class ServerAuthMissingCredentialError extends Schema.TaggedError<ServerAuthMissingCredentialError>()(
  "ServerAuthMissingCredentialError",
  {},
) {
  override get message(): string {
    return "Server authentication credential is missing.";
  }
}

export class ServerAuthInvalidCredentialError extends Schema.TaggedError<ServerAuthInvalidCredentialError>()(
  "ServerAuthInvalidCredentialError",
  {
    diagnostic: Schema.optional(Schema.String),
    credentialFailureReason: Schema.optionalKey(EnvironmentAuthCredentialFailureReason),
    dpopFailureReason: Schema.optionalKey(DpopFailureReason),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Server authentication credential is invalid.";
  }
}

/**
 * The identity gateway's sign-in decided this request: it is missing or expired, names someone
 * who may not use this machine, could not be verified, or the session it backed is over. Also
 * `proxy_required`, for a credential the gateway did not issue where only those are accepted.
 */
export class ServerAuthProxyError extends Schema.TaggedError<ServerAuthProxyError>()(
  "ServerAuthProxyError",
  {
    code: Schema.Literals([
      "proxy_sign_in_required",
      "session_ended",
      "proxy_access_denied",
      "proxy_required",
      "proxy_verifier_unavailable",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Proxy sign-in refused the request (${this.code}).`;
  }
}

// A proxy refusal is a credential refusal to every caller that does not tell them apart.
export const ServerAuthCredentialError = Schema.Union([
  ServerAuthMissingCredentialError,
  ServerAuthInvalidCredentialError,
  ServerAuthProxyError,
]);
export type ServerAuthCredentialError = typeof ServerAuthCredentialError.Type;
export const isServerAuthCredentialError = Schema.is(ServerAuthCredentialError);
export const serverAuthCredentialReason = (
  error: ServerAuthCredentialError,
): "missing_credential" | "invalid_credential" =>
  error._tag === "ServerAuthMissingCredentialError" ? "missing_credential" : "invalid_credential";

export const serverAuthCredentialFailureReason = (
  error: ServerAuthCredentialError,
): EnvironmentAuthCredentialFailureReasonType | undefined =>
  error._tag === "ServerAuthInvalidCredentialError" ? error.credentialFailureReason : undefined;

const toProxyError = (error: ProxyIdentity.ProxyIdentityError) =>
  new ServerAuthProxyError({
    code:
      error._tag === "ProxyAssertionRequiredError"
        ? "proxy_sign_in_required"
        : error._tag === "ProxyVerifierUnavailableError"
          ? "proxy_verifier_unavailable"
          : "proxy_access_denied",
    cause: error,
  });

export const serverAuthDpopFailureReason = (
  error: ServerAuthCredentialError,
): DpopFailureReasonType | undefined =>
  error._tag === "ServerAuthInvalidCredentialError" ? error.dpopFailureReason : undefined;

export class ServerAuthInvalidScopeError extends Schema.TaggedError<ServerAuthInvalidScopeError>()(
  "ServerAuthInvalidScopeError",
  {},
) {
  override get message(): string {
    return "The requested authentication scope is invalid.";
  }
}

export class ServerAuthScopeNotGrantedError extends Schema.TaggedError<ServerAuthScopeNotGrantedError>()(
  "ServerAuthScopeNotGrantedError",
  {},
) {
  override get message(): string {
    return "The requested authentication scope was not granted.";
  }
}

export const ServerAuthInvalidRequestError = Schema.Union([
  ServerAuthInvalidScopeError,
  ServerAuthScopeNotGrantedError,
]);
export type ServerAuthInvalidRequestError = typeof ServerAuthInvalidRequestError.Type;
export const isServerAuthInvalidRequestError = Schema.is(ServerAuthInvalidRequestError);
export const serverAuthInvalidRequestReason = (
  error: ServerAuthInvalidRequestError,
): "invalid_scope" | "scope_not_granted" =>
  error._tag === "ServerAuthInvalidScopeError" ? "invalid_scope" : "scope_not_granted";

/** The credential is fine, but the host has not approved this T3 Connect device yet. */
export class ServerAuthConnectApprovalPendingError extends Schema.TaggedError<ServerAuthConnectApprovalPendingError>()(
  "ServerAuthConnectApprovalPendingError",
  {},
) {
  override get message(): string {
    return "This T3 Connect device is waiting for approval.";
  }
}

export class ServerAuthMcpApprovalCodeError extends Schema.TaggedError<ServerAuthMcpApprovalCodeError>()(
  "ServerAuthMcpApprovalCodeError",
  { reason: Schema.Literals(["unknown_or_used", "not_a_pairing_code", "insufficient_scope"]) },
) {
  override get message(): string {
    return this.reason === "insufficient_scope"
      ? "That pairing code cannot grant this access. It has not been used, so choose an access level it grants, or create a code with the standard scopes."
      : this.reason === "not_a_pairing_code"
        ? "That is not a one-time pairing code."
        : "That pairing code is unknown, expired, or already used.";
  }
}

export class ServerAuthProxySessionRequestError extends Schema.TaggedError<ServerAuthProxySessionRequestError>()(
  "ServerAuthProxySessionRequestError",
  {
    reason: Schema.Literals([
      "conflicting_credential",
      "environment_mismatch",
      "not_a_proxy_session",
    ]),
  },
) {
  override get message(): string {
    return `The proxy session request is invalid (${this.reason}).`;
  }
}

export class ServerAuthRateLimitedError extends Schema.TaggedError<ServerAuthRateLimitedError>()(
  "ServerAuthRateLimitedError",
  { retryAfterSeconds: Schema.Int },
) {
  override get message(): string {
    return "Too many sign-in attempts.";
  }
}

export class ServerAuthForbiddenOperationError extends Schema.TaggedError<ServerAuthForbiddenOperationError>()(
  "ServerAuthForbiddenOperationError",
  {},
) {
  override get message(): string {
    return "The current authentication session cannot revoke itself.";
  }
}

export class EnvironmentAuth extends Context.Service<
  EnvironmentAuth,
  {
    readonly getDescriptor: () => Effect.Effect<ServerAuthDescriptor>;
    readonly getSessionState: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<AuthSessionState, ServerAuthInternalError>;
    readonly createBrowserSession: (
      credential: string,
      requestMetadata: AuthClientMetadata,
      previousSessionToken?: string,
    ) => Effect.Effect<
      {
        readonly response: AuthBrowserSessionResult;
        readonly sessionToken: string;
        readonly cookieName?: string;
        readonly expireNormalCookie?: boolean;
      },
      ServerAuthInvalidCredentialError | ServerAuthProxyError | ServerAuthInternalError
    >;
    readonly exchangeBootstrapCredentialForAccessToken: (
      credential: string,
      requestedScopes: ReadonlyArray<AuthEnvironmentScope> | undefined,
      requestMetadata: AuthClientMetadata,
      input?: {
        readonly proofKeyThumbprint?: string;
      },
    ) => Effect.Effect<
      AuthAccessTokenResult,
      | ServerAuthInvalidCredentialError
      | ServerAuthProxyError
      | ServerAuthInvalidRequestError
      | ServerAuthConnectApprovalPendingError
      | ServerAuthInternalError
    >;
    /**
     * Renews the session `accessToken` belongs to. A proxy session renews only while `request`
     * still carries the gateway's sign-in for the same person.
     */
    readonly renewAccessToken: (
      accessToken: string,
      proofKeyThumbprint: string,
      consumeProof: Effect.Effect<void, ServerAuthInvalidCredentialError | ServerAuthInternalError>,
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<
      AuthAccessTokenResult,
      ServerAuthInvalidCredentialError | ServerAuthProxyError | ServerAuthInternalError
    >;
    /**
     * Issues a device-bound session to the person the identity gateway signed in on `request`,
     * with the scopes they are assigned. The request's DPoP proof is the device's key.
     */
    readonly createProxySession: (
      request: HttpServerRequest.HttpServerRequest,
      input: AuthProxySessionRequest,
      requestMetadata: AuthClientMetadata,
    ) => Effect.Effect<
      AuthProxySessionResult,
      | ServerAuthProxyError
      | ServerAuthProxySessionRequestError
      | ServerAuthRateLimitedError
      | ServerAuthInvalidCredentialError
      | ServerAuthInternalError
    >;
    /**
     * Whether a signed asset link may be served on `request`. A link a proxy session minted
     * needs that session live and the gateway's sign-in for the same person; where proxy
     * sign-in is required, a link no session is bound to is refused.
     */
    readonly admitAssetRequest: (
      request: HttpServerRequest.HttpServerRequest,
      boundSessionId: string | undefined,
    ) => Effect.Effect<boolean>;
    /**
     * Completes when the proxy session a served asset link is bound to is revoked or its lease
     * ends unrenewed, so a transfer still in progress stops with it.
     */
    readonly awaitAssetSessionEnd: (boundSessionId: string) => Effect.Effect<void>;
    /** Ends the caller's own proxy session. Other sessions go through `revokeClientSession`. */
    readonly revokeOwnProxySession: (
      session: Pick<AuthenticatedSession, "sessionId" | "proxy">,
    ) => Effect.Effect<void, ServerAuthProxySessionRequestError | ServerAuthInternalError>;
    readonly createPairingLink: (input?: {
      readonly ttl?: Duration.Duration;
      readonly label?: string;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly subject?: string;
      readonly proofKeyThumbprint?: string;
      readonly purpose?: "startup";
      readonly mcpApproval?: AuthMcpClientAccess;
      readonly requiresConnectApproval?: boolean;
    }) => Effect.Effect<
      IssuedPairingLink,
      ServerAuthInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    /**
     * The one-time credential T3 Connect hands a device. With approval required, an untrusted
     * device key gets one that waits for approval, and keeps it across retries.
     */
    readonly issueConnectCredential: (input: {
      readonly proofKeyThumbprint: string;
      readonly requireApproval: boolean;
    }) => Effect.Effect<
      { readonly credential: string; readonly expiresAt: DateTime.Utc },
      ServerAuthInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly approveConnectDevice: (
      pairingLinkId: string,
    ) => Effect.Effect<boolean, ServerAuthInternalError>;
    /** Pairing link ids of waiting devices that show this code; more than one is ambiguous. */
    readonly connectRequestsShowingCode: (
      verificationCode: string,
    ) => Effect.Effect<ReadonlyArray<string>, ServerAuthInternalError>;
    /** Trusted devices that show this code; more than one is ambiguous. */
    readonly connectDevicesShowingCode: (
      verificationCode: string,
    ) => Effect.Effect<ReadonlyArray<AuthConnectDevice>, ServerAuthInternalError>;
    readonly listConnectDevices: () => Effect.Effect<
      ReadonlyArray<AuthConnectDevice>,
      ServerAuthInternalError
    >;
    /** Stops trusting a device key and ends the sessions it holds. */
    readonly revokeConnectDevice: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<boolean, ServerAuthInternalError>;
    readonly issuePairingCredential: (
      input?: AuthCreatePairingCredentialInput,
      /** Only a proof from this key redeems the code. */
      proofKeyThumbprint?: string,
    ) => Effect.Effect<
      AuthPairingCredentialResult,
      ServerAuthInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly issueStartupPairingCredential: () => Effect.Effect<
      AuthPairingCredentialResult,
      ServerAuthInternalError
    >;
    readonly listPairingLinks: (input?: {
      readonly excludeSubjects?: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<AuthPairingLink>, ServerAuthInternalError>;
    readonly revokePairingLink: (id: string) => Effect.Effect<boolean, ServerAuthInternalError>;
    readonly issueSession: (input?: {
      readonly ttl?: Duration.Duration;
      readonly subject?: string;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly label?: string;
    }) => Effect.Effect<
      IssuedBearerSession,
      ServerAuthInternalError | ManagedLimits.ManagedPolicyRefusedError
    >;
    readonly listSessions: () => Effect.Effect<
      ReadonlyArray<AuthClientSession>,
      ServerAuthInternalError
    >;
    readonly revokeSession: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<boolean, ServerAuthInternalError>;
    readonly listClientSessions: (
      currentSessionId: AuthSessionId,
    ) => Effect.Effect<ReadonlyArray<AuthClientSession>, ServerAuthInternalError>;
    /** Revokes a session; one bound to a device key takes the device's trust and sessions with it. */
    readonly revokeClient: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<boolean, ServerAuthInternalError>;
    readonly revokeClientSession: (
      currentSessionId: AuthSessionId,
      targetSessionId: AuthSessionId,
    ) => Effect.Effect<boolean, ServerAuthForbiddenOperationError | ServerAuthInternalError>;
    readonly revokeOtherClientSessions: (
      currentSessionId: AuthSessionId,
    ) => Effect.Effect<number, ServerAuthInternalError>;
    readonly authenticateHttpRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<AuthenticatedSession, ServerAuthCredentialError | ServerAuthInternalError>;
    readonly authenticateWebSocketUpgrade: (
      request: HttpServerRequest.HttpServerRequest,
      use: AuthWebSocketTicketUse,
    ) => Effect.Effect<AuthenticatedSession, ServerAuthCredentialError | ServerAuthInternalError>;
    readonly issueWebSocketTicket: (
      session: Pick<AuthenticatedSession, "sessionId" | "proofKeyThumbprint" | "proxy">,
      input?: { readonly use?: AuthWebSocketTicketUse },
    ) => Effect.Effect<AuthWebSocketTicketResult, ServerAuthInternalError>;
    readonly issueStartupPairingUrl: (
      baseUrl: string,
    ) => Effect.Effect<string, ServerAuthInternalError>;
    readonly authenticateMcpClient: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpClientSession, ServerAuthCredentialError | ServerAuthInternalError>;
    /** Ends the MCP client session `token` belongs to. False when it is no live MCP client token. */
    readonly revokeMcpClientToken: (
      token: string,
    ) => Effect.Effect<boolean, ServerAuthInternalError>;
    /** How many times "revoke all others" has run since this server started. */
    readonly otherSessionRevocationCount: Effect.Effect<number>;
    readonly issueMcpClientSession: (input: {
      readonly label: string;
      readonly access: AuthMcpClientAccess;
      readonly peerLink: boolean;
      readonly client: AuthClientMetadata;
      /**
       * `otherSessionRevocationCount` read before the sign-in was approved. The session is
       * refused when "revoke all others" has run since.
       */
      readonly approvedAtRevocationCount?: number;
    }) => Effect.Effect<
      {
        readonly sessionId: AuthSessionId;
        readonly token: string;
        readonly expiresAt: DateTime.DateTime;
      },
      ServerAuthInvalidCredentialError | ServerAuthInternalError
    >;
    /**
     * Spends a code covering all granted scopes and returns the level it approves. A level-bound
     * code must name `access`. Rejects desktop grants and leaves refused codes unspent.
     */
    readonly consumeMcpApprovalCode: (
      code: string,
      access: AuthMcpClientAccess,
      peerLink?: boolean,
    ) => Effect.Effect<
      AuthMcpClientAccess,
      ServerAuthMcpApprovalCodeError | ServerAuthInternalError
    >;
  }
>()("t3/auth/EnvironmentAuth") {}

type BootstrapExchangeResult = {
  readonly response: AuthBrowserSessionResult;
  readonly sessionToken: string;
  readonly cookieName?: string;
  readonly expireNormalCookie?: boolean;
};

const AUTHORIZATION_PREFIX = "Bearer ";
const DPOP_AUTHORIZATION_PREFIX = "DPoP ";
const WebSocketUpgradeQuery = Schema.Struct({
  wsTicket: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
  dpop: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
});
const decodeWebSocketUpgradeQuery = Schema.decodeEffect(WebSocketUpgradeQuery);

const bySessionPriority = (left: AuthClientSession, right: AuthClientSession) => {
  const leftCanManage = left.scopes.includes(AuthAccessWriteScope);
  const rightCanManage = right.scopes.includes(AuthAccessWriteScope);
  if (leftCanManage !== rightCanManage) {
    return leftCanManage ? -1 : 1;
  }
  if (left.connected !== right.connected) {
    return left.connected ? -1 : 1;
  }
  return right.issuedAt.epochMilliseconds - left.issuedAt.epochMilliseconds;
};

function toBootstrapExchangeError(
  cause: PairingGrantStore.BootstrapCredentialError,
): ServerAuthInvalidCredentialError | ServerAuthInternalError {
  if (PairingGrantStore.isBootstrapCredentialInternalError(cause)) {
    return new ServerAuthBootstrapCredentialValidationError({ cause });
  }

  return new ServerAuthInvalidCredentialError({
    cause,
  });
}

const rejectMcpClientAudience = <S extends { readonly subject: string }>(session: S) =>
  session.subject === MCP_CLIENT_SUBJECT
    ? Effect.fail(
        new ServerAuthInvalidCredentialError({
          diagnostic: "MCP client sessions are only accepted by the MCP endpoint.",
        }),
      ).pipe(Effect.tap(() => Effect.logWarning("Rejected an MCP client session outside /mcp.")))
    : Effect.succeed(session);

const sessionCredentialFailureReason = (
  cause: SessionStore.SessionCredentialInvalidError,
): EnvironmentAuthCredentialFailureReasonType | undefined => {
  switch (cause._tag) {
    case "SessionTokenExpiredError":
    case "WebSocketSessionExpiredError":
      return "session_expired";
    case "SessionTokenRevokedError":
    case "WebSocketSessionRevokedError":
      return "session_revoked";
    default:
      return undefined;
  }
};

const toSessionVerificationError = (cause: SessionStore.SessionCredentialError) => {
  if (cause._tag === "ProxySessionEndedError") {
    return new ServerAuthProxyError({ code: "session_ended", cause });
  }
  if (cause._tag === "SessionProxyBindingMismatchError") {
    return new ServerAuthProxyError({ code: "proxy_access_denied", cause });
  }
  if (!SessionStore.isSessionCredentialInvalidError(cause)) {
    return new ServerAuthSessionCredentialValidationError({ cause });
  }
  const credentialFailureReason = sessionCredentialFailureReason(cause);
  return new ServerAuthInvalidCredentialError({
    ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
    cause,
  });
};

const mapSessionVerificationErrors = <A, R>(
  effect: Effect.Effect<A, SessionStore.SessionCredentialError, R>,
): Effect.Effect<
  A,
  ServerAuthInvalidCredentialError | ServerAuthProxyError | ServerAuthInternalError,
  R
> => effect.pipe(Effect.mapError(toSessionVerificationError));

export function parseBearerToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const header = request.headers["authorization"];
  if (typeof header !== "string" || !/^Bearer /i.test(header)) {
    return null;
  }
  const token = header.slice(AUTHORIZATION_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

function parseDpopToken(request: HttpServerRequest.HttpServerRequest): string | null {
  const header = request.headers["authorization"];
  if (typeof header !== "string" || !/^DPoP /i.test(header)) {
    return null;
  }
  const token = header.slice(DPOP_AUTHORIZATION_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

export function selectRequestCredential(
  request: HttpServerRequest.HttpServerRequest,
  cookieName: string,
  legacyCookieName: string | undefined,
) {
  const cookieToken = request.cookies[cookieName];
  if (cookieToken) {
    return { token: cookieToken, source: "cookie" } as const;
  }

  const bearerToken = parseBearerToken(request);
  if (bearerToken !== null) {
    return { token: bearerToken, source: "bearer" } as const;
  }

  const dpopToken = parseDpopToken(request);
  if (dpopToken !== null) {
    return { token: dpopToken, source: "dpop" } as const;
  }

  const legacyToken = legacyCookieName ? request.cookies[legacyCookieName] : undefined;
  if (legacyToken !== undefined) {
    return { token: legacyToken, source: "legacy-cookie" } as const;
  }

  return undefined;
}

type RequestCredentialSource = NonNullable<ReturnType<typeof selectRequestCredential>>["source"];

export const isBrowserCookieCredential = (source: RequestCredentialSource | "dev-cookie") =>
  source === "cookie" || source === "legacy-cookie" || source === "dev-cookie";

function firstHeaderValue(value: string | undefined): string | undefined {
  const first = value?.split(",")[0]?.trim().toLowerCase();
  return first && first.length > 0 ? first : undefined;
}

// Missing Origin allows same-origin reads and non-browser clients; otherwise require
// same-origin Sec-Fetch-Site, this server's host (including X-Forwarded-Host), or a trusted app origin.
function isBrowserOriginAllowed(
  request: HttpServerRequest.HttpServerRequest,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  if (request.headers["sec-fetch-site"] === "same-origin") return true;
  if (trustedOrigins.has(origin)) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  if (originHost === "") return false;
  return (
    originHost === firstHeaderValue(request.headers.host) ||
    originHost === firstHeaderValue(request.headers["x-forwarded-host"])
  );
}

/** @public */
export const make = Effect.gen(function* () {
  const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
  const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
  const sessions = yield* SessionStore.SessionStore;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const descriptor = yield* policy.getDescriptor();
  const config = yield* ServerConfig.ServerConfig;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const devAuth = resolveReusableDevAuth(config);
  const proxyIdentity = yield* ProxyIdentity.ProxyIdentity;
  const proxyRequired = ManagedLimits.requiresProxySignIn(managedPolicy);
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;

  // The local record of who signed in, was refused, renewed and was cut off. Only opaque ids
  // and reason codes: never an assertion, a proof, a cookie or a raw identity claim.
  const auditProxySignIn = (event: string, fields: Readonly<Record<string, unknown>> = {}) =>
    Effect.logInfo("Proxy sign-in event.", {
      event,
      environmentId,
      provider: proxyIdentity.trust?.provider.kind,
      ...fields,
    });

  type AdmittedSession = {
    readonly sessionId: AuthSessionId;
    readonly proxy?: SessionStore.ProxySessionBinding;
  };

  /**
   * Whether this request may use `session`. A proxy session needs the gateway's sign-in for the
   * same person on every request; where proxy sign-in is required, no other session gets in.
   * Follow it with `confirmProxySessionLive` once every other check on the request is done.
   */
  const matchProxyIdentity = <S extends AdmittedSession>(
    request: HttpServerRequest.HttpServerRequest,
    session: S,
  ): Effect.Effect<S, ServerAuthProxyError> => {
    const binding = session.proxy;
    if (binding === undefined) {
      return proxyRequired
        ? Effect.fail(new ServerAuthProxyError({ code: "proxy_required" }))
        : Effect.succeed(session);
    }
    return proxyIdentity.identify(request).pipe(
      Effect.mapError(toProxyError),
      Effect.filterOrFail(
        (principal) => principal.principalId === binding.principalId,
        () => new ServerAuthProxyError({ code: "proxy_access_denied" }),
      ),
      Effect.as(session),
    );
  };

  /**
   * Reads a proxy session once more, as the last step before its request goes through. Checking
   * the sign-in can wait on a key fetch and checking a proof writes to the database; the lease
   * may have run out or a revoke landed in that time.
   */
  const confirmProxySessionLive = <S extends AdmittedSession>(
    session: S,
  ): Effect.Effect<S, ServerAuthInvalidCredentialError> =>
    session.proxy === undefined
      ? Effect.succeed(session)
      : sessions.liveProxyBinding(session.sessionId).pipe(
          Effect.filterOrFail(
            Option.isSome,
            () =>
              new ServerAuthInvalidCredentialError({
                diagnostic: "The proxy session ended while its request was checked.",
                credentialFailureReason: "session_expired",
              }),
          ),
          Effect.as(session),
        );

  const admitSession = <S extends AdmittedSession>(
    request: HttpServerRequest.HttpServerRequest,
    session: S,
  ) => matchProxyIdentity(request, session).pipe(Effect.flatMap(confirmProxySessionLive));

  const authenticateToken = (
    token: string,
  ): Effect.Effect<
    AuthenticatedSession,
    ServerAuthInvalidCredentialError | ServerAuthProxyError | ServerAuthInternalError
  > =>
    sessions.verify(token).pipe(
      Effect.tapError((cause) =>
        SessionStore.isSessionCredentialInvalidError(cause)
          ? Effect.logWarning("Rejected authenticated session credential.").pipe(
              Effect.annotateLogs({
                reason: cause.message,
              }),
            )
          : Effect.void,
      ),
      mapSessionVerificationErrors,
      Effect.flatMap(rejectMcpClientAudience),
      Effect.map((session) => ({
        sessionId: session.sessionId,
        subject: session.subject,
        method: session.method,
        scopes: session.scopes,
        ...(session.proofKeyThumbprint ? { proofKeyThumbprint: session.proofKeyThumbprint } : {}),
        ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
        ...(session.proxy ? { proxy: session.proxy } : {}),
      })),
    );

  const resolveRequestCredential = (request: HttpServerRequest.HttpServerRequest) => {
    const selectedCredential = selectRequestCredential(
      request,
      sessions.cookieName,
      sessions.legacyCookieName,
    );
    const hasAuthorization = request.headers.authorization !== undefined;
    const devCookieToken = devAuth ? request.cookies[devAuth.cookieName] : undefined;
    return (
      selectedCredential ??
      (!hasAuthorization && devCookieToken !== undefined
        ? { token: devCookieToken, source: "dev-cookie" as const }
        : undefined)
    );
  };

  // Cookies span ports; reject cookie-authenticated requests and sockets from other same-site origins.
  const trustedBrowserOrigins = new Set<string>([
    ...(config.devUrl ? [config.devUrl.origin] : []),
    ...DESKTOP_RENDERER_ORIGINS,
    ...config.devAllowedOrigins,
  ]);

  const authenticateRequest = (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.Effect<AuthenticatedSession, ServerAuthCredentialError | ServerAuthInternalError> => {
    const dpopToken = parseDpopToken(request);
    const credential = resolveRequestCredential(request);
    if (!credential?.token) {
      return Effect.fail(new ServerAuthMissingCredentialError({}));
    }
    if (
      isBrowserCookieCredential(credential.source) &&
      !isBrowserOriginAllowed(request, trustedBrowserOrigins)
    ) {
      return Effect.fail(
        new ServerAuthInvalidCredentialError({
          diagnostic: "Browser sessions are only accepted from the app's own origin.",
        }),
      );
    }
    return authenticateToken(credential.token).pipe(
      Effect.flatMap((session) => matchProxyIdentity(request, session)),
      Effect.flatMap((session) => {
        if (session.proofKeyThumbprint) {
          if (!dpopToken || dpopToken !== credential.token) {
            return Effect.fail(
              new ServerAuthInvalidCredentialError({
                diagnostic: "DPoP-bound access token requires DPoP authorization.",
                dpopFailureReason: "invalid_proof",
              }),
            );
          }
          return verifyRequestDpopProof({
            request,
            expectedThumbprint: session.proofKeyThumbprint,
            expectedAccessToken: dpopToken,
          }).pipe(
            Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
            Effect.provideService(Digest.Digest, digest),
            Effect.as(session),
          );
        }
        if (dpopToken) {
          return Effect.fail(
            new ServerAuthInvalidCredentialError({
              diagnostic: "DPoP authorization requires a proof-bound access token.",
              dpopFailureReason: "invalid_proof",
            }),
          );
        }
        return Effect.succeed(session);
      }),
      Effect.flatMap(confirmProxySessionLive),
    );
  };

  const getSessionState: EnvironmentAuth["Service"]["getSessionState"] = (request) =>
    authenticateRequest(request).pipe(
      Effect.map(
        (session) =>
          ({
            authenticated: true,
            auth: descriptor,
            ...authScopeResponse(session.scopes),
            sessionMethod: session.method,
            sessionId: session.sessionId,
            ...(session.expiresAt ? { expiresAt: DateTime.toUtc(session.expiresAt) } : {}),
          }) satisfies AuthSessionState,
      ),
      Effect.catchIf(isServerAuthCredentialError, () =>
        Effect.succeed({
          authenticated: false,
          auth: descriptor,
        } satisfies AuthSessionState),
      ),
      Effect.withSpan("EnvironmentAuth.getSessionState"),
    );

  // T3 Connect credential issuance, DPoP exchanges and device revocation take turns. Two mints
  // at once would open two requests with one code, and a revoke landing between an exchange
  // spending its credential and trusting the key would be undone by that exchange.
  const connectTrustLock = yield* Semaphore.make(1);

  // Counts "revoke all others" runs. An exchange or sign-in approval that began before a run
  // issues its session here, under the lock the run holds, so it cannot leave a session behind.
  const otherSessionRevocations = yield* Ref.make(0);
  const issueUnlessOthersRevokedSince = <A, E>(since: number, issue: Effect.Effect<A, E>) =>
    Ref.get(otherSessionRevocations).pipe(
      Effect.flatMap((count): Effect.Effect<A, E | ServerAuthInvalidCredentialError> =>
        count === since
          ? issue
          : Effect.fail(
              new ServerAuthInvalidCredentialError({
                diagnostic: "All other sessions were revoked before this one was issued.",
                credentialFailureReason: "session_revoked",
              }),
            ),
      ),
      connectTrustLock.withPermits(1),
    );

  const createBrowserSession: EnvironmentAuth["Service"]["createBrowserSession"] = Effect.fn(
    "EnvironmentAuth.createBrowserSession",
  )(function* (credential, requestMetadata, previousSessionToken) {
    // First, so a reusable dev credential gets the same answer as any other here.
    if (proxyRequired) return yield* new ServerAuthProxyError({ code: "proxy_required" });
    if (devAuth?.matches(credential)) {
      return yield* sessions.verify(credential).pipe(
        mapSessionVerificationErrors,
        Effect.flatMap((session) =>
          DateTime.now.pipe(
            Effect.map(
              (now) =>
                ({
                  response: {
                    authenticated: true,
                    ...authScopeResponse(session.scopes),
                    sessionMethod: session.method,
                    expiresAt: DateTime.toUtc(DateTime.add(now, { days: 30 })),
                  } satisfies AuthBrowserSessionResult,
                  sessionToken: credential,
                  cookieName: devAuth.cookieName,
                  expireNormalCookie: true,
                }) satisfies BootstrapExchangeResult,
            ),
          ),
        ),
        Effect.withSpan("EnvironmentAuth.createBrowserSession"),
      );
    }
    const revocationsAtStart = yield* Ref.get(otherSessionRevocations);
    const previousSession =
      previousSessionToken === undefined
        ? undefined
        : yield* sessions.verify(previousSessionToken).pipe(
            Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.void),
            Effect.mapError((cause) => new ServerAuthSessionCredentialValidationError({ cause })),
          );
    const grant = yield* bootstrapCredentials
      .consume(credential)
      .pipe(Effect.mapError(toBootstrapExchangeError));
    const session = yield* issueUnlessOthersRevokedSince(
      revocationsAtStart,
      sessions
        .issue({
          method: "browser-session-cookie",
          subject: grant.subject,
          scopes: grant.scopes,
          ...(previousSession?.method === "browser-session-cookie"
            ? { replaceSessionId: previousSession.sessionId }
            : {}),
          client: {
            ...requestMetadata,
            ...(grant.label ? { label: grant.label } : {}),
          },
        })
        .pipe(Effect.mapError((cause) => new ServerAuthAuthenticatedSessionIssueError({ cause }))),
    );
    return {
      response: {
        authenticated: true,
        ...authScopeResponse(session.scopes),
        sessionMethod: session.method,
        expiresAt: DateTime.toUtc(session.expiresAt),
      } satisfies AuthBrowserSessionResult,
      sessionToken: session.token,
    } satisfies BootstrapExchangeResult;
  });

  type ResolvedBootstrapGrant = Pick<
    PairingGrantStore.BootstrapGrant,
    "scopes" | "subject" | "label"
  > & {
    readonly method: PairingGrantStore.BootstrapGrant["method"] | "reusable-dev-token";
  };
  const resolveBootstrapGrant = (
    credential: string,
    input?: {
      readonly proofKeyThumbprint?: string;
      readonly requestedScopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly requiredScopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly allowedSubject?: string;
      /** Shown to approvers when the credential waits on T3 Connect device approval. */
      readonly requestMetadata?: AuthClientMetadata;
    },
  ): Effect.Effect<
    ResolvedBootstrapGrant,
    | ServerAuthInvalidCredentialError
    | ServerAuthProxyError
    | ServerAuthInternalError
    | ServerAuthScopeNotGrantedError
    | ServerAuthConnectApprovalPendingError
  > => {
    if (!devAuth?.matches(credential)) {
      return bootstrapCredentials.consume(credential, input).pipe(
        Effect.catchTags({
          BootstrapCredentialConnectApprovalPendingError: (pending) =>
            recordConnectRequest(pending.pairingLinkId, input?.requestMetadata).pipe(
              Effect.andThen(Effect.fail(new ServerAuthConnectApprovalPendingError({}))),
            ),
        }),
        Effect.mapError((cause) =>
          cause._tag === "BootstrapCredentialScopeNotGrantedError"
            ? new ServerAuthScopeNotGrantedError({})
            : cause._tag === "ServerAuthConnectApprovalPendingError" ||
                cause._tag === "ServerAuthConnectDevicesError"
              ? cause
              : toBootstrapExchangeError(cause),
        ),
      );
    }
    return sessions.verify(credential).pipe(
      mapSessionVerificationErrors,
      Effect.filterOrFail(
        (session) =>
          input?.requiredScopes === undefined ||
          input.requiredScopes.every((scope) => session.scopes.includes(scope)),
        () => new ServerAuthScopeNotGrantedError({}),
      ),
      Effect.map(
        (session) =>
          ({
            method: "reusable-dev-token",
            scopes: session.scopes,
            subject: "reusable-dev-token-child",
          }) satisfies ResolvedBootstrapGrant,
      ),
    );
  };

  const toAccessTokenResult = (session: SessionStore.IssuedSession) =>
    DateTime.now.pipe(
      Effect.map(
        (now) =>
          ({
            access_token: session.token,
            issued_token_type: AuthAccessTokenType,
            token_type: session.proofKeyThumbprint ? "DPoP" : "Bearer",
            expires_in: Math.max(
              0,
              Math.floor((session.expiresAt.epochMilliseconds - now.epochMilliseconds) / 1000),
            ),
            scope: encodeOAuthScope(session.scopes),
          }) satisfies AuthAccessTokenResult,
      ),
    );

  const renewAccessToken: EnvironmentAuth["Service"]["renewAccessToken"] = Effect.fn(
    "EnvironmentAuth.renewAccessToken",
  )(function* (accessToken, proofKeyThumbprint, consumeProof, request) {
    const session = yield* sessions
      .renew(accessToken, {
        proofKeyThumbprint,
        ttl: RENEWABLE_ACCESS_TOKEN_TTL,
        renewalWindow: RENEWABLE_SESSION_WINDOW,
        consumeProof,
        identifyProxy: proxyIdentity.identify(request),
      })
      .pipe(
        Effect.mapError((cause) =>
          isServerAuthCredentialError(cause) || isServerAuthInternalError(cause)
            ? cause
            : ProxyIdentity.isProxyIdentityError(cause)
              ? toProxyError(cause)
              : toSessionVerificationError(cause),
        ),
        Effect.tapError((error) =>
          error._tag === "ServerAuthProxyError"
            ? auditProxySignIn("renewal_failed", { reason: error.code })
            : Effect.void,
        ),
      );
    // A paired session's token renewed where only the gateway's sessions are accepted.
    if (proxyRequired && session.resumeUntil === undefined) {
      return yield* new ServerAuthProxyError({ code: "proxy_required" });
    }
    return yield* toAccessTokenResult(session);
  });

  const proxySessionAttempts = new Map<
    string,
    { readonly since: number; readonly count: number }
  >();
  /** Counts one attempt for `key`; the seconds to wait when it is over `limit` this window. */
  const takeProxySessionSlot = (key: string, limit: number, now: number): number | undefined => {
    const window = Duration.toMillis(PROXY_SESSION_RATE_WINDOW);
    if (proxySessionAttempts.size > 1_000) {
      for (const [stale, attempt] of proxySessionAttempts) {
        if (now - attempt.since >= window) proxySessionAttempts.delete(stale);
      }
    }
    const current = proxySessionAttempts.get(key);
    const attempt =
      current === undefined || now - current.since >= window
        ? { since: now, count: 1 }
        : { since: current.since, count: current.count + 1 };
    proxySessionAttempts.set(key, attempt);
    return attempt.count > limit
      ? Math.max(1, Math.ceil((attempt.since + window - now) / 1_000))
      : undefined;
  };

  const createProxySession: EnvironmentAuth["Service"]["createProxySession"] = Effect.fn(
    "EnvironmentAuth.createProxySession",
  )(
    function* (request, input, requestMetadata) {
      const trust = proxyIdentity.trust;
      if (trust === undefined) {
        return yield* new ServerAuthProxyError({ code: "proxy_access_denied" });
      }
      // With a T3 credential sent along it would be unclear which of the two asked.
      if (
        request.headers.authorization !== undefined ||
        resolveRequestCredential(request) !== undefined
      ) {
        return yield* new ServerAuthProxySessionRequestError({ reason: "conflicting_credential" });
      }
      if (input.environmentId !== environmentId) {
        return yield* new ServerAuthProxySessionRequestError({ reason: "environment_mismatch" });
      }
      // Only the gateway's own address: the DPoP proof below is checked against this URL.
      if (!Option.exists(requestUrl(request), (url) => url.origin === trust.publicOrigin)) {
        return yield* new ServerAuthProxyError({ code: "proxy_access_denied" });
      }
      const revocationsAtStart = yield* Ref.get(otherSessionRevocations);
      const now = yield* Clock.currentTimeMillis;
      const sourceWait = takeProxySessionSlot(
        `source:${requestMetadata.ipAddress ?? "unknown"}`,
        PROXY_SESSIONS_PER_SOURCE,
        now,
      );
      if (sourceWait !== undefined) {
        return yield* new ServerAuthRateLimitedError({ retryAfterSeconds: sourceWait });
      }
      const principal = yield* proxyIdentity.identify(request).pipe(Effect.mapError(toProxyError));
      // Sampled again: verifying may have run past the end of this person's window.
      const principalWait = takeProxySessionSlot(
        `principal:${principal.principalId}`,
        PROXY_SESSIONS_PER_PRINCIPAL,
        yield* Clock.currentTimeMillis,
      );
      if (principalWait !== undefined) {
        return yield* new ServerAuthRateLimitedError({ retryAfterSeconds: principalWait });
      }
      const proof = yield* checkRequestDpopProof({ request }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
        Effect.provideService(Digest.Digest, digest),
      );
      const session = yield* issueUnlessOthersRevokedSince(
        revocationsAtStart,
        proof.consume.pipe(
          Effect.andThen(
            sessions
              .issue({
                method: "dpop-access-token",
                subject: PROXY_SIGN_IN_SUBJECT,
                scopes: principal.scopes,
                proofKeyThumbprint: proof.thumbprint,
                proxy: principal,
                client: requestMetadata,
              })
              .pipe(
                // Waiting for the lock or recording the proof can outlast the assertion. Nothing
                // is issued then, and the device asks again with a fresh one.
                Effect.mapError((cause) =>
                  cause._tag === "ProxyAssertionRequiredError"
                    ? toProxyError(cause)
                    : new ServerAuthAuthenticatedAccessTokenIssueError({ cause }),
                ),
              ),
          ),
        ),
      );
      yield* auditProxySignIn("session_issued", {
        sessionId: session.sessionId,
        principalId: principal.principalId,
      });
      return {
        ...(yield* toAccessTokenResult(session)),
        sessionId: session.sessionId,
        principalId: principal.principalId,
        resumeUntil: session.resumeUntil ?? DateTime.toUtc(session.expiresAt),
      } satisfies AuthProxySessionResult;
    },
    Effect.tapError((error) =>
      auditProxySignIn("session_rejected", {
        reason:
          error._tag === "ServerAuthProxyError"
            ? error.code
            : error._tag === "ServerAuthProxySessionRequestError"
              ? error.reason
              : error._tag === "ServerAuthRateLimitedError"
                ? "rate_limited"
                : error._tag === "ServerAuthInvalidCredentialError"
                  ? "invalid_proof"
                  : "internal_error",
      }),
    ),
  );

  const admitAssetRequest: EnvironmentAuth["Service"]["admitAssetRequest"] = Effect.fn(
    "EnvironmentAuth.admitAssetRequest",
  )(function* (request, boundSessionId) {
    if (boundSessionId === undefined) return !proxyRequired;
    const sessionId = AuthSessionId.make(boundSessionId);
    const binding = yield* sessions.liveProxyBinding(sessionId);
    if (Option.isNone(binding)) return false;
    return yield* admitSession(request, { sessionId, proxy: binding.value }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });

  // Untraced: a span here would stay open for as long as the transfer runs.
  const awaitAssetSessionEnd: EnvironmentAuth["Service"]["awaitAssetSessionEnd"] = (
    boundSessionId,
  ) => sessions.awaitInvalidation(AuthSessionId.make(boundSessionId)).pipe(Effect.ignore);

  const revokeOwnProxySession: EnvironmentAuth["Service"]["revokeOwnProxySession"] = Effect.fn(
    "EnvironmentAuth.revokeOwnProxySession",
  )(function* (session) {
    if (session.proxy === undefined) {
      return yield* new ServerAuthProxySessionRequestError({ reason: "not_a_proxy_session" });
    }
    const revoked = yield* sessions
      .revoke(session.sessionId)
      .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));
    // A second sign-out that raced the first finds nothing left to end.
    if (!revoked) return;
    yield* auditProxySignIn("session_revoked", {
      sessionId: session.sessionId,
      principalId: session.proxy.principalId,
      reason: "signed_out",
    });
  });

  const exchangeBootstrapCredentialForAccessToken: EnvironmentAuth["Service"]["exchangeBootstrapCredentialForAccessToken"] =
    (credential, requestedScopes, requestMetadata, input) => {
      const exchangeSince = (revocationsAtStart: number) =>
        resolveBootstrapGrant(credential, {
          ...input,
          requestMetadata,
          ...(requestedScopes !== undefined ? { requestedScopes } : {}),
        }).pipe(
          // Every T3 Connect key that gets in is remembered, so turning approval on later
          // keeps the devices already in use and lists them for review.
          Effect.tap((grant) =>
            grant.subject === CLOUD_CONNECT_SUBJECT && input?.proofKeyThumbprint
              ? bootstrapCredentials
                  .trustConnectDevice(input.proofKeyThumbprint, requestMetadata)
                  .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })))
              : Effect.void,
          ),
          Effect.flatMap((grant) =>
            Effect.gen(function* () {
              const grantedScopes =
                requestedScopes === undefined
                  ? grant.scopes
                  : [...new Set(requestedScopes)].filter((scope) => grant.scopes.includes(scope));
              if (grantedScopes.length === 0) {
                return yield* new ServerAuthScopeNotGrantedError({});
              }
              // Only plain pairing links renew. T3 Connect, CLI, desktop and peer sessions keep
              // their own lifetimes, so unlinking Connect or rotating a credential still cuts off.
              const renewable =
                input?.proofKeyThumbprint !== undefined &&
                grant.method === "one-time-token" &&
                grant.subject === PAIRING_LINK_SUBJECT;
              const issue = sessions
                .issue({
                  method: input?.proofKeyThumbprint ? "dpop-access-token" : "bearer-access-token",
                  subject: grant.subject,
                  scopes: grantedScopes,
                  ...(input?.proofKeyThumbprint
                    ? {
                        proofKeyThumbprint: input.proofKeyThumbprint,
                        ttl: renewable ? RENEWABLE_ACCESS_TOKEN_TTL : Duration.hours(1),
                      }
                    : {}),
                  ...(renewable ? { renewalWindow: RENEWABLE_SESSION_WINDOW } : {}),
                  replaceActiveForSubjectAndMethod: grant.method === "desktop-bootstrap",
                  client: {
                    ...requestMetadata,
                    ...(grant.label ? { label: grant.label } : {}),
                  },
                })
                .pipe(
                  Effect.mapError(
                    (cause) => new ServerAuthAuthenticatedAccessTokenIssueError({ cause }),
                  ),
                );
              // A proof-key exchange holds the lock from before it spends its credential.
              return yield* input?.proofKeyThumbprint
                ? issue
                : issueUnlessOthersRevokedSince(revocationsAtStart, issue);
            }),
          ),
          Effect.flatMap(toAccessTokenResult),
          (exchange) =>
            input?.proofKeyThumbprint ? connectTrustLock.withPermits(1)(exchange) : exchange,
        );
      // Refused before the credential is read, so a pairing code is never spent here.
      if (proxyRequired) return Effect.fail(new ServerAuthProxyError({ code: "proxy_required" }));
      return Ref.get(otherSessionRevocations).pipe(
        Effect.flatMap(exchangeSince),
        Effect.withSpan("EnvironmentAuth.exchangeBootstrapCredentialForAccessToken"),
      );
    };

  const toPairingCredential = (issued: IssuedPairingLink): AuthPairingCredentialResult => ({
    id: issued.id,
    credential: issued.credential,
    ...(issued.label ? { label: issued.label } : {}),
    expiresAt: issued.expiresAt,
  });

  const issuePairingLink = Effect.fn("EnvironmentAuth.issuePairingLink")(
    function* (input: Parameters<EnvironmentAuth["Service"]["createPairingLink"]>[0]) {
      const createdAt = yield* DateTime.now;
      const issued = yield* bootstrapCredentials.issueOneTimeToken({
        scopes: input?.scopes ?? AuthStandardClientScopes,
        subject: input?.subject ?? "one-time-token",
        ...(input?.ttl ? { ttl: input.ttl } : {}),
        ...(input?.label ? { label: input.label } : {}),
        ...(input?.proofKeyThumbprint ? { proofKeyThumbprint: input.proofKeyThumbprint } : {}),
        ...(input?.purpose ? { purpose: input.purpose } : {}),
        ...(input?.mcpApproval ? { mcpApproval: input.mcpApproval } : {}),
        ...(input?.requiresConnectApproval ? { requiresConnectApproval: true } : {}),
      });
      return {
        id: issued.id,
        credential: issued.credential,
        scopes: input?.scopes ?? AuthStandardClientScopes,
        subject: input?.subject ?? "one-time-token",
        ...(issued.label ? { label: issued.label } : {}),
        createdAt: DateTime.toUtc(createdAt),
        expiresAt: DateTime.toUtc(issued.expiresAt),
      } satisfies IssuedPairingLink;
    },
    Effect.mapError((cause) => new ServerAuthPairingLinkCreationError({ cause })),
  );

  const createPairingLink: EnvironmentAuth["Service"]["createPairingLink"] = Effect.fn(
    "EnvironmentAuth.createPairingLink",
  )(function* (input) {
    if (proxyRequired) {
      return yield* ManagedLimits.refuseWithoutProxySignIn(managedPolicy, "pairing links");
    }
    // The startup link is for a browser on this machine; every other link lets a device pair.
    if (input?.purpose !== "startup" && !ManagedLimits.allowsRemoteClients(managedPolicy)) {
      return yield* ManagedLimits.refuseRemoteClients(
        managedPolicy,
        "so this server cannot create pairing links",
      );
    }
    return yield* issuePairingLink(input);
  });

  const listPairingLinks: EnvironmentAuth["Service"]["listPairingLinks"] = (input) =>
    bootstrapCredentials.listActive().pipe(
      Effect.map((pairingLinks) => {
        const excludedSubjects = input?.excludeSubjects ?? [
          INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
        ];
        return pairingLinks
          .filter(
            (pairingLink) =>
              !excludedSubjects.includes(pairingLink.subject) &&
              !pairingLink.subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX),
          )
          .map((link) => ({ ...link, ...authScopeResponse(link.scopes) }))
          .toSorted(
            (left, right) => right.createdAt.epochMilliseconds - left.createdAt.epochMilliseconds,
          );
      }),
      Effect.mapError((cause) => new ServerAuthPairingLinksListError({ cause })),
      Effect.withSpan("EnvironmentAuth.listPairingLinks"),
    );

  const revokePairingLink: EnvironmentAuth["Service"]["revokePairingLink"] = (id) =>
    bootstrapCredentials.revoke(id).pipe(
      Effect.mapError((cause) => new ServerAuthPairingLinkRevocationError({ cause })),
      Effect.withSpan("EnvironmentAuth.revokePairingLink"),
    );

  const recordConnectRequest = (pairingLinkId: string, client: AuthClientMetadata | undefined) =>
    client === undefined
      ? Effect.void
      : bootstrapCredentials
          .recordConnectRequestClient(pairingLinkId, client)
          .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })));

  const issueConnectCredential: EnvironmentAuth["Service"]["issueConnectCredential"] = Effect.fn(
    "EnvironmentAuth.issueConnectCredential",
  )(function* ({ proofKeyThumbprint, requireApproval }) {
    return yield* issueConnectCredentialLocked({ proofKeyThumbprint, requireApproval }).pipe(
      connectTrustLock.withPermits(1),
    );
  });
  // Untraced: the issueConnectCredential span above already covers it.
  const issueConnectCredentialLocked = Effect.fnUntraced(function* ({
    proofKeyThumbprint,
    requireApproval,
  }: Parameters<EnvironmentAuth["Service"]["issueConnectCredential"]>[0]) {
    const mustWait =
      requireApproval &&
      !(yield* bootstrapCredentials
        .isConnectDeviceTrusted(proofKeyThumbprint)
        .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause }))));
    if (mustWait) {
      const pending = yield* bootstrapCredentials
        .findPendingConnect(proofKeyThumbprint)
        .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })));
      if (Option.isSome(pending)) {
        return { credential: pending.value.credential, expiresAt: pending.value.expiresAt };
      }
    }
    const issued = yield* createPairingLink({
      scopes: AuthStandardClientScopes,
      subject: CLOUD_CONNECT_SUBJECT,
      // Long enough for someone to notice the request and approve it.
      ttl: mustWait ? Duration.minutes(10) : Duration.minutes(2),
      label: "T3 Connect",
      proofKeyThumbprint,
      ...(mustWait ? { requiresConnectApproval: true } : {}),
    });
    return { credential: issued.credential, expiresAt: issued.expiresAt };
  });

  const approveConnectDevice: EnvironmentAuth["Service"]["approveConnectDevice"] = (
    pairingLinkId,
  ) =>
    bootstrapCredentials.approveConnectRequest(pairingLinkId).pipe(
      Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })),
      Effect.withSpan("EnvironmentAuth.approveConnectDevice"),
    );

  const connectRequestsShowingCode: EnvironmentAuth["Service"]["connectRequestsShowingCode"] =
    Effect.fn("EnvironmentAuth.connectRequestsShowingCode")(function* (verificationCode) {
      const wanted = normalizeVerificationCode(verificationCode);
      const links = yield* bootstrapCredentials
        .listActive()
        .pipe(Effect.mapError((cause) => new ServerAuthPairingLinksListError({ cause })));
      return links.flatMap((link) =>
        link.connectDeviceRequest !== undefined &&
        normalizeVerificationCode(link.connectDeviceRequest.verificationCode) === wanted
          ? [link.id]
          : [],
      );
    });

  const listConnectDevices: EnvironmentAuth["Service"]["listConnectDevices"] = () =>
    bootstrapCredentials.listConnectDevices().pipe(
      Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })),
      Effect.withSpan("EnvironmentAuth.listConnectDevices"),
    );

  const revokeConnectDevice: EnvironmentAuth["Service"]["revokeConnectDevice"] = Effect.fn(
    "EnvironmentAuth.revokeConnectDevice",
  )(function* (proofKeyThumbprint) {
    return yield* Effect.gen(function* () {
      const removed = yield* bootstrapCredentials
        .revokeConnectDevice(proofKeyThumbprint)
        .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })));
      const revokedSessions = yield* sessions
        .revokeByProofKey(proofKeyThumbprint)
        .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));
      return removed || revokedSessions > 0;
    }).pipe(connectTrustLock.withPermits(1));
  });

  const connectDevicesShowingCode: EnvironmentAuth["Service"]["connectDevicesShowingCode"] =
    Effect.fn("EnvironmentAuth.connectDevicesShowingCode")(function* (verificationCode) {
      const wanted = normalizeVerificationCode(verificationCode);
      return (yield* listConnectDevices()).filter(
        (device) => normalizeVerificationCode(device.verificationCode) === wanted,
      );
    });

  const issueSession: EnvironmentAuth["Service"]["issueSession"] = (input) =>
    // The server would refuse the token on every route, so say why here instead.
    (proxyRequired
      ? Effect.fail(ManagedLimits.refuseWithoutProxySignIn(managedPolicy, "issued access tokens"))
      : Effect.void
    ).pipe(Effect.andThen(issueSessionUnguarded(input)));
  const issueSessionUnguarded = (
    input: Parameters<EnvironmentAuth["Service"]["issueSession"]>[0],
  ) =>
    sessions
      .issue({
        subject: input?.subject ?? DEFAULT_SESSION_SUBJECT,
        method: "bearer-access-token",
        scopes: input?.scopes ?? AuthStandardClientScopes,
        client: {
          ...(input?.label ? { label: input.label } : {}),
          deviceType: "bot",
        },
        ...(input?.ttl ? { ttl: input.ttl } : {}),
      })
      .pipe(
        Effect.map(
          (issued) =>
            ({
              sessionId: issued.sessionId,
              token: issued.token,
              method: "bearer-access-token",
              scopes: issued.scopes,
              subject: input?.subject ?? DEFAULT_SESSION_SUBJECT,
              client: issued.client,
              expiresAt: DateTime.toUtc(issued.expiresAt),
            }) satisfies IssuedBearerSession,
        ),
        Effect.mapError((cause) => new ServerAuthSessionTokenIssueError({ cause })),
        Effect.withSpan("EnvironmentAuth.issueSession"),
      );

  const listSessions: EnvironmentAuth["Service"]["listSessions"] = () =>
    sessions.listActive().pipe(
      Effect.map((activeSessions) => activeSessions.toSorted(bySessionPriority)),
      Effect.mapError((cause) => new ServerAuthSessionsListError({ cause })),
      Effect.withSpan("EnvironmentAuth.listSessions"),
    );

  const proxyBindingOf = (sessionId: AuthSessionId) =>
    sessions
      .proxyBindingOf(sessionId)
      .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));

  const revokeSession: EnvironmentAuth["Service"]["revokeSession"] = Effect.fn(
    "EnvironmentAuth.revokeSession",
  )(function* (sessionId) {
    const proxy = yield* proxyBindingOf(sessionId);
    const revoked = yield* sessions
      .revoke(sessionId)
      .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));
    if (revoked && Option.isSome(proxy)) {
      yield* auditProxySignIn("session_revoked", {
        sessionId,
        principalId: proxy.value.principalId,
        reason: "revoked",
      });
    }
    return revoked;
  });

  const revokeOtherSessionsExcept = (sessionId: AuthSessionId) =>
    sessions.revokeAllExcept(sessionId).pipe(
      Effect.mapError((cause) => new ServerAuthOtherSessionsRevocationError({ cause })),
      Effect.withSpan("EnvironmentAuth.revokeOtherSessionsExcept"),
    );

  const issuePairingCredential: EnvironmentAuth["Service"]["issuePairingCredential"] = (
    input,
    proofKeyThumbprint,
  ) =>
    createPairingLink({
      ...(proofKeyThumbprint ? { proofKeyThumbprint } : {}),
      scopes: input?.access
        ? mcpClientScopes(input.access)
        : (input?.scopes ?? AuthStandardClientScopes),
      subject:
        input?.purpose === "peer-link" && input.access
          ? `${PEER_LINK_PAIRING_SUBJECT_PREFIX}${input.access}`
          : "one-time-token",
      ...(input?.label ? { label: input.label } : {}),
      ...(input?.access && input.purpose !== "peer-link" ? { mcpApproval: input.access } : {}),
    }).pipe(
      Effect.map((issued) => ({
        ...toPairingCredential(issued),
        ...(input?.access ? { access: input.access } : {}),
        ...(input?.access && input.purpose === "peer-link" ? { purpose: input.purpose } : {}),
      })),
      Effect.withSpan("EnvironmentAuth.issuePairingCredential"),
    );

  const issueStartupPairingCredential: EnvironmentAuth["Service"]["issueStartupPairingCredential"] =
    () => {
      if (proxyRequired) {
        return Effect.fail(
          new ServerAuthPairingLinkCreationError({
            cause: ManagedLimits.refuseWithoutProxySignIn(managedPolicy, "pairing links"),
          }),
        );
      }
      // Unguarded: startup already refused auth policies the managed policy leaves out.
      const fallback = issuePairingLink({
        scopes: AuthAdministrativeClientScopes,
        subject: INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
        purpose: "startup",
      }).pipe(Effect.map(toPairingCredential));
      if (!devAuth) {
        return fallback.pipe(Effect.withSpan("EnvironmentAuth.issueStartupPairingCredential"));
      }
      return sessions.verify(devAuth.credential).pipe(
        Effect.map(
          (session) =>
            ({
              id: session.sessionId,
              credential: devAuth.credential,
              label: "Reusable dev token",
              expiresAt: DateTime.toUtc(session.expiresAt ?? REUSABLE_DEV_SESSION_EXPIRES_AT),
            }) satisfies AuthPairingCredentialResult,
        ),
        Effect.catch((cause) =>
          SessionStore.isSessionCredentialInvalidError(cause)
            ? fallback
            : Effect.fail(new ServerAuthPairingLinkCreationError({ cause })),
        ),
        Effect.withSpan("EnvironmentAuth.issueStartupPairingCredential"),
      );
    };

  const listClientSessions: EnvironmentAuth["Service"]["listClientSessions"] = (currentSessionId) =>
    listSessions().pipe(
      Effect.map((clientSessions) =>
        clientSessions.map((clientSession): AuthClientSession => ({
          ...clientSession,
          ...authScopeResponse(clientSession.scopes),
          current: clientSession.sessionId === currentSessionId,
        })),
      ),
      Effect.withSpan("EnvironmentAuth.listClientSessions"),
    );

  const proofKeyOf = (sessionId: AuthSessionId) =>
    sessions
      .proofKeyThumbprintOf(sessionId)
      .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));

  const revokeClient: EnvironmentAuth["Service"]["revokeClient"] = Effect.fn(
    "EnvironmentAuth.revokeClient",
  )(function* (sessionId) {
    // A proxy session's key is no trusted device: only that session goes, and the person can
    // sign in again while they stay assigned. Read from the stored binding, so a session whose
    // lease has lapsed is still told apart from a device.
    if (Option.isSome(yield* proxyBindingOf(sessionId))) {
      return yield* revokeSession(sessionId);
    }
    // A T3 Connect device would otherwise mint itself a new session right away.
    return yield* Option.match(yield* proofKeyOf(sessionId), {
      onNone: () => revokeSession(sessionId),
      onSome: revokeConnectDevice,
    });
  });

  const revokeClientSession: EnvironmentAuth["Service"]["revokeClientSession"] = Effect.fn(
    "EnvironmentAuth.revokeClientSession",
  )(function* (currentSessionId, targetSessionId) {
    if (currentSessionId === targetSessionId) {
      return yield* new ServerAuthForbiddenOperationError({});
    }
    const targetProofKey = Option.getOrUndefined(yield* proofKeyOf(targetSessionId));
    // Revoking the caller's own device would cut off the caller too.
    if (
      targetProofKey !== undefined &&
      Option.getOrUndefined(yield* proofKeyOf(currentSessionId)) === targetProofKey
    ) {
      return yield* revokeSession(targetSessionId);
    }
    return yield* revokeClient(targetSessionId);
  });

  const revokeOtherClientSessions: EnvironmentAuth["Service"]["revokeOtherClientSessions"] =
    Effect.fn("EnvironmentAuth.revokeOtherClientSessions")(function* (currentSessionId) {
      const currentProofKey = yield* sessions
        .proofKeyThumbprintOf(currentSessionId)
        .pipe(Effect.mapError((cause) => new ServerAuthOtherSessionsRevocationError({ cause })));
      return yield* Effect.gen(function* () {
        yield* bootstrapCredentials
          .revokeConnectDevicesExcept(Option.getOrNull(currentProofKey))
          .pipe(Effect.mapError((cause) => new ServerAuthConnectDevicesError({ cause })));
        return yield* revokeOtherSessionsExcept(currentSessionId);
      }).pipe(
        // Counted last, after unspent links and session rows are gone, so whatever reads the
        // new count can no longer use either.
        Effect.ensuring(Ref.update(otherSessionRevocations, (count) => count + 1)),
        connectTrustLock.withPermits(1),
      );
    });

  const issueStartupPairingUrl: EnvironmentAuth["Service"]["issueStartupPairingUrl"] = (baseUrl) =>
    issueStartupPairingCredential().pipe(
      Effect.map((issued) => {
        const url = new URL(baseUrl);
        url.pathname = "/pair";
        url.searchParams.delete("token");
        url.hash = new URLSearchParams([["token", issued.credential]]).toString();
        return url.toString();
      }),
      Effect.withSpan("EnvironmentAuth.issueStartupPairingUrl"),
    );

  // Only the RPC socket's ticket is bound to the client's proof key. The media
  // routes reuse one ticket across <img>, EventSource and several sockets, and
  // each of those would need its own single-use proof.
  const issueWebSocketTicket: EnvironmentAuth["Service"]["issueWebSocketTicket"] = (
    session,
    input,
  ) => {
    // The bare ticket route serves clients older than ticket uses, with a ticket good for
    // either route and bound to no key. No such client holds a proxy session, so one asking
    // there gets the RPC ticket.
    const use = input?.use ?? (session.proxy === undefined ? undefined : "rpc");
    return sessions
      .issueWebSocketToken(session.sessionId, {
        ...(use === undefined ? {} : { audience: use }),
        ...(use === "rpc" && session.proofKeyThumbprint
          ? { proofKeyThumbprint: session.proofKeyThumbprint }
          : {}),
        proxy: session.proxy !== undefined,
      })
      .pipe(
        Effect.mapError((cause) => new ServerAuthWebSocketTokenIssueError({ cause })),
        Effect.map(
          (issued) =>
            ({
              ticket: Redacted.make(issued.token),
              expiresAt: DateTime.toUtc(issued.expiresAt),
            }) satisfies AuthWebSocketTicketResult,
        ),
        Effect.withSpan("EnvironmentAuth.issueWebSocketTicket"),
      );
  };

  const authenticateHttpRequest: EnvironmentAuth["Service"]["authenticateHttpRequest"] = (
    request,
  ) =>
    authenticateRequest(request).pipe(Effect.withSpan("EnvironmentAuth.authenticateHttpRequest"));

  const authenticateWebSocketUpgrade: EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"] =
    Effect.fn("EnvironmentAuth.authenticateWebSocketUpgrade")(function* (request, use) {
      const url = requestUrl(request);
      if (Option.isSome(url)) {
        const query = yield* decodeWebSocketUpgradeQuery(
          Object.fromEntries(url.value.searchParams),
        ).pipe(Effect.orDie);
        const websocketTicket = query.wsTicket && Redacted.value(query.wsTicket);
        if (websocketTicket && websocketTicket.trim().length > 0) {
          const session = yield* sessions.verifyWebSocketToken(websocketTicket).pipe(
            mapSessionVerificationErrors,
            Effect.flatMap(rejectMcpClientAudience),
            // The upgrade crosses the gateway too, so it carries the same signed identity.
            Effect.flatMap((verified) => matchProxyIdentity(request, verified)),
          );
          if (session.audience !== undefined && session.audience !== use) {
            return yield* new ServerAuthInvalidCredentialError({
              diagnostic: `WebSocket ticket was issued for the ${session.audience} route.`,
            });
          }
          // A proxy session is its device's alone, so its RPC socket always proves the key.
          if (session.proxy !== undefined && use === "rpc" && !session.proofKeyThumbprint) {
            return yield* new ServerAuthInvalidCredentialError({
              diagnostic: "A proxy session's RPC ticket must be bound to its device key.",
              dpopFailureReason: "invalid_proof",
            });
          }
          if (session.proofKeyThumbprint) {
            // WebSocket clients cannot set headers, so the proof travels in the query.
            // The proof hashes the ticket; consuming its jti prevents replay after first use.
            // Only encrypted transport prevents an active interceptor from racing that use.
            const proof = request.headers.dpop ?? (query.dpop && Redacted.value(query.dpop));
            if (!proof) {
              return yield* new ServerAuthInvalidCredentialError({
                diagnostic: "DPoP-bound WebSocket ticket requires a DPoP proof.",
                dpopFailureReason: "invalid_proof",
              });
            }
            yield* verifyRequestDpopProof({
              request,
              proof,
              expectedThumbprint: session.proofKeyThumbprint,
              expectedAccessToken: websocketTicket,
            }).pipe(
              Effect.provideService(ServerSecretStore.ServerSecretStore, secretStore),
              Effect.provideService(Digest.Digest, digest),
            );
          }
          yield* confirmProxySessionLive(session);
          return {
            sessionId: session.sessionId,
            subject: session.subject,
            method: session.method,
            scopes: session.scopes,
            ...(session.proofKeyThumbprint
              ? { proofKeyThumbprint: session.proofKeyThumbprint }
              : {}),
            ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
            ...(session.proxy ? { proxy: session.proxy } : {}),
          };
        }
      }

      return yield* authenticateRequest(request);
    });

  /** The expiry of a verified peer link session, moved out when this use finds it a step short. */
  const renewPeerLinkSession = Effect.fnUntraced(function* (
    sessionId: AuthSessionId,
    expiresAt: DateTime.DateTime,
  ) {
    const now = yield* DateTime.now;
    const renewed = DateTime.add(now, {
      milliseconds: Duration.toMillis(MCP_CLIENT_SESSION_TTL),
    });
    if (DateTime.distance(expiresAt, renewed).pipe(Duration.isLessThan(PEER_LINK_RENEWAL_STEP))) {
      return DateTime.toUtc(expiresAt);
    }
    const current = yield* sessions
      .extend(sessionId, renewed, PEER_LINK_RENEWAL_STEP)
      .pipe(mapSessionVerificationErrors);
    // A revoke can land between the verification and the update.
    if (Option.isNone(current)) {
      return yield* new ServerAuthInvalidCredentialError({
        diagnostic: "The peer link session ended before it could be renewed.",
      });
    }
    return current.value;
  });

  const authenticateMcpClient: EnvironmentAuth["Service"]["authenticateMcpClient"] = (request) => {
    const token = parseBearerToken(request);
    if (token === null) return Effect.fail(new ServerAuthMissingCredentialError({}));
    return sessions.verify(token).pipe(
      mapSessionVerificationErrors,
      // Outside agents hold bearer sessions, which required proxy sign-in does not accept.
      Effect.flatMap((session) => admitSession(request, session)),
      Effect.flatMap(
        Effect.fnUntraced(function* (session) {
          if (session.subject !== MCP_CLIENT_SUBJECT || session.method !== "bearer-access-token") {
            return yield* new ServerAuthInvalidCredentialError({
              diagnostic: "Only MCP client sessions are accepted here.",
            });
          }
          const client = {
            sessionId: session.sessionId,
            label: session.client.label ?? "MCP client",
            access: session.scopes.includes(AuthOrchestrationOperateScope)
              ? (session.runtimeModeCeiling ?? "approval-required")
              : "read-only",
            peerLink: session.peerLink === true,
          } satisfies McpClientSession;
          if (session.peerLink !== true || session.expiresAt === undefined) return client;
          return {
            ...client,
            linkExpiresAt: yield* renewPeerLinkSession(session.sessionId, session.expiresAt),
          } satisfies McpClientSession;
        }),
      ),
      Effect.withSpan("EnvironmentAuth.authenticateMcpClient"),
    );
  };

  const revokeMcpClientToken: EnvironmentAuth["Service"]["revokeMcpClientToken"] = Effect.fn(
    "EnvironmentAuth.revokeMcpClientToken",
  )(function* (token) {
    const session = yield* sessions.verify(token).pipe(
      Effect.asSome,
      Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.succeedNone),
      Effect.mapError((cause) => new ServerAuthSessionCredentialValidationError({ cause })),
    );
    if (
      Option.isNone(session) ||
      session.value.subject !== MCP_CLIENT_SUBJECT ||
      session.value.method !== "bearer-access-token"
    ) {
      return false;
    }
    return yield* revokeSession(session.value.sessionId);
  });

  const issueMcpClientSession: EnvironmentAuth["Service"]["issueMcpClientSession"] = (input) => {
    if (proxyRequired) {
      return Effect.fail(
        new ServerAuthInvalidCredentialError({
          diagnostic: "Outside agents cannot sign in where proxy sign-in is required.",
        }),
      );
    }
    const issue = sessions
      .issue({
        subject: MCP_CLIENT_SUBJECT,
        method: "bearer-access-token",
        scopes: mcpClientScopes(input.access),
        ttl: MCP_CLIENT_SESSION_TTL,
        ...(input.access === "read-only" ? {} : { runtimeModeCeiling: input.access }),
        peerLink: input.peerLink,
        client: { ...input.client, label: input.label, deviceType: "bot" },
      })
      .pipe(
        Effect.map((issued) => ({
          sessionId: issued.sessionId,
          token: issued.token,
          expiresAt: issued.expiresAt,
        })),
        Effect.mapError((cause) => new ServerAuthSessionTokenIssueError({ cause })),
      );
    return (
      input.approvedAtRevocationCount === undefined
        ? issue
        : issueUnlessOthersRevokedSince(input.approvedAtRevocationCount, issue)
    ).pipe(Effect.withSpan("EnvironmentAuth.issueMcpClientSession"));
  };

  const consumeMcpApprovalCode: EnvironmentAuth["Service"]["consumeMcpApprovalCode"] = (
    code,
    access,
    peerLink = false,
  ) =>
    resolveBootstrapGrant(code.trim(), {
      requiredScopes: mcpClientScopes(access),
      allowedSubject: `${peerLink ? PEER_LINK_PAIRING_SUBJECT_PREFIX : MCP_APPROVAL_SUBJECT_PREFIX}${access}`,
    }).pipe(
      Effect.catchTags({
        ServerAuthInvalidCredentialError: () =>
          Effect.fail(new ServerAuthMcpApprovalCodeError({ reason: "unknown_or_used" })),
        ServerAuthProxyError: () =>
          Effect.fail(new ServerAuthMcpApprovalCodeError({ reason: "unknown_or_used" })),
        ServerAuthConnectApprovalPendingError: () =>
          Effect.fail(new ServerAuthMcpApprovalCodeError({ reason: "unknown_or_used" })),
        ServerAuthScopeNotGrantedError: () =>
          Effect.fail(new ServerAuthMcpApprovalCodeError({ reason: "insufficient_scope" })),
      }),
      Effect.flatMap((grant) =>
        grant.method !== "one-time-token" && grant.method !== "reusable-dev-token"
          ? Effect.fail(new ServerAuthMcpApprovalCodeError({ reason: "not_a_pairing_code" }))
          : Effect.succeed(mcpApprovalLevel(grant.subject) ?? access),
      ),
      Effect.withSpan("EnvironmentAuth.consumeMcpApprovalCode"),
    );

  yield* revokePairedClientsThePolicyDisallows(managedPolicy, {
    sessions,
    pairingLinks: bootstrapCredentials,
  });
  return EnvironmentAuth.of({
    getDescriptor: Effect.fn("EnvironmentAuth.getDescriptor")(function () {
      return Effect.succeed(descriptor);
    }),
    getSessionState,
    createBrowserSession,
    exchangeBootstrapCredentialForAccessToken,
    renewAccessToken,
    createProxySession,
    revokeOwnProxySession,
    admitAssetRequest,
    awaitAssetSessionEnd,
    createPairingLink,
    issueConnectCredential,
    approveConnectDevice,
    connectRequestsShowingCode,
    listConnectDevices,
    revokeConnectDevice,
    connectDevicesShowingCode,
    issuePairingCredential,
    issueStartupPairingCredential,
    listPairingLinks,
    revokePairingLink,
    issueSession,
    listSessions,
    revokeSession,
    listClientSessions,
    revokeClient,
    revokeClientSession,
    revokeOtherClientSessions,
    authenticateHttpRequest,
    authenticateWebSocketUpgrade,
    issueWebSocketTicket,
    issueStartupPairingUrl,
    authenticateMcpClient,
    revokeMcpClientToken,
    otherSessionRevocationCount: Ref.get(otherSessionRevocations),
    issueMcpClientSession,
    consumeMcpApprovalCode,
  });
});

const isMcpClientAccess = Schema.is(AuthMcpClientAccess);

const normalizeVerificationCode = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** The level an approval code's subject names, or undefined for any other code. */
const mcpApprovalLevel = (subject: string): AuthMcpClientAccess | undefined => {
  const level = subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX)
    ? subject.slice(MCP_APPROVAL_SUBJECT_PREFIX.length)
    : undefined;
  return isMcpClientAccess(level) ? level : undefined;
};

/** Subjects of sessions and links a pairing link created, keyed by how the client paired. */
const LINK_PAIRED_SUBJECTS = { link: "one-time-token", connect: CLOUD_CONNECT_SUBJECT } as const;

/**
 * Revokes sessions and unused links from pairing the policy no longer allows, so a policy rolled
 * out to a machine that already had phones paired takes effect on the next start.
 */
const revokePairedClientsThePolicyDisallows = Effect.fn(
  "EnvironmentAuth.revokePairedClientsThePolicyDisallows",
)(function* (
  policy: ManagedPolicy.ManagedPolicy["Service"],
  stores: {
    readonly sessions: SessionStore.SessionStore["Service"];
    readonly pairingLinks: PairingGrantStore.PairingGrantStore["Service"];
  },
) {
  const remoteAllowed = ManagedLimits.allowsRemoteClients(policy);
  const disallowed = new Set<string>();
  if (!remoteAllowed) disallowed.add(LINK_PAIRED_SUBJECTS.link);
  // The limits alone, which a `t3` command reads the same as the server. What required proxy
  // sign-in ends is the server's to end, in `makeServing`.
  if (!ManagedLimits.limitsAllowConnect(policy)) disallowed.add(LINK_PAIRED_SUBJECTS.connect);
  if (disallowed.size === 0) return;
  const sessions = (yield* stores.sessions.listActive()).filter(
    (session) =>
      disallowed.has(session.subject) ||
      // The startup link also pairs browsers on this machine; only a device elsewhere goes.
      (!remoteAllowed &&
        session.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT &&
        session.client.ipAddress !== undefined &&
        !isLocalLoopbackHost(session.client.ipAddress)),
  );
  const links = (yield* stores.pairingLinks.listActive()).filter(
    (link) =>
      disallowed.has(link.subject) ||
      // Approval codes let an agent elsewhere sign in, as plain codes do.
      (!remoteAllowed && link.subject.startsWith(MCP_APPROVAL_SUBJECT_PREFIX)),
  );
  yield* Effect.forEach(sessions, (session) => stores.sessions.revoke(session.sessionId), {
    discard: true,
  });
  yield* Effect.forEach(links, (link) => stores.pairingLinks.revoke(link.id), { discard: true });
  if (sessions.length > 0 || links.length > 0) {
    yield* Effect.logInfo("Revoked clients the managed policy does not allow.", {
      sessions: sessions.length,
      pairingLinks: links.length,
    });
  }
});

/**
 * Auth as the running server builds it: first it ends what its proxy sign-in settings no longer
 * allow, which a restart never brings back. Only the server does this. A `t3` command builds
 * auth too, from a shell that may carry other proxy settings than the server's, or none.
 */
export const makeServing = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const proxyIdentity = yield* ProxyIdentity.ProxyIdentity;
  // Where sign-in is required, every session that did not come through it and every unused
  // link goes.
  if (ManagedLimits.requiresProxySignIn(yield* ManagedPolicy.ManagedPolicy)) {
    const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
    const others = (yield* sessions.listActive()).filter(
      (session) => session.proxySignIn === undefined,
    );
    yield* Effect.forEach(others, (session) => sessions.revoke(session.sessionId), {
      discard: true,
    });
    // Every unspent link and every trusted T3 Connect device. A link whose device was already
    // approved is not listed and cannot be revoked while the device is trusted, and a later
    // return to optional sign-in must not find one waiting.
    const devices = yield* pairingLinks.revokeConnectDevicesExcept(null);
    if (others.length > 0 || devices > 0) {
      yield* Effect.logInfo("Revoked what did not come through the required sign-in.", {
        sessions: others.length,
        connectDevices: devices,
      });
    }
  }
  // So does every proxy session issued under other settings: another provider or origin, a
  // changed or removed assignment, or no trust at all.
  const revokedSessions = yield* sessions
    .revokeProxySessionsUnless((binding) =>
      proxyIdentity.stillAssigned(binding.principalId, binding.policyFingerprint),
    )
    .pipe(Effect.mapError((cause) => new ServerAuthSessionRevocationError({ cause })));
  if (revokedSessions > 0) {
    yield* Effect.logInfo("Proxy sign-in event.", {
      event: "policy_reconciled",
      environmentId: yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId,
      provider: proxyIdentity.trust?.provider.kind,
      revokedSessions,
    });
  }
  return yield* make;
});

const layerOf = <E, R>(build: Effect.Effect<EnvironmentAuth["Service"], E, R>) =>
  Layer.effect(EnvironmentAuth, build).pipe(
    Layer.provide(ProxyIdentity.layer),
    Layer.provideMerge(PairingGrantStore.layer),
    Layer.provideMerge(SessionStore.layer),
    Layer.provideMerge(EnvironmentAuthPolicy.layer),
  );

export const layer = layerOf(makeServing);

const layerStorage = Layer.mergeAll(ServerSecretStore.layer, SqlitePersistence.layerCliConfig);

/** Auth for `t3` commands, which edit the database beside a server that may be running. */
export const layerRuntime = layerOf(make).pipe(
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(layerStorage),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
);
