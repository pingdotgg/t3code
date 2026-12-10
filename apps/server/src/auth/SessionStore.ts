import {
  AuthSessionId,
  AuthAdministrativeClientScopes,
  AuthStandardClientScopes,
  AuthEnvironmentScopes,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthEnvironmentScope,
  AuthWebSocketTicketUse,
  RuntimeMode,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import type {
  ServerAuthInternalError,
  ServerAuthInvalidCredentialError,
} from "./EnvironmentAuth.ts";
import {
  ProxyAssertionRequiredError,
  type ProxyIdentityError,
  type ProxyPrincipal,
} from "./ProxyIdentity.ts";
import * as PayloadSigner from "./PayloadSigner.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  REUSABLE_DEV_SESSION_EXPIRES_AT,
  REUSABLE_DEV_SESSION_PREFIX,
  resolveReusableDevAuth,
} from "./ReusableDevAuth.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  resolveLegacySessionCookieName,
  resolveSessionCookieName,
} from "./utils.ts";

export interface IssuedSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly expiresAt: DateTime.DateTime;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
  /** Set on a proxy session: renewal works until then, and no renewal moves it. */
  readonly resumeUntil?: DateTime.Utc;
}

/** Who a proxy session belongs to and what it was issued under. */
export interface ProxySessionBinding {
  readonly principalId: string;
  readonly policyFingerprint: string;
}

export interface VerifiedSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly expiresAt?: DateTime.DateTime;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
  readonly runtimeModeCeiling?: RuntimeMode;
  /** An MCP client that is another T3 Code environment's peer link. */
  readonly peerLink?: true;
  /** Set when a person got this session by signing in through the identity gateway. */
  readonly proxy?: ProxySessionBinding;
}

export interface VerifiedWebSocketTicket extends VerifiedSession {
  readonly audience?: AuthWebSocketTicketUse;
}

export type SessionCredentialChange =
  | {
      readonly type: "clientUpserted";
      readonly clientSession: AuthClientSession;
    }
  | {
      readonly type: "clientRemoved";
      readonly sessionId: AuthSessionId;
    };

export class MalformedSessionTokenError extends Schema.TaggedError<MalformedSessionTokenError>()(
  "MalformedSessionTokenError",
  {},
) {
  override get message(): string {
    return "Malformed session token.";
  }
}

export class InvalidSessionTokenSignatureError extends Schema.TaggedError<InvalidSessionTokenSignatureError>()(
  "InvalidSessionTokenSignatureError",
  {},
) {
  override get message(): string {
    return "Invalid session token signature.";
  }
}

export class InvalidSessionTokenPayloadError extends Schema.TaggedError<InvalidSessionTokenPayloadError>()(
  "InvalidSessionTokenPayloadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Invalid session token payload.";
  }
}

export class SessionTokenExpiredError extends Schema.TaggedError<SessionTokenExpiredError>()(
  "SessionTokenExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Session token expired.";
  }
}

export class UnknownSessionTokenError extends Schema.TaggedError<UnknownSessionTokenError>()(
  "UnknownSessionTokenError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "Unknown session token.";
  }
}

export class SessionTokenNotRenewableError extends Schema.TaggedError<SessionTokenNotRenewableError>()(
  "SessionTokenNotRenewableError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "Session token cannot be renewed with this key.";
  }
}

export class SessionTokenRevokedError extends Schema.TaggedError<SessionTokenRevokedError>()(
  "SessionTokenRevokedError",
  {
    sessionId: AuthSessionId,
    revokedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Session token revoked.";
  }
}

export class InvalidSessionExpirationClaimError extends Schema.TaggedError<InvalidSessionExpirationClaimError>()(
  "InvalidSessionExpirationClaimError",
  {
    sessionId: AuthSessionId,
    expirationClaim: Schema.Number,
  },
) {
  override get message(): string {
    return "Invalid `exp` claim";
  }
}

export class MalformedWebSocketTokenError extends Schema.TaggedError<MalformedWebSocketTokenError>()(
  "MalformedWebSocketTokenError",
  {},
) {
  override get message(): string {
    return "Malformed websocket token.";
  }
}

export class InvalidWebSocketTokenSignatureError extends Schema.TaggedError<InvalidWebSocketTokenSignatureError>()(
  "InvalidWebSocketTokenSignatureError",
  {},
) {
  override get message(): string {
    return "Invalid websocket token signature.";
  }
}

export class InvalidWebSocketTokenPayloadError extends Schema.TaggedError<InvalidWebSocketTokenPayloadError>()(
  "InvalidWebSocketTokenPayloadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Invalid websocket token payload.";
  }
}

export class WebSocketTokenExpiredError extends Schema.TaggedError<WebSocketTokenExpiredError>()(
  "WebSocketTokenExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket token expired.";
  }
}

export class UnknownWebSocketSessionError extends Schema.TaggedError<UnknownWebSocketSessionError>()(
  "UnknownWebSocketSessionError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "Unknown websocket session.";
  }
}

export class WebSocketSessionExpiredError extends Schema.TaggedError<WebSocketSessionExpiredError>()(
  "WebSocketSessionExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket session expired.";
  }
}

export class WebSocketSessionRevokedError extends Schema.TaggedError<WebSocketSessionRevokedError>()(
  "WebSocketSessionRevokedError",
  {
    sessionId: AuthSessionId,
    revokedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket session revoked.";
  }
}

/** A proxy session that was revoked or ran past its resume deadline: only a new sign-in helps. */
export class ProxySessionEndedError extends Schema.TaggedError<ProxySessionEndedError>()(
  "ProxySessionEndedError",
  {
    sessionId: AuthSessionId,
    reason: Schema.Literals(["revoked", "resume_deadline"]),
  },
) {
  override get message(): string {
    return "This sign-in has ended.";
  }
}

/** The gateway signed in someone other than the person this proxy session belongs to. */
export class SessionProxyBindingMismatchError extends Schema.TaggedError<SessionProxyBindingMismatchError>()(
  "SessionProxyBindingMismatchError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "The signed-in person does not match this session.";
  }
}

export const SessionCredentialInvalidError = Schema.Union([
  MalformedSessionTokenError,
  InvalidSessionTokenSignatureError,
  InvalidSessionTokenPayloadError,
  SessionTokenExpiredError,
  UnknownSessionTokenError,
  SessionTokenRevokedError,
  SessionTokenNotRenewableError,
  ProxySessionEndedError,
  SessionProxyBindingMismatchError,
  InvalidSessionExpirationClaimError,
  MalformedWebSocketTokenError,
  InvalidWebSocketTokenSignatureError,
  InvalidWebSocketTokenPayloadError,
  WebSocketTokenExpiredError,
  UnknownWebSocketSessionError,
  WebSocketSessionExpiredError,
  WebSocketSessionRevokedError,
]);
export type SessionCredentialInvalidError = typeof SessionCredentialInvalidError.Type;
export const isSessionCredentialInvalidError = Schema.is(SessionCredentialInvalidError);

const sessionCredentialInternalErrorContext = {
  cause: Schema.Defect(),
};

export class SessionClaimsEncodingError extends Schema.TaggedError<SessionClaimsEncodingError>()(
  "SessionClaimsEncodingError",
  {
    sessionId: AuthSessionId,
    operation: Schema.Literals(["encode_session_claims", "encode_websocket_claims"]),
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to encode claims";
  }
}

export class SessionCredentialIssueError extends Schema.TaggedError<SessionCredentialIssueError>()(
  "SessionCredentialIssueError",
  {
    sessionId: Schema.optional(AuthSessionId),
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue session credential.";
  }
}

export class SessionCredentialVerificationError extends Schema.TaggedError<SessionCredentialVerificationError>()(
  "SessionCredentialVerificationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to verify session credential.";
  }
}

export class WebSocketTokenIssueError extends Schema.TaggedError<WebSocketTokenIssueError>()(
  "WebSocketTokenIssueError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue websocket token.";
  }
}

export class WebSocketTokenVerificationError extends Schema.TaggedError<WebSocketTokenVerificationError>()(
  "WebSocketTokenVerificationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to verify websocket token.";
  }
}

export class ActiveSessionsListError extends Schema.TaggedError<ActiveSessionsListError>()(
  "ActiveSessionsListError",
  {
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to list active sessions.";
  }
}

export class SessionRevocationError extends Schema.TaggedError<SessionRevocationError>()(
  "SessionRevocationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke session.";
  }
}

export class OtherSessionsRevocationError extends Schema.TaggedError<OtherSessionsRevocationError>()(
  "OtherSessionsRevocationError",
  {
    currentSessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke other sessions.";
  }
}

export class ProofKeySessionsError extends Schema.TaggedError<ProofKeySessionsError>()(
  "ProofKeySessionsError",
  {
    operation: Schema.Literals(["lookup", "revoke"]),
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} sessions by proof key.`;
  }
}

export const SessionCredentialInternalError = Schema.Union([
  SessionClaimsEncodingError,
  SessionCredentialIssueError,
  SessionCredentialVerificationError,
  WebSocketTokenIssueError,
  WebSocketTokenVerificationError,
  ActiveSessionsListError,
  SessionRevocationError,
  OtherSessionsRevocationError,
  ProofKeySessionsError,
]);
export type SessionCredentialInternalError = typeof SessionCredentialInternalError.Type;

export const SessionCredentialError = Schema.Union([
  SessionCredentialInvalidError,
  SessionCredentialInternalError,
]);
export type SessionCredentialError = typeof SessionCredentialError.Type;

export class SessionStore extends Context.Service<
  SessionStore,
  {
    readonly cookieName: string;
    readonly legacyCookieName: string | undefined;
    readonly issue: (input?: {
      readonly ttl?: Duration.Duration;
      readonly subject?: string;
      readonly method?: ServerAuthSessionMethod;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly client?: AuthClientMetadata;
      readonly proofKeyThumbprint?: string;
      readonly runtimeModeCeiling?: RuntimeMode;
      readonly peerLink?: boolean;
      readonly replaceActiveForSubjectAndMethod?: boolean;
      readonly replaceSessionId?: AuthSessionId;
      /** Keeps the session alive this long past each renewal; `ttl` then bounds only the token. */
      readonly renewalWindow?: Duration.Duration;
      /**
       * Issues a proxy session for this person. Its token lasts one lease, never past the
       * gateway's assertion, and the session can be resumed for a fixed window from now.
       */
      readonly proxy?: ProxyPrincipal;
    }) => Effect.Effect<
      IssuedSession,
      SessionCredentialInternalError | ProxyAssertionRequiredError
    >;
    /**
     * Trades a renewable token, even an expired one, for a fresh token on the same session.
     * A proxy session renews only for the person `identifyProxy` finds on the request, and only
     * inside its fixed resume window; a paired session never reads `identifyProxy`.
     */
    readonly renew: (
      token: string,
      input: {
        readonly proofKeyThumbprint: string;
        readonly ttl: Duration.Duration;
        readonly renewalWindow: Duration.Duration;
        readonly consumeProof: Effect.Effect<
          void,
          ServerAuthInvalidCredentialError | ServerAuthInternalError
        >;
        readonly identifyProxy: Effect.Effect<ProxyPrincipal, ProxyIdentityError>;
      },
    ) => Effect.Effect<
      IssuedSession,
      | SessionCredentialError
      | ServerAuthInvalidCredentialError
      | ServerAuthInternalError
      | ProxyIdentityError
    >;
    readonly verify: (token: string) => Effect.Effect<VerifiedSession, SessionCredentialError>;
    /**
     * Moves a live session's expiry to `expiresAt` unless it is already within `step` of it, and
     * returns the expiry it now has. None when it is revoked, expired or missing.
     */
    readonly extend: (
      sessionId: AuthSessionId,
      expiresAt: DateTime.Utc,
      step: Duration.Duration,
    ) => Effect.Effect<Option.Option<DateTime.Utc>, SessionCredentialInternalError>;
    readonly issueWebSocketToken: (
      sessionId: AuthSessionId,
      input?: {
        readonly ttl?: Duration.Duration;
        readonly audience?: AuthWebSocketTicketUse;
        readonly proofKeyThumbprint?: string;
        /** Whether the session is a proxy session. */
        readonly proxy?: boolean;
      },
    ) => Effect.Effect<
      {
        readonly token: string;
        readonly expiresAt: DateTime.DateTime;
      },
      SessionCredentialInternalError
    >;
    readonly verifyWebSocketToken: (
      token: string,
    ) => Effect.Effect<VerifiedWebSocketTicket, SessionCredentialError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<AuthClientSession>,
      SessionCredentialInternalError
    >;
    readonly streamChanges: Stream.Stream<SessionCredentialChange>;
    /**
     * Completes when a live socket's session is revoked or expires without a renewal for its
     * DPoP key. A proxy session expires with its lease, which only its own renewal moves.
     */
    readonly awaitInvalidation: (
      sessionId: AuthSessionId,
      proofKeyThumbprint?: string,
    ) => Effect.Effect<void, SessionCredentialVerificationError>;
    readonly revoke: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<boolean, SessionCredentialInternalError>;
    readonly revokeAllExcept: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<number, SessionCredentialInternalError>;
    /** Revokes every live proxy session `keep` turns down, and returns how many. */
    readonly revokeProxySessionsUnless: (
      keep: (binding: ProxySessionBinding) => boolean,
    ) => Effect.Effect<number, SessionCredentialInternalError>;
    /** The binding of a proxy session that is unrevoked and inside its lease, else none. */
    readonly liveProxyBinding: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<Option.Option<ProxySessionBinding>>;
    /** A session's proxy binding whatever state it is in, or none when it is not a proxy session. */
    readonly proxyBindingOf: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<Option.Option<ProxySessionBinding>, SessionCredentialInternalError>;
    readonly proofKeyThumbprintOf: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<Option.Option<string>, SessionCredentialInternalError>;
    /** Revokes every session bound to this DPoP key, so a device it belongs to is cut off now. */
    readonly revokeByProofKey: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<number, SessionCredentialInternalError>;
    readonly markConnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
    readonly markDisconnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
  }
>()("t3/auth/SessionStore") {}

const SIGNING_SECRET_NAME = "server-signing-key";
const DEFAULT_SESSION_TTL = Duration.days(30);
const DEFAULT_WEBSOCKET_TOKEN_TTL = Duration.minutes(5);
// How long a proxy session is usable after the gateway's sign-in was last verified. An open
// socket sees no further requests, so this is also how long it outlives a company sign-out.
const PROXY_LEASE = Duration.minutes(5);
// How long the same device session can be resumed before the person signs in again. Fixed at
// issuance; renewal never moves it.
const PROXY_RESUME_WINDOW = Duration.hours(12);

/** The earliest of a fresh lease, the gateway assertion's expiry, and the resume deadline. */
const proxyLeaseUntil = (
  now: DateTime.Utc,
  assertionExpiresAt: DateTime.Utc,
  resumeUntil: DateTime.Utc,
) =>
  DateTime.min(
    DateTime.min(
      DateTime.add(now, { milliseconds: Duration.toMillis(PROXY_LEASE) }),
      assertionExpiresAt,
    ),
    resumeUntil,
  );

/** When access through a session ends unless it is renewed: its lease, or its own expiry. */
const accessDeadline = (row: AuthSessions.AuthSessionRecord) =>
  row.proxy === null ? row.expiresAt : DateTime.min(row.proxy.leaseUntil, row.expiresAt);

const proxySessionEnded = (row: AuthSessions.AuthSessionRecord, now: DateTime.Utc) =>
  row.revokedAt !== null
    ? new ProxySessionEndedError({ sessionId: row.sessionId, reason: "revoked" })
    : DateTime.isLessThanOrEqualTo(row.expiresAt, now)
      ? new ProxySessionEndedError({ sessionId: row.sessionId, reason: "resume_deadline" })
      : undefined;

const toProxySignIn = (proxy: AuthSessions.AuthSessionProxyBinding | null) =>
  proxy === null
    ? {}
    : {
        proxySignIn: {
          principalId: proxy.principalId,
          ...(proxy.label === null ? {} : { label: proxy.label }),
          accessUntil: proxy.leaseUntil,
        },
      };

// A proxy session's token and tickets carry a version of their own. A build from before proxy
// sign-in knows no such version and refuses them, where the versions it does know would let it
// accept them without the gateway's check after a downgrade.
const PROXY_SESSION_CLAIMS_VERSION = 3;
const PROXY_TICKET_CLAIMS_VERSION = 2;

const SessionClaims = Schema.Struct({
  v: Schema.Literals([1, 2, PROXY_SESSION_CLAIMS_VERSION]),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  scopes: AuthEnvironmentScopes,
  method: Schema.Literals(["browser-session-cookie", "bearer-access-token", "dpop-access-token"]),
  jkt: Schema.optionalKey(Schema.String),
  rtc: Schema.optionalKey(RuntimeMode),
  /** Signed, so a client cannot shed its peer link's limits. */
  plk: Schema.optionalKey(Schema.Literal(1)),
  /** Signed, so only sessions issued as renewable can renew. */
  rnw: Schema.optionalKey(Schema.Literal(1)),
  /** Signed, so a proxy session renews only through the gateway, never as a paired one. */
  prx: Schema.optionalKey(Schema.Literal(1)),
  iat: Schema.Number,
  exp: Schema.Number,
});
type SessionClaims = typeof SessionClaims.Type;

const WebSocketClaims = Schema.Struct({
  v: Schema.Literals([1, PROXY_TICKET_CLAIMS_VERSION]),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  aud: Schema.optionalKey(AuthWebSocketTicketUse),
  jkt: Schema.optionalKey(Schema.String),
  iat: Schema.Number,
  exp: Schema.Number,
});
type WebSocketClaims = typeof WebSocketClaims.Type;

const decodeSessionClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionClaims));
const decodeWebSocketClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSocketClaims));

function createDefaultClientMetadata(): AuthClientMetadata {
  return {
    deviceType: "unknown",
  };
}

function toClientMetadata(record: {
  readonly label: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly deviceType: AuthClientMetadata["deviceType"];
  readonly os: string | null;
  readonly browser: string | null;
}): AuthClientMetadata {
  return {
    ...(record.label ? { label: record.label } : {}),
    ...(record.ipAddress ? { ipAddress: record.ipAddress } : {}),
    ...(record.userAgent ? { userAgent: record.userAgent } : {}),
    deviceType: record.deviceType,
    ...(record.os ? { os: record.os } : {}),
    ...(record.browser ? { browser: record.browser } : {}),
  };
}

function toAuthClientSession(input: Omit<AuthClientSession, "current">): AuthClientSession {
  return {
    ...input,
    current: false,
  };
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const signer = yield* PayloadSigner.fromSecret(
    yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32),
  );
  const connectedSessionsRef = yield* Ref.make(new Map<AuthSessionId, number>());
  const changesPubSub = yield* PubSub.unbounded<SessionCredentialChange>();
  // A proxy lease that moved. Published with the write itself, so a stream waiting on the old
  // deadline hears of it even when the rest of the renewal fails.
  const leaseChangesPubSub = yield* PubSub.unbounded<AuthSessionId>();
  // Newest session per DPoP key. A live socket moves to it at expiry, so a
  // client that renews its short-lived token keeps its socket.
  const latestSessionByProofKey = new Map<string, AuthSessionId>();
  const cookieInput = {
    mode: serverConfig.mode,
    port: serverConfig.port,
    host: serverConfig.host,
    instanceKey: serverConfig.stateDir,
    environmentId: yield* serverEnvironment.getEnvironmentId,
    development: serverConfig.devUrl !== undefined,
  } as const;
  const cookieName = resolveSessionCookieName(cookieInput);
  const legacyCookieName = resolveLegacySessionCookieName(cookieInput);
  const devAuth = resolveReusableDevAuth(serverConfig);
  if (devAuth) {
    yield* authSessions
      .createIfAbsent({
        sessionId: devAuth.sessionId,
        subject: "reusable-dev-token",
        scopes: AuthAdministrativeClientScopes,
        method: "browser-session-cookie",
        client: {
          label: "Reusable dev token",
          ipAddress: null,
          userAgent: null,
          deviceType: "unknown",
          os: null,
          browser: null,
        },
        issuedAt: yield* DateTime.now,
        expiresAt: REUSABLE_DEV_SESSION_EXPIRES_AT,
      })
      .pipe(
        Effect.mapError(
          (cause) => new SessionCredentialIssueError({ sessionId: devAuth.sessionId, cause }),
        ),
      );
  }

  const emitUpsert = (clientSession: AuthClientSession) =>
    PubSub.publish(changesPubSub, {
      type: "clientUpserted",
      clientSession,
    }).pipe(Effect.asVoid);

  const emitRemoved = (sessionId: AuthSessionId) =>
    PubSub.publish(changesPubSub, {
      type: "clientRemoved",
      sessionId,
    }).pipe(Effect.asVoid);

  const loadActiveSession = Effect.fn("SessionStore.loadActiveSession")(function* (
    sessionId: AuthSessionId,
  ) {
    const row = yield* authSessions.getById({ sessionId });
    if (Option.isNone(row) || row.value.revokedAt !== null) {
      return Option.none<AuthClientSession>();
    }

    const connectedSessions = yield* Ref.get(connectedSessionsRef);
    const connected = connectedSessions.has(row.value.sessionId);
    const now = yield* DateTime.now;
    if (!connected && row.value.expiresAt.epochMilliseconds <= now.epochMilliseconds) {
      return Option.none<AuthClientSession>();
    }
    return Option.some(
      toAuthClientSession({
        sessionId: row.value.sessionId,
        subject: row.value.subject,
        scopes: row.value.scopes,
        method: row.value.method,
        client: toClientMetadata(row.value.client),
        issuedAt: row.value.issuedAt,
        expiresAt: row.value.expiresAt,
        lastConnectedAt: row.value.lastConnectedAt,
        connected,
        ...toProxySignIn(row.value.proxy),
      }),
    );
  });

  const markConnected: SessionStore["Service"]["markConnected"] = (sessionId) =>
    Ref.modify(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const wasDisconnected = !next.has(sessionId);
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
      return [wasDisconnected, next] as const;
    }).pipe(
      Effect.flatMap((wasDisconnected) =>
        wasDisconnected
          ? DateTime.now.pipe(
              Effect.flatMap((lastConnectedAt) =>
                authSessions.setLastConnectedAt({
                  sessionId,
                  lastConnectedAt,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish connected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markConnected"),
    );

  const markDisconnected: SessionStore["Service"]["markDisconnected"] = (sessionId) =>
    Ref.update(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        next.set(sessionId, remaining);
      } else {
        next.delete(sessionId);
      }
      return next;
    }).pipe(
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : emitRemoved(sessionId),
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish disconnected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markDisconnected"),
    );

  const encodeClaims = Schema.encodeEffect(Schema.fromJsonString(SessionClaims));
  const signClaims = Effect.fnUntraced(function* (claims: SessionClaims) {
    const encodedPayload = yield* encodeClaims(claims).pipe(
      Effect.map(base64UrlEncode),
      Effect.mapError(
        (cause) =>
          new SessionCredentialIssueError({
            sessionId: claims.sid,
            cause: new SessionClaimsEncodingError({
              sessionId: claims.sid,
              operation: "encode_session_claims",
              cause,
            }),
          }),
      ),
    );
    return `${encodedPayload}.${yield* signer.sign(encodedPayload)}`;
  });
  const issue: SessionStore["Service"]["issue"] = Effect.fn("SessionStore.issue")(
    function* (input) {
      const sessionId = AuthSessionId.make(
        yield* random
          .uuidV4()
          .pipe(Effect.mapError((cause) => new SessionCredentialIssueError({ cause }))),
      );
      const issuedAt = yield* DateTime.now;
      // Checked at the instant the lease is measured from, so none is ever stored already over.
      if (input?.proxy && DateTime.isLessThanOrEqualTo(input.proxy.expiresAt, issuedAt)) {
        return yield* new ProxyAssertionRequiredError({ reason: "expired" });
      }
      const resumeUntil = DateTime.add(issuedAt, {
        milliseconds: Duration.toMillis(PROXY_RESUME_WINDOW),
      });
      const expiresAt = input?.proxy
        ? proxyLeaseUntil(issuedAt, input.proxy.expiresAt, resumeUntil)
        : DateTime.add(issuedAt, {
            milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_SESSION_TTL),
          });
      const sessionExpiresAt = input?.proxy
        ? resumeUntil
        : input?.renewalWindow
          ? DateTime.add(issuedAt, { milliseconds: Duration.toMillis(input.renewalWindow) })
          : expiresAt;
      const proxy = input?.proxy
        ? {
            principalId: input.proxy.principalId,
            label: input.proxy.label ?? null,
            policyFingerprint: input.proxy.policyFingerprint,
            leaseUntil: expiresAt,
          }
        : null;
      const claims: SessionClaims = {
        v: input?.proxy ? PROXY_SESSION_CLAIMS_VERSION : 1,
        kind: "session",
        sid: sessionId,
        sub: input?.subject ?? "browser",
        scopes: input?.scopes ?? AuthStandardClientScopes,
        method: input?.method ?? "browser-session-cookie",
        ...(input?.proofKeyThumbprint ? { jkt: input.proofKeyThumbprint } : {}),
        ...(input?.runtimeModeCeiling ? { rtc: input.runtimeModeCeiling } : {}),
        ...(input?.peerLink === true ? { plk: 1 as const } : {}),
        ...(input?.renewalWindow && !input.proxy ? { rnw: 1 as const } : {}),
        ...(input?.proxy ? { prx: 1 as const } : {}),
        iat: issuedAt.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
      };

      const token = yield* signClaims(claims);
      const client = input?.client ?? createDefaultClientMetadata();
      const sessionRecord = {
        sessionId,
        subject: claims.sub,
        scopes: claims.scopes,
        method: claims.method,
        client: {
          label: client.label ?? null,
          ipAddress: client.ipAddress ?? null,
          userAgent: client.userAgent ?? null,
          deviceType: client.deviceType,
          os: client.os ?? null,
          browser: client.browser ?? null,
        },
        issuedAt,
        expiresAt: sessionExpiresAt,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
        ...(proxy === null ? {} : { proxy }),
      } satisfies AuthSessions.CreateAuthSessionInput;
      const replacedSessionIds = yield* (
        input?.replaceSessionId !== undefined || input?.replaceActiveForSubjectAndMethod
          ? authSessions.createReplacingActive({
              session: sessionRecord,
              revokedAt: issuedAt,
              ...(input.replaceSessionId !== undefined
                ? { replaceSessionId: input.replaceSessionId }
                : {}),
            })
          : authSessions.create(sessionRecord).pipe(Effect.as([] as ReadonlyArray<AuthSessionId>))
      ).pipe(Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })));
      if (claims.jkt) latestSessionByProofKey.set(claims.jkt, sessionId);
      if (replacedSessionIds.length > 0) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          for (const replacedSessionId of replacedSessionIds) {
            next.delete(replacedSessionId);
          }
          return next;
        });
        yield* Effect.forEach(replacedSessionIds, emitRemoved, {
          concurrency: "unbounded",
          discard: true,
        });
      }
      yield* emitUpsert(
        toAuthClientSession({
          sessionId,
          subject: claims.sub,
          scopes: claims.scopes,
          method: claims.method,
          client,
          issuedAt,
          expiresAt: sessionExpiresAt,
          lastConnectedAt: null,
          connected: false,
          ...toProxySignIn(proxy),
        }),
      );

      return {
        sessionId,
        token,
        method: claims.method,
        client,
        expiresAt: expiresAt,
        scopes: claims.scopes,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
        ...(proxy === null ? {} : { resumeUntil }),
      } satisfies IssuedSession;
    },
  );

  const verify: SessionStore["Service"]["verify"] = Effect.fn("SessionStore.verify")(
    function* (token) {
      if (devAuth?.matches(token)) {
        const row = yield* authSessions
          .getById({ sessionId: devAuth.sessionId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SessionCredentialVerificationError({ sessionId: devAuth.sessionId, cause }),
            ),
          );
        if (Option.isNone(row)) {
          return yield* new UnknownSessionTokenError({ sessionId: devAuth.sessionId });
        }
        if (row.value.revokedAt !== null) {
          return yield* new SessionTokenRevokedError({
            sessionId: devAuth.sessionId,
            revokedAt: row.value.revokedAt,
          });
        }
        const observedAt = yield* DateTime.now;
        if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
          return yield* new SessionTokenExpiredError({
            sessionId: devAuth.sessionId,
            expiresAt: row.value.expiresAt,
            observedAt,
          });
        }
        return {
          sessionId: row.value.sessionId,
          token,
          method: row.value.method,
          client: toClientMetadata(row.value.client),
          expiresAt: row.value.expiresAt,
          subject: row.value.subject,
          scopes: row.value.scopes,
        } satisfies VerifiedSession;
      }
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) {
        return yield* new MalformedSessionTokenError({});
      }

      if (!(yield* signer.verify(encodedPayload, signature))) {
        return yield* new InvalidSessionTokenSignatureError({});
      }

      const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.mapError((cause) => new InvalidSessionTokenPayloadError({ cause })),
      );

      const observedAt = yield* DateTime.now;
      const expiresAt = DateTime.make(claims.exp);
      if (Option.isNone(expiresAt)) {
        return yield* new InvalidSessionExpirationClaimError({
          sessionId: claims.sid,
          expirationClaim: claims.exp,
        });
      }
      // A peer link's session renews while it is used and its token is never
      // reissued, so the session row holds its deadline, not the token.
      const rowHoldsDeadline = claims.plk === 1;

      const row = yield* authSessions
        .getById({ sessionId: claims.sid })
        .pipe(
          Effect.mapError(
            (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
          ),
        );
      if (Option.isNone(row)) {
        return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
      }
      // A proxy token without its binding row would pass as an ordinary session.
      if ((claims.prx === 1) !== (row.value.proxy !== null)) {
        return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
      }
      if (row.value.proxy !== null) {
        const ended = proxySessionEnded(row.value, observedAt);
        if (ended !== undefined) return yield* ended;
        if (
          claims.exp <= observedAt.epochMilliseconds ||
          DateTime.isLessThanOrEqualTo(row.value.proxy.leaseUntil, observedAt)
        ) {
          return yield* new SessionTokenExpiredError({
            sessionId: claims.sid,
            expiresAt: expiresAt.value,
            observedAt,
          });
        }
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionTokenRevokedError({
          sessionId: claims.sid,
          revokedAt: row.value.revokedAt,
        });
      }
      if (!rowHoldsDeadline && claims.exp <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt: expiresAt.value,
          observedAt,
        });
      }
      if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt: row.value.expiresAt,
          observedAt,
        });
      }

      return {
        sessionId: claims.sid,
        token,
        method: claims.method,
        client: toClientMetadata(row.value.client),
        expiresAt: rowHoldsDeadline ? row.value.expiresAt : expiresAt.value,
        subject: claims.sub,
        scopes: row.value.scopes,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
        ...(claims.rtc ? { runtimeModeCeiling: claims.rtc } : {}),
        ...(claims.plk === 1 ? { peerLink: true as const } : {}),
        ...(row.value.proxy === null
          ? {}
          : {
              proxy: {
                principalId: row.value.proxy.principalId,
                policyFingerprint: row.value.proxy.policyFingerprint,
              },
            }),
      } satisfies VerifiedSession;
    },
  );

  const extend: SessionStore["Service"]["extend"] = Effect.fn("SessionStore.extend")(
    function* (sessionId, expiresAt, step) {
      const now = yield* DateTime.now;
      // The step is checked in the update, so of two uses that read the same expiry one writes.
      const extended = yield* authSessions.extend({
        sessionId,
        expiresAt,
        now,
        onlyIfExpiresBy: DateTime.subtract(expiresAt, { milliseconds: Duration.toMillis(step) }),
      });
      if (!extended) {
        const row = yield* authSessions.getById({ sessionId });
        return Option.filter(
          Option.map(row, (current) => current.expiresAt),
          (current) =>
            Option.exists(row, (session) => session.revokedAt === null) &&
            DateTime.isGreaterThan(current, now),
        );
      }
      const session = yield* loadActiveSession(sessionId);
      if (Option.isSome(session)) yield* emitUpsert(session.value);
      return Option.some(expiresAt);
    },
    (effect, sessionId) =>
      Effect.mapError(
        effect,
        (cause) => new SessionCredentialVerificationError({ sessionId, cause }),
      ),
  );

  const renew: SessionStore["Service"]["renew"] = Effect.fn("SessionStore.renew")(
    function* (token, input) {
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) {
        return yield* new MalformedSessionTokenError({});
      }
      if (!(yield* signer.verify(encodedPayload, signature))) {
        return yield* new InvalidSessionTokenSignatureError({});
      }
      const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.mapError((cause) => new InvalidSessionTokenPayloadError({ cause })),
      );
      // The token's own expiry is ignored here: the session row's expiry is the renewal window.
      if ((claims.rnw !== 1 && claims.prx !== 1) || claims.jkt !== input.proofKeyThumbprint) {
        return yield* new SessionTokenNotRenewableError({ sessionId: claims.sid });
      }
      const row = yield* authSessions
        .getById({ sessionId: claims.sid })
        .pipe(
          Effect.mapError(
            (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
          ),
        );
      if (Option.isNone(row)) {
        return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
      }
      if ((claims.prx === 1) !== (row.value.proxy !== null)) {
        return yield* new SessionTokenNotRenewableError({ sessionId: claims.sid });
      }
      const now = yield* DateTime.now;
      if (row.value.proxy !== null) {
        const ended = proxySessionEnded(row.value, now);
        if (ended !== undefined) return yield* ended;
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionTokenRevokedError({
          sessionId: claims.sid,
          revokedAt: row.value.revokedAt,
        });
      }
      if (row.value.expiresAt.epochMilliseconds <= now.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt: row.value.expiresAt,
          observedAt: now,
        });
      }
      // Checked before the proof is spent, so a refused renewal can be retried after sign-in.
      const principal = row.value.proxy === null ? undefined : yield* input.identifyProxy;
      if (
        row.value.proxy !== null &&
        (principal?.principalId !== row.value.proxy.principalId ||
          principal.policyFingerprint !== row.value.proxy.policyFingerprint)
      ) {
        return yield* new SessionProxyBindingMismatchError({ sessionId: claims.sid });
      }
      yield* input.consumeProof;
      // Verifying the gateway's sign-in can take seconds, so a proxy lease is timed from here:
      // the resume deadline must still hold when the lease is written.
      const leaseFrom = principal === undefined ? now : yield* DateTime.now;
      if (principal !== undefined && DateTime.isLessThanOrEqualTo(row.value.expiresAt, leaseFrom)) {
        return yield* new ProxySessionEndedError({
          sessionId: claims.sid,
          reason: "resume_deadline",
        });
      }
      // The assertion can run out during the same wait. A lease written then would already be
      // over and would cut a still-live one short, so the caller renews with a fresh assertion.
      if (principal !== undefined && DateTime.isLessThanOrEqualTo(principal.expiresAt, leaseFrom)) {
        return yield* new ProxyAssertionRequiredError({ reason: "expired" });
      }
      const expiresAt =
        principal === undefined
          ? DateTime.add(now, { milliseconds: Duration.toMillis(input.ttl) })
          : proxyLeaseUntil(leaseFrom, principal.expiresAt, row.value.expiresAt);
      const extended = yield* (
        principal === undefined
          ? authSessions.extend({
              sessionId: claims.sid,
              expiresAt: DateTime.add(now, {
                milliseconds: Duration.toMillis(input.renewalWindow),
              }),
              now,
            })
          : // Only the lease moves. The resume deadline stays where issuance put it.
            authSessions
              .extendProxyLease({ sessionId: claims.sid, leaseUntil: expiresAt, now: leaseFrom })
              .pipe(
                Effect.tap((moved) =>
                  moved ? PubSub.publish(leaseChangesPubSub, claims.sid) : Effect.void,
                ),
                // The write and its notice go together, whatever interrupts the renewal.
                Effect.uninterruptible,
              )
      ).pipe(
        Effect.mapError(
          (cause) => new SessionCredentialIssueError({ sessionId: claims.sid, cause }),
        ),
      );
      // A revoke can land between the read above and the update.
      if (!extended) {
        return yield* principal === undefined
          ? new SessionTokenNotRenewableError({ sessionId: claims.sid })
          : new ProxySessionEndedError({ sessionId: claims.sid, reason: "revoked" });
      }
      const renewedToken = yield* signClaims({
        ...claims,
        iat: now.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
      });
      const session = yield* loadActiveSession(claims.sid).pipe(
        Effect.mapError(
          (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
        ),
      );
      if (Option.isSome(session)) yield* emitUpsert(session.value);
      return {
        sessionId: claims.sid,
        token: renewedToken,
        method: claims.method,
        client: toClientMetadata(row.value.client),
        expiresAt,
        scopes: row.value.scopes,
        proofKeyThumbprint: input.proofKeyThumbprint,
        ...(principal === undefined ? {} : { resumeUntil: row.value.expiresAt }),
      } satisfies IssuedSession;
    },
  );

  const encodeWsClaims = Schema.encodeEffect(Schema.fromJsonString(WebSocketClaims));
  const issueWebSocketToken: SessionStore["Service"]["issueWebSocketToken"] = Effect.fn(
    "SessionStore.issueWebSocketToken",
  )(function* (sessionId, input) {
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.add(issuedAt, {
      milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_WEBSOCKET_TOKEN_TTL),
    });
    const claims: WebSocketClaims = {
      v: input?.proxy === true ? PROXY_TICKET_CLAIMS_VERSION : 1,
      kind: "websocket",
      sid: sessionId,
      ...(input?.audience ? { aud: input.audience } : {}),
      ...(input?.proofKeyThumbprint ? { jkt: input.proofKeyThumbprint } : {}),
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
    };
    const encodedPayload = yield* encodeWsClaims(claims).pipe(
      Effect.map(base64UrlEncode),
      Effect.mapError(
        (cause) =>
          new WebSocketTokenIssueError({
            sessionId,
            cause: new SessionClaimsEncodingError({
              sessionId,
              operation: "encode_websocket_claims",
              cause,
            }),
          }),
      ),
    );
    const signature = yield* signer.sign(encodedPayload);
    return {
      token: `${encodedPayload}.${signature}`,
      expiresAt,
    };
  });

  const verifyWebSocketToken: SessionStore["Service"]["verifyWebSocketToken"] = Effect.fn(
    "SessionStore.verifyWebSocketToken",
  )(function* (token) {
    const [encodedPayload, signature] = token.split(".");
    if (!encodedPayload || !signature) {
      return yield* new MalformedWebSocketTokenError({});
    }

    if (!(yield* signer.verify(encodedPayload, signature))) {
      return yield* new InvalidWebSocketTokenSignatureError({});
    }

    const claims = yield* decodeWebSocketClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
      Effect.mapError((cause) => new InvalidWebSocketTokenPayloadError({ cause })),
    );
    if (claims.sid.startsWith(REUSABLE_DEV_SESSION_PREFIX) && claims.sid !== devAuth?.sessionId) {
      return yield* new UnknownWebSocketSessionError({ sessionId: claims.sid });
    }

    const observedAt = yield* DateTime.now;
    const expiresAt = DateTime.make(claims.exp);
    if (Option.isNone(expiresAt)) {
      return yield* new InvalidSessionExpirationClaimError({
        sessionId: claims.sid,
        expirationClaim: claims.exp,
      });
    }
    if (claims.exp <= observedAt.epochMilliseconds) {
      return yield* new WebSocketTokenExpiredError({
        sessionId: claims.sid,
        expiresAt: expiresAt.value,
        observedAt,
      });
    }

    const row = yield* authSessions
      .getById({ sessionId: claims.sid })
      .pipe(
        Effect.mapError(
          (cause) => new WebSocketTokenVerificationError({ sessionId: claims.sid, cause }),
        ),
      );
    if (Option.isNone(row)) {
      return yield* new UnknownWebSocketSessionError({ sessionId: claims.sid });
    }
    if (row.value.revokedAt !== null) {
      return yield* new WebSocketSessionRevokedError({
        sessionId: claims.sid,
        revokedAt: row.value.revokedAt,
      });
    }
    if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
      return yield* new WebSocketSessionExpiredError({
        sessionId: claims.sid,
        expiresAt: row.value.expiresAt,
        observedAt,
      });
    }
    // A ticket minted just before a proxy lease ran out must not open a socket after it.
    if (DateTime.isLessThanOrEqualTo(accessDeadline(row.value), observedAt)) {
      return yield* new WebSocketSessionExpiredError({
        sessionId: claims.sid,
        expiresAt: accessDeadline(row.value),
        observedAt,
      });
    }

    return {
      sessionId: row.value.sessionId,
      token,
      method: row.value.method,
      client: toClientMetadata(row.value.client),
      expiresAt: accessDeadline(row.value),
      subject: row.value.subject,
      scopes: row.value.scopes,
      ...(claims.aud ? { audience: claims.aud } : {}),
      ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
      ...(row.value.proxy === null
        ? {}
        : {
            proxy: {
              principalId: row.value.proxy.principalId,
              policyFingerprint: row.value.proxy.policyFingerprint,
            },
          }),
    } satisfies VerifiedWebSocketTicket;
  });

  const listActive: SessionStore["Service"]["listActive"] = Effect.fn("SessionStore.listActive")(
    function* () {
      const now = yield* DateTime.now;
      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const rows = yield* authSessions.listActive({
        now,
        connectedSessionIds: Array.from(connectedSessions.keys()),
      });

      return rows.map((row) =>
        toAuthClientSession({
          sessionId: row.sessionId,
          subject: row.subject,
          scopes: row.scopes,
          method: row.method,
          client: toClientMetadata(row.client),
          issuedAt: row.issuedAt,
          expiresAt: row.expiresAt,
          lastConnectedAt: row.lastConnectedAt,
          connected: connectedSessions.has(row.sessionId),
          ...toProxySignIn(row.proxy),
        }),
      );
    },
    Effect.mapError((cause) => new ActiveSessionsListError({ cause })),
  );

  const revoke: SessionStore["Service"]["revoke"] = Effect.fn("SessionStore.revoke")(
    function* (sessionId) {
      const revokedAt = yield* DateTime.now;
      const revoked = yield* authSessions
        .revoke({
          sessionId,
          revokedAt,
        })
        .pipe(Effect.mapError((cause) => new SessionRevocationError({ sessionId, cause })));
      if (revoked) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
        yield* emitRemoved(sessionId);
      }
      return revoked;
    },
  );

  const proofKeyThumbprintOf: SessionStore["Service"]["proofKeyThumbprintOf"] = (sessionId) =>
    authSessions
      .getProofKeyThumbprint({ sessionId })
      .pipe(Effect.mapError((cause) => new ProofKeySessionsError({ operation: "lookup", cause })));

  const revokeByProofKey: SessionStore["Service"]["revokeByProofKey"] = Effect.fn(
    "SessionStore.revokeByProofKey",
  )(function* (proofKeyThumbprint) {
    const revokedAt = yield* DateTime.now;
    const revokedSessionIds = yield* authSessions
      .revokeByProofKey({ proofKeyThumbprint, revokedAt })
      .pipe(Effect.mapError((cause) => new ProofKeySessionsError({ operation: "revoke", cause })));
    yield* Ref.update(connectedSessionsRef, (current) => {
      const next = new Map(current);
      for (const revokedSessionId of revokedSessionIds) next.delete(revokedSessionId);
      return next;
    });
    yield* Effect.forEach(revokedSessionIds, emitRemoved, { discard: true });
    return revokedSessionIds.length;
  });

  const revokeAllExcept: SessionStore["Service"]["revokeAllExcept"] = Effect.fn(
    "SessionStore.revokeAllExcept",
  )(function* (sessionId) {
    const revokedAt = yield* DateTime.now;
    const revokedSessionIds = yield* authSessions
      .revokeAllExcept({
        currentSessionId: sessionId,
        revokedAt,
      })
      .pipe(
        Effect.mapError(
          (cause) => new OtherSessionsRevocationError({ currentSessionId: sessionId, cause }),
        ),
      );
    if (revokedSessionIds.length > 0) {
      yield* Ref.update(connectedSessionsRef, (current) => {
        const next = new Map(current);
        for (const revokedSessionId of revokedSessionIds) {
          next.delete(revokedSessionId);
        }
        return next;
      });
      yield* Effect.forEach(
        revokedSessionIds,
        (revokedSessionId) => emitRemoved(revokedSessionId),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }
    return revokedSessionIds.length;
  });

  const revokeProxySessionsUnless: SessionStore["Service"]["revokeProxySessionsUnless"] = Effect.fn(
    "SessionStore.revokeProxySessionsUnless",
  )(function* (keep) {
    const rows = yield* authSessions
      .listActive({ now: yield* DateTime.now })
      .pipe(Effect.mapError((cause) => new ActiveSessionsListError({ cause })));
    const stale = rows.filter((row) => row.proxy !== null && !keep(row.proxy));
    yield* Effect.forEach(stale, (row) => revoke(row.sessionId), { discard: true });
    return stale.length;
  });

  const proxyBindingOf: SessionStore["Service"]["proxyBindingOf"] = (sessionId) =>
    authSessions.getById({ sessionId }).pipe(
      Effect.map(
        Option.flatMap((row) =>
          row.proxy === null
            ? Option.none<ProxySessionBinding>()
            : Option.some<ProxySessionBinding>({
                principalId: row.proxy.principalId,
                policyFingerprint: row.proxy.policyFingerprint,
              }),
        ),
      ),
      Effect.mapError((cause) => new SessionCredentialVerificationError({ sessionId, cause })),
      Effect.withSpan("SessionStore.proxyBindingOf"),
    );

  const liveProxyBinding: SessionStore["Service"]["liveProxyBinding"] = Effect.fn(
    "SessionStore.liveProxyBinding",
  )(
    function* (sessionId) {
      const row = Option.getOrUndefined(yield* authSessions.getById({ sessionId }));
      const now = yield* DateTime.now;
      if (
        row === undefined ||
        row.proxy === null ||
        row.revokedAt !== null ||
        DateTime.isLessThanOrEqualTo(accessDeadline(row), now)
      ) {
        return Option.none<ProxySessionBinding>();
      }
      return Option.some<ProxySessionBinding>({
        principalId: row.proxy.principalId,
        policyFingerprint: row.proxy.policyFingerprint,
      });
    },
    // A read that fails serves nothing.
    Effect.orElseSucceed(() => Option.none<ProxySessionBinding>()),
  );

  const awaitInvalidation = Effect.fn(function* (
    sessionId: AuthSessionId,
    proofKeyThumbprint?: string,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribe before reading: revocation can race with the WebSocket upgrade.
        const subscription = yield* PubSub.subscribe(changesPubSub);
        const readRow = (id: AuthSessionId) =>
          authSessions
            .getById({ sessionId: id })
            .pipe(
              Effect.mapError(
                (cause) => new SessionCredentialVerificationError({ sessionId: id, cause }),
              ),
            );
        const original = yield* readRow(sessionId);
        if (Option.isNone(original)) return;
        // Media tickets carry no proof key, so their streams follow the session's own.
        const renewalKey =
          proofKeyThumbprint ??
          Option.getOrUndefined(
            yield* authSessions
              .getProofKeyThumbprint({ sessionId })
              .pipe(
                Effect.mapError(
                  (cause) => new SessionCredentialVerificationError({ sessionId, cause }),
                ),
              ),
          );
        // Revoking any session the socket has used closes it. Events only wake this loop
        // and the rows decide: revocations are written before they are published, and
        // clientRemoved also reports an expired session losing its last socket. A moved proxy
        // lease wakes it too, since a renewal can end one earlier than the deadline waited on.
        const leaseChanges = yield* PubSub.subscribe(leaseChangesPubSub);
        const chain = [sessionId];
        const nextRemoval = Effect.gen(function* () {
          while (true) {
            const change = yield* PubSub.take(subscription);
            if (change.type === "clientRemoved" && chain.includes(change.sessionId)) return;
          }
        });
        const nextLeaseChange = Effect.gen(function* () {
          while (true) {
            if (chain.includes(yield* PubSub.take(leaseChanges))) return;
          }
        });
        const nextChange = Effect.raceFirst(nextRemoval, nextLeaseChange);
        let current = original.value;
        while (true) {
          const rows = yield* Effect.forEach(chain, readRow);
          if (rows.some((row) => Option.isNone(row) || row.value.revokedAt !== null)) return;
          // Renewal moves a session's expiry in place, so the snapshot can be stale.
          const currentRow = rows.at(-1);
          if (currentRow !== undefined && Option.isSome(currentRow)) current = currentRow.value;
          const now = yield* DateTime.now;
          const remaining = accessDeadline(current).epochMilliseconds - now.epochMilliseconds;
          if (remaining > 0) {
            yield* Effect.raceFirst(nextChange, Effect.sleep(Duration.millis(remaining)));
            continue;
          }
          // A renewal can land between the read above and the clock sample.
          const latest = yield* readRow(current.sessionId);
          if (
            Option.isSome(latest) &&
            DateTime.isGreaterThan(accessDeadline(latest.value), accessDeadline(current))
          ) {
            current = latest.value;
            continue;
          }
          // A proxy session ends with its lease: another session for the same device key was
          // issued to whoever signed in then, which need not be the person this socket serves.
          if (current.proxy !== null) return;
          const successorId =
            renewalKey === undefined ? undefined : latestSessionByProofKey.get(renewalKey);
          if (successorId === undefined || successorId === current.sessionId) return;
          const successor = yield* readRow(successorId);
          // The socket keeps its original scopes, so the renewal must still grant all of them.
          if (
            Option.isNone(successor) ||
            successor.value.subject !== original.value.subject ||
            !original.value.scopes.every((scope) => successor.value.scopes.includes(scope))
          ) {
            return;
          }
          chain.push(successorId);
          current = successor.value;
        }
      }),
    );
  });

  return SessionStore.of({
    cookieName,
    legacyCookieName,
    issue,
    renew,
    extend,
    verify,
    issueWebSocketToken,
    verifyWebSocketToken,
    listActive,
    awaitInvalidation,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    revoke,
    revokeAllExcept,
    revokeProxySessionsUnless,
    liveProxyBinding,
    proxyBindingOf,
    proofKeyThumbprintOf,
    revokeByProofKey,
    markConnected,
    markDisconnected,
  });
});

export const layer = Layer.effect(SessionStore, make).pipe(Layer.provideMerge(AuthSessions.layer));
