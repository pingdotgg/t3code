import {
  RelayAccessTokenType,
  RelayApi,
  type RelayClientEnvironmentRecord,
  type RelayClientDeviceRecord,
  RelayConnectEnvironmentEndpoint,
  RelayConnectEnvironmentsEndpoint,
  type RelayDeviceRegistrationRequest,
  type RelayDpopAccessTokenResponse,
  RelayDpopAccessTokenScope,
  RelayDpopTokenExchangeGrantType,
  type RelayEnvironmentConnectRequest,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentLinkChallengeRequest,
  type RelayEnvironmentLinkChallengeResponse,
  type RelayEnvironmentLinkRequest,
  type RelayEnvironmentLinkResponse,
  type RelayEnvironmentStatusResponse,
  RelayEnvironmentConnectScope,
  RelayExchangeDpopAccessTokenEndpoint,
  RelayGetEnvironmentStatusEndpoint,
  RelayJwtSubjectTokenType,
  type RelayAgentActivitySnapshotQuery,
  type RelayAgentActivitySnapshotResponse,
  type RelayLiveActivityRegistrationRequest,
  RelayMobileRegistrationScope,
  type RelayOkResponse,
  type RelayPublicClientId,
  type RelayT3ChatLinkRequestResponse,
  type RelayT3ChatLinkResponse,
  RelayRegisterDeviceEndpoint,
  RelayAgentActivitySnapshotEndpoint,
  RelayRegisterLiveActivityEndpoint,
  RelayProtectedError,
  RelayMobileDeviceNotRegisteredError,
  type RelayProtectedError as RelayProtectedErrorType,
  RelayUnregisterDeviceEndpoint,
  type RelayHostRequest,
  type RelayHostRequestId,
} from "@t3tools/contracts/relay";
import { encodeOAuthScope, oauthScopeSetEquals } from "@t3tools/shared/oauthScope";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpMethod from "effect/http/HttpMethod";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { msg } from "gt-i18n";
import { NETWORK_BLOCKING_HINT, RELAY_TIMEOUT_HINT } from "../errors/network.ts";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { awaitAppClosed } from "../connection/wakeups.ts";
import type { AppStateSource } from "../rpc/backgroundActivity.ts";
import { makeConnectBatcher } from "./connectBatch.ts";
import { relayRequestFailureText } from "./errorPresentation.ts";

export interface ManagedRelayDpopProofInput {
  readonly method: HttpMethod.HttpMethod;
  readonly url: string;
  readonly accessToken?: string;
}

export class ManagedRelayDpopKeyLoadError extends Schema.TaggedError<ManagedRelayDpopKeyLoadError>()(
  "ManagedRelayDpopKeyLoadError",
  {
    keyStore: Schema.Literals(["expo-secure-store", "indexed-db"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not load relay DPoP proof key.")];
  }
}

export class ManagedRelayDpopProofCreationError extends Schema.TaggedError<ManagedRelayDpopProofCreationError>()(
  "ManagedRelayDpopProofCreationError",
  {
    method: Schema.String,
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not create the relay DPoP proof for ${this.method} ${this.url}.`;
  }
}

export const ManagedRelayDpopSignerError = Schema.Union([
  ManagedRelayDpopKeyLoadError,
  ManagedRelayDpopProofCreationError,
]);
export type ManagedRelayDpopSignerError = typeof ManagedRelayDpopSignerError.Type;

export const ManagedRelayRequestAction = Schema.Literals([
  "exchange relay DPoP access token",
  "list relay-managed environments",
  "list relay client devices",
  "create relay environment link challenge",
  "link relay environment",
  "unlink relay environment",
  "get relay environment status",
  "connect relay environment",
  "register relay mobile device",
  "unregister relay mobile device",
  "register relay live activity",
  "read relay agent activity snapshot",
  "read linked T3 Chat account",
  "start T3 Chat linking",
  "unlink T3 Chat account",
  "list relay host requests",
  "approve relay host request",
  "reject relay host request",
]);
export type ManagedRelayRequestAction = typeof ManagedRelayRequestAction.Type;

export const ManagedRelayRequestActivity = Schema.Literals([
  "Relay DPoP access token exchange",
  "Relay environment listing",
  "Relay client device listing",
  "Relay environment link challenge",
  "Relay environment linking",
  "Relay environment unlinking",
  "Relay environment status request",
  "Relay environment connection",
  "Relay mobile device registration",
  "Relay mobile device unregistration",
  "Relay Live Activity registration",
  "Relay agent activity snapshot",
  "Relay T3 Chat link lookup",
  "Relay T3 Chat link request",
  "Relay T3 Chat unlinking",
  "Relay host request listing",
  "Relay host request approval",
  "Relay host request rejection",
]);
export type ManagedRelayRequestActivity = typeof ManagedRelayRequestActivity.Type;

const REQUEST_TIMED_OUT_TEXT: Record<ManagedRelayRequestActivity, string> = {
  "Relay DPoP access token exchange": msg("Relay DPoP access token exchange timed out."),
  "Relay environment listing": msg("Relay environment listing timed out."),
  "Relay client device listing": msg("Relay client device listing timed out."),
  "Relay environment link challenge": msg("Relay environment link challenge timed out."),
  "Relay environment linking": msg("Relay environment linking timed out."),
  "Relay environment unlinking": msg("Relay environment unlinking timed out."),
  "Relay environment status request": msg("Relay environment status request timed out."),
  "Relay environment connection": msg("Relay environment connection timed out."),
  "Relay mobile device registration": msg("Relay mobile device registration timed out."),
  "Relay mobile device unregistration": msg("Relay mobile device unregistration timed out."),
  "Relay Live Activity registration": msg("Relay Live Activity registration timed out."),
  "Relay agent activity snapshot": msg("Relay agent activity snapshot timed out."),
  "Relay T3 Chat link lookup": msg("Relay T3 Chat link lookup timed out."),
  "Relay T3 Chat link request": msg("Relay T3 Chat link request timed out."),
  "Relay T3 Chat unlinking": msg("Relay T3 Chat unlinking timed out."),
  "Relay host request listing": msg("Loading machine requests timed out."),
  "Relay host request approval": msg("Adding the machine timed out."),
  "Relay host request rejection": msg("Rejecting the machine timed out."),
};

export class ManagedRelayRequestTimeoutError extends Schema.TaggedError<ManagedRelayRequestTimeoutError>()(
  "ManagedRelayRequestTimeoutError",
  {
    activity: ManagedRelayRequestActivity,
    timeoutMs: Schema.Number,
    traceId: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [REQUEST_TIMED_OUT_TEXT[this.activity], RELAY_TIMEOUT_HINT];
  }
}

export class ManagedRelayUrlInvalidError extends Schema.TaggedError<ManagedRelayUrlInvalidError>()(
  "ManagedRelayUrlInvalidError",
  {
    relayUrl: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Relay URL must be a secure absolute HTTPS origin.")];
  }
}

const REQUEST_FAILED_TEXT: Record<
  ManagedRelayRequestAction,
  { readonly failed: string; readonly failedWithDetail: string }
> = {
  "exchange relay DPoP access token": {
    failed: msg("Could not exchange relay DPoP access token."),
    failedWithDetail: msg("Could not exchange relay DPoP access token:"),
  },
  "list relay-managed environments": {
    failed: msg("Could not list relay-managed environments."),
    failedWithDetail: msg("Could not list relay-managed environments:"),
  },
  "list relay client devices": {
    failed: msg("Could not list relay client devices."),
    failedWithDetail: msg("Could not list relay client devices:"),
  },
  "create relay environment link challenge": {
    failed: msg("Could not create relay environment link challenge."),
    failedWithDetail: msg("Could not create relay environment link challenge:"),
  },
  "link relay environment": {
    failed: msg("Could not link relay environment."),
    failedWithDetail: msg("Could not link relay environment:"),
  },
  "unlink relay environment": {
    failed: msg("Could not unlink relay environment."),
    failedWithDetail: msg("Could not unlink relay environment:"),
  },
  "get relay environment status": {
    failed: msg("Could not get relay environment status."),
    failedWithDetail: msg("Could not get relay environment status:"),
  },
  "connect relay environment": {
    failed: msg("Could not connect relay environment."),
    failedWithDetail: msg("Could not connect relay environment:"),
  },
  "register relay mobile device": {
    failed: msg("Could not register relay mobile device."),
    failedWithDetail: msg("Could not register relay mobile device:"),
  },
  "unregister relay mobile device": {
    failed: msg("Could not unregister relay mobile device."),
    failedWithDetail: msg("Could not unregister relay mobile device:"),
  },
  "register relay live activity": {
    failed: msg("Could not register relay live activity."),
    failedWithDetail: msg("Could not register relay live activity:"),
  },
  "read relay agent activity snapshot": {
    failed: msg("Could not read relay agent activity snapshot."),
    failedWithDetail: msg("Could not read relay agent activity snapshot:"),
  },
  "read linked T3 Chat account": {
    failed: msg("Could not read linked T3 Chat account."),
    failedWithDetail: msg("Could not read linked T3 Chat account:"),
  },
  "start T3 Chat linking": {
    failed: msg("Could not start T3 Chat linking."),
    failedWithDetail: msg("Could not start T3 Chat linking:"),
  },
  "unlink T3 Chat account": {
    failed: msg("Could not unlink T3 Chat account."),
    failedWithDetail: msg("Could not unlink T3 Chat account:"),
  },
  "list relay host requests": {
    failed: msg("Could not load machine requests."),
    failedWithDetail: msg("Could not load machine requests:"),
  },
  "approve relay host request": {
    failed: msg("Could not add the machine."),
    failedWithDetail: msg("Could not add the machine:"),
  },
  "reject relay host request": {
    failed: msg("Could not reject the machine."),
    failedWithDetail: msg("Could not reject the machine:"),
  },
};

export class ManagedRelayRequestFailedError extends Schema.TaggedError<ManagedRelayRequestFailedError>()(
  "ManagedRelayRequestFailedError",
  {
    action: ManagedRelayRequestAction,
    transportFailed: Schema.optionalKey(Schema.Boolean),
    cause: Schema.Defect(),
    relayError: Schema.optional(RelayProtectedError),
    status: Schema.optional(Schema.Number),
    traceId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    const text = REQUEST_FAILED_TEXT[this.action];
    if (this.transportFailed) return [text.failed, NETWORK_BLOCKING_HINT];
    const detail = relayRequestFailureText(this);
    return detail ? [text.failedWithDetail, ...detail] : [text.failed];
  }
}

export class ManagedRelayAccessTokenScopesUnexpectedError extends Schema.TaggedError<ManagedRelayAccessTokenScopesUnexpectedError>()(
  "ManagedRelayAccessTokenScopesUnexpectedError",
  {
    requestedScopes: Schema.Array(RelayDpopAccessTokenScope),
    grantedScope: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Relay granted unexpected DPoP access token scopes.")];
  }
}

export class ManagedRelayTokenProofCreationError extends Schema.TaggedError<ManagedRelayTokenProofCreationError>()(
  "ManagedRelayTokenProofCreationError",
  {
    method: Schema.String,
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not create relay token DPoP proof.")];
  }
}

export class ManagedRelayRequestProofCreationError extends Schema.TaggedError<ManagedRelayRequestProofCreationError>()(
  "ManagedRelayRequestProofCreationError",
  {
    method: Schema.String,
    url: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Could not create relay request DPoP proof.")];
  }
}

export const ManagedRelayClientError = Schema.Union([
  ManagedRelayUrlInvalidError,
  ManagedRelayRequestFailedError,
  ManagedRelayRequestTimeoutError,
  ManagedRelayAccessTokenScopesUnexpectedError,
  ManagedRelayDpopKeyLoadError,
  ManagedRelayTokenProofCreationError,
  ManagedRelayRequestProofCreationError,
]);
export type ManagedRelayClientError = typeof ManagedRelayClientError.Type;

type RelayHttpRequestError =
  | RelayProtectedErrorType
  | RelayMobileDeviceNotRegisteredError
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export class ManagedRelayDpopSigner extends Context.Service<
  ManagedRelayDpopSigner,
  {
    readonly thumbprint: Effect.Effect<string, ManagedRelayDpopKeyLoadError>;
    readonly createProof: (
      input: ManagedRelayDpopProofInput,
    ) => Effect.Effect<string, ManagedRelayDpopProofCreationError>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayDpopSigner") {}

const MANAGED_RELAY_REQUEST_TIMEOUT_MS = 10_000;
/** Connects that start together are a few milliseconds apart, as each reads its own saved state. */
const CONNECT_BATCH_WINDOW = "10 millis";
const DEVICE_CREDENTIAL_RENEW_MS = 24 * 60 * 60_000;
const DEVICE_ENROLLMENT_RETRY_MS = 60 * 60_000;

export interface ManagedRelayAccessTokenCacheEntry {
  readonly accountId: string;
  readonly clientId: RelayPublicClientId;
  readonly relayUrl: string;
  readonly thumbprint: string;
  readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
  readonly accessToken: string;
  readonly expiresAtMillis: number;
  /**
   * Set on a device credential. It has no scopes, so nothing uses it as an access token, also not
   * an older client that reads it back. It only connects, and only while this sign-in is live.
   */
  readonly device?: { readonly signInId: string; readonly issuedAtMillis: number };
}

/** With the sign-in of the device credential that made the connection, if one did. */
export type ManagedRelayConnection = RelayEnvironmentConnectResponse & {
  readonly signInId?: string;
};

export interface ManagedRelayAccessTokenStore {
  readonly load: Effect.Effect<ReadonlyArray<ManagedRelayAccessTokenCacheEntry>>;
  readonly save: (entries: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>) => Effect.Effect<void>;
  readonly clear: Effect.Effect<void>;
}

export interface ManagedRelayAuthorization {
  readonly accessToken: string;
  readonly proof: string;
  readonly thumbprint: string;
}

export interface ManagedRelayClientLayerOptions {
  readonly relayUrl: string;
  readonly clientId: RelayPublicClientId;
  /** Without one, the device has no credential to keep, and each launch waits for Clerk. */
  readonly accessTokenStore?: ManagedRelayAccessTokenStore;
  /** How long a connect waits for others to share its request. */
  readonly connectBatchWindow?: Duration.Input;
  /** In the background a connect waits for no others, as Android stops the timers it waits on. */
  readonly appState?: AppStateSource;
}

export class ManagedRelayClient extends Context.Service<
  ManagedRelayClient,
  {
    readonly relayUrl: string;
    readonly listEnvironments: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientEnvironmentRecord>, ManagedRelayClientError>;
    readonly listDevices: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, ManagedRelayClientError>;
    readonly createEnvironmentLinkChallenge: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkChallengeRequest;
    }) => Effect.Effect<RelayEnvironmentLinkChallengeResponse, ManagedRelayClientError>;
    readonly linkEnvironment: (input: {
      readonly clerkToken: string;
      readonly payload: RelayEnvironmentLinkRequest;
    }) => Effect.Effect<RelayEnvironmentLinkResponse, ManagedRelayClientError>;
    /** With `linkedAt`, `ok` is false when that link is gone. One made since then stays. */
    readonly unlinkEnvironment: (input: {
      readonly clerkToken: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly linkedAt?: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getT3ChatLink: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkResponse, ManagedRelayClientError>;
    /** Pending and approved requests addressed to the signed-in account. */
    readonly listHostRequests: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<ReadonlyArray<RelayHostRequest>, ManagedRelayClientError>;
    /** Approves only while pending and only for the key the approver was shown. */
    readonly approveHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
      readonly hostKeyThumbprint: string;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly rejectHostRequest: (input: {
      readonly clerkToken: string;
      readonly requestId: RelayHostRequestId;
    }) => Effect.Effect<RelayHostRequest, ManagedRelayClientError>;
    readonly createT3ChatLinkRequest: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayT3ChatLinkRequestResponse, ManagedRelayClientError>;
    readonly unlinkT3Chat: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getEnvironmentStatus: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<RelayEnvironmentStatusResponse, ManagedRelayClientError>;
    readonly connectEnvironment: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly deviceId?: string;
    }) => Effect.Effect<ManagedRelayConnection, ManagedRelayClientError>;
    /**
     * Connects with what an earlier run left, without waiting for Clerk. None when there is nothing
     * the relay still accepts, and then `connectEnvironment` decides.
     */
    readonly connectWithSavedAccess: (input: {
      readonly accountId: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      /**
       * Clerk has confirmed the sign-in since this process started. Until then only the device
       * credential connects, because the relay asks Clerk about its sign-in and not about a token's.
       */
      readonly isConfirmed: boolean;
      readonly deviceId?: string;
    }) => Effect.Effect<Option.Option<ManagedRelayConnection>, ManagedRelayClientError>;
    /**
     * Gets or renews the credential `connectWithSavedAccess` uses at the next launch. Does nothing
     * where it is recent or cannot be kept. `signInToken` is Clerk's plain session token.
     */
    readonly enrollDevice: (input: {
      readonly accountId: string;
      readonly clerkToken: Effect.Effect<Option.Option<string>>;
      readonly signInToken: Effect.Effect<Option.Option<string>>;
    }) => Effect.Effect<void>;
    readonly registerDevice: (input: {
      readonly clerkToken: string;
      readonly payload: RelayDeviceRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly unregisterDevice: (input: {
      readonly clerkToken: string;
      readonly deviceId: string;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly registerLiveActivity: (input: {
      readonly clerkToken: string;
      readonly payload: RelayLiveActivityRegistrationRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    readonly getAgentActivitySnapshot: (
      input: RelayAgentActivitySnapshotQuery & {
        readonly clerkToken: string;
      },
    ) => Effect.Effect<RelayAgentActivitySnapshotResponse, ManagedRelayClientError>;
    readonly resetTokenCache: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/managedRelay/ManagedRelayClient") {}

const isRelayProtectedError = Schema.is(RelayProtectedError);
const isRequestFailure = Schema.is(ManagedRelayRequestFailedError);
const isMissingDevice = Schema.is(RelayMobileDeviceNotRegisteredError);

export function isDeviceNotRegisteredError(error: unknown): boolean {
  return isRequestFailure(error) && isMissingDevice(error.cause);
}

const TRACEPARENT_TRACE_ID = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/i;

function untypedResponseFields(cause: RelayHttpRequestError) {
  const response = HttpClientError.isHttpClientError(cause) ? cause.response : undefined;
  if (!response) return {};
  const traceId = TRACEPARENT_TRACE_ID.exec(response.headers.traceparent ?? "")?.[1];
  return { status: response.status, ...(traceId ? { traceId } : {}) };
}

function relayRequestError(action: ManagedRelayRequestAction) {
  return (cause: RelayHttpRequestError): ManagedRelayClientError =>
    new ManagedRelayRequestFailedError({
      action,
      transportFailed:
        HttpClientError.isHttpClientError(cause) && cause.reason._tag === "TransportError",
      cause,
      ...(isRelayProtectedError(cause)
        ? { relayError: cause, traceId: cause.traceId }
        : untypedResponseFields(cause)),
    });
}

function proofCreationErrorFields(error: ManagedRelayDpopProofCreationError) {
  return {
    method: error.method,
    url: error.url,
    cause: error,
  };
}

const RELAY_FAULT_ERRORS: ReadonlySet<string> = new Set<RelayProtectedErrorType["_tag"]>([
  "RelayInternalError",
  "RelayEnvironmentLinkUnavailableError",
]);

/**
 * The relay gave no decision: it did not answer, could not be reached, or failed (5xx). A host it
 * can't reach is the host's failure.
 * False for every refusal, and for any answer this client does not recognize.
 */
export function isRelayOutage(error: ManagedRelayClientError): boolean {
  if (error._tag === "ManagedRelayRequestTimeoutError") return true;
  if (error._tag !== "ManagedRelayRequestFailedError") return false;
  if (error.relayError !== undefined) return RELAY_FAULT_ERRORS.has(error.relayError._tag);
  return error.status === undefined ? error.transportFailed === true : error.status >= 500;
}

/** The relay says this sign-in or link no longer counts, perhaps in a way only newer clients know. */
export function isRelayRefusal(error: ManagedRelayClientError): boolean {
  if (error._tag !== "ManagedRelayRequestFailedError") return false;
  const { relayError, status } = error;
  if (relayError === undefined) return status === 401 || status === 403;
  return (
    relayError._tag === "RelayAuthInvalidError" ||
    (relayError._tag === "RelayEnvironmentConnectNotAuthorizedError" &&
      relayError.reason === "environment_link_not_found")
  );
}

function isRejectedDpopAccessToken(error: ManagedRelayClientError): boolean {
  return (
    error._tag === "ManagedRelayRequestFailedError" &&
    error.relayError?._tag === "RelayAuthInvalidError" &&
    error.relayError.reason === "invalid_bearer"
  );
}

/** The relay predates this endpoint. It types every error of its own. */
function isMissingEndpoint(error: ManagedRelayClientError): boolean {
  return (
    error._tag === "ManagedRelayRequestFailedError" &&
    error.relayError === undefined &&
    (error.status === 404 || error.status === 405)
  );
}

function isRequestTurnedDown(error: ManagedRelayClientError): boolean {
  const tag = error._tag === "ManagedRelayRequestFailedError" ? error.relayError?._tag : undefined;
  return tag === "RelayAuthInvalidError" || tag === "RelayInternalError";
}

function timeoutRelayRequest(activity: ManagedRelayRequestActivity) {
  return <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ManagedRelayClientError, R> =>
    effect.pipe(
      Effect.timeoutOption(Duration.millis(MANAGED_RELAY_REQUEST_TIMEOUT_MS)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.currentParentSpan.pipe(
              Effect.map((span) => span.traceId),
              Effect.orElseSucceed(() => null),
              Effect.flatMap((traceId) =>
                Effect.fail(
                  new ManagedRelayRequestTimeoutError({
                    activity,
                    timeoutMs: MANAGED_RELAY_REQUEST_TIMEOUT_MS,
                    traceId,
                  }),
                ),
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
}

function tokenMatches(
  token: ManagedRelayAccessTokenCacheEntry,
  input: {
    readonly accountId: string;
    readonly clientId: RelayPublicClientId;
    readonly relayUrl: string;
    readonly thumbprint: string;
    readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
    readonly nowMillis: number;
  },
): boolean {
  return (
    token.accountId === input.accountId &&
    token.clientId === input.clientId &&
    token.relayUrl === input.relayUrl &&
    token.thumbprint === input.thumbprint &&
    token.expiresAtMillis > input.nowMillis + 5_000 &&
    input.scopes.every((scope) => token.scopes.includes(scope))
  );
}

const relayAccountId = Effect.fn("clientRuntime.managedRelay.relayAccountId")(function* (
  clerkToken: string,
) {
  const claims = yield* decodeRelayJwt(clerkToken).pipe(Effect.option);
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  return typeof sub === "string" && sub.length > 0 ? Option.some(sub) : Option.none<string>();
});

function bearerHeaders(clerkToken: string) {
  return { authorization: `Bearer ${clerkToken}` };
}

function dpopHeaders(authorization: ManagedRelayAuthorization) {
  return {
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: authorization.proof,
  };
}

function disabledManagedRelayClient(relayUrl: string): ManagedRelayClient["Service"] {
  const unavailable = (spanName: string) =>
    Effect.fn(spanName)(function* () {
      return yield* new ManagedRelayUrlInvalidError({ relayUrl });
    });
  return ManagedRelayClient.of({
    relayUrl,
    listEnvironments: unavailable("clientRuntime.managedRelay.listEnvironments"),
    listDevices: unavailable("clientRuntime.managedRelay.listDevices"),
    createEnvironmentLinkChallenge: unavailable(
      "clientRuntime.managedRelay.createEnvironmentLinkChallenge",
    ),
    linkEnvironment: unavailable("clientRuntime.managedRelay.linkEnvironment"),
    unlinkEnvironment: unavailable("clientRuntime.managedRelay.unlinkEnvironment"),
    getT3ChatLink: unavailable("clientRuntime.managedRelay.getT3ChatLink"),
    listHostRequests: unavailable("clientRuntime.managedRelay.listHostRequests"),
    approveHostRequest: unavailable("clientRuntime.managedRelay.approveHostRequest"),
    rejectHostRequest: unavailable("clientRuntime.managedRelay.rejectHostRequest"),
    createT3ChatLinkRequest: unavailable("clientRuntime.managedRelay.createT3ChatLinkRequest"),
    unlinkT3Chat: unavailable("clientRuntime.managedRelay.unlinkT3Chat"),
    getEnvironmentStatus: unavailable("clientRuntime.managedRelay.getEnvironmentStatus"),
    connectEnvironment: unavailable("clientRuntime.managedRelay.connectEnvironment"),
    connectWithSavedAccess: unavailable("clientRuntime.managedRelay.connectWithSavedAccess"),
    enrollDevice: Effect.fnUntraced(function* () {}),
    registerDevice: unavailable("clientRuntime.managedRelay.registerDevice"),
    unregisterDevice: unavailable("clientRuntime.managedRelay.unregisterDevice"),
    registerLiveActivity: unavailable("clientRuntime.managedRelay.registerLiveActivity"),
    getAgentActivitySnapshot: unavailable("clientRuntime.managedRelay.getAgentActivitySnapshot"),
    resetTokenCache: Effect.void.pipe(
      Effect.withSpan("clientRuntime.managedRelay.resetTokenCache"),
    ),
  });
}

/** @public */
export const make = Effect.fn("ManagedRelayClient.make")(function* (
  options: ManagedRelayClientLayerOptions,
) {
  const relayUrl = normalizeSecureRelayUrl(options.relayUrl);
  if (relayUrl === null) {
    return disabledManagedRelayClient(options.relayUrl);
  }
  const signer = yield* ManagedRelayDpopSigner;
  const client = yield* HttpApiClient.make(RelayApi, { baseUrl: relayUrl });
  const serviceScope = yield* Effect.scope;
  const initialTokens = options.accessTokenStore ? yield* options.accessTokenStore.load : [];
  let cache: {
    /** Counts resets, each of which ends the exchanges and requests before it. */
    readonly generation: number;
    readonly tokens: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>;
  } = {
    generation: 0,
    tokens: initialTokens.filter((token) => token.clientId === options.clientId),
  };
  const pendingExchanges = new Set<{
    readonly generation: number;
    readonly accountId: string;
    readonly thumbprint: string;
    readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
    readonly token: Deferred.Deferred<ManagedRelayAccessTokenCacheEntry, ManagedRelayClientError>;
  }>();
  // A save takes the newest tokens once it has the lock, so none writes back what a reset cleared.
  const storeLock = yield* Semaphore.make(1);
  let storedTokens = cache.tokens;
  const saveTokens = storeLock.withPermits(1)(
    Effect.suspend(() => {
      const { tokens } = cache;
      if (options.accessTokenStore === undefined || tokens === storedTokens) return Effect.void;
      storedTokens = tokens;
      return options.accessTokenStore.save(tokens);
    }),
  );
  const readCache = Effect.sync(() => cache);
  /** Adds tokens unless a reset came since `generation`, and drops the ones `replaces` picks. */
  const addTokens = (
    generation: number,
    added: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>,
    replaces: (token: ManagedRelayAccessTokenCacheEntry) => boolean,
  ) =>
    Effect.suspend(() => {
      if (cache.generation !== generation) return Effect.void;
      const tokens = [...cache.tokens.filter((token) => !replaces(token)), ...added];
      cache = { generation, tokens };
      return saveTokens;
    });
  const urlBuilder = HttpApiClient.urlBuilder(RelayApi, { baseUrl: relayUrl });

  type DpopProofTarget = Pick<ManagedRelayDpopProofInput, "method" | "url">;
  const dpopProofTargets = {
    exchangeAccessToken: (): DpopProofTarget => ({
      method: RelayExchangeDpopAccessTokenEndpoint.method,
      url: urlBuilder.token.exchangeDpopAccessToken(),
    }),
    getEnvironmentStatus: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayGetEnvironmentStatusEndpoint.method,
      url: urlBuilder.dpopClient.getEnvironmentStatus({ params: { environmentId } }),
    }),
    connectEnvironment: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayConnectEnvironmentEndpoint.method,
      url: urlBuilder.dpopClient.connectEnvironment({ params: { environmentId } }),
    }),
    connectEnvironments: (): DpopProofTarget => ({
      method: RelayConnectEnvironmentsEndpoint.method,
      url: urlBuilder.deviceClient.connectEnvironments(),
    }),
    registerDevice: (): DpopProofTarget => ({
      method: RelayRegisterDeviceEndpoint.method,
      url: urlBuilder.mobile.registerDevice(),
    }),
    unregisterDevice: (deviceId: string): DpopProofTarget => ({
      method: RelayUnregisterDeviceEndpoint.method,
      url: urlBuilder.mobile.unregisterDevice({ params: { deviceId } }),
    }),
    getAgentActivitySnapshot: (): DpopProofTarget => ({
      method: RelayAgentActivitySnapshotEndpoint.method,
      url: urlBuilder.mobile.getAgentActivitySnapshot({ query: {} }),
    }),
    registerLiveActivity: (): DpopProofTarget => ({
      method: RelayRegisterLiveActivityEndpoint.method,
      url: urlBuilder.mobile.registerLiveActivity(),
    }),
  };

  const exchangeAccessToken = Effect.fn("clientRuntime.managedRelay.exchangeAccessToken")(
    function* (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly signInToken?: string;
    }) {
      yield* Effect.annotateCurrentSpan({
        "relay.client_id": options.clientId,
        "relay.scopes": input.scopes.join(" "),
      });
      const proof = yield* signer
        .createProof(dpopProofTargets.exchangeAccessToken())
        .pipe(
          Effect.mapError(
            (error) => new ManagedRelayTokenProofCreationError(proofCreationErrorFields(error)),
          ),
        );
      const response = yield* client.token
        .exchangeDpopAccessToken({
          headers: { dpop: proof },
          payload: {
            grant_type: RelayDpopTokenExchangeGrantType,
            subject_token: input.clerkToken,
            subject_token_type: RelayJwtSubjectTokenType,
            requested_token_type: RelayAccessTokenType,
            resource: relayUrl,
            scope: encodeOAuthScope(input.scopes),
            client_id: options.clientId,
            ...(input.signInToken === undefined ? {} : { sign_in_token: input.signInToken }),
          },
        })
        .pipe(
          Effect.mapError(relayRequestError("exchange relay DPoP access token")),
          timeoutRelayRequest("Relay DPoP access token exchange"),
        );
      if (!oauthScopeSetEquals(response.scope, input.scopes)) {
        return yield* new ManagedRelayAccessTokenScopesUnexpectedError({
          requestedScopes: input.scopes,
          grantedScope: response.scope,
        });
      }
      return response;
    },
  );

  /**
   * The exchange under way that covers these scopes, or a new one. Others run beside it. It
   * outlives its callers, because one that gives up must not fail the rest.
   */
  const joinExchange = (
    input: {
      readonly startGeneration: number;
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly thumbprint: string;
    },
    accountId: string,
    toCacheEntry: (response: RelayDpopAccessTokenResponse) => ManagedRelayAccessTokenCacheEntry,
  ) =>
    Effect.suspend(() => {
      const generation = input.startGeneration;
      for (const pending of pendingExchanges) {
        if (
          pending.generation === generation &&
          pending.accountId === accountId &&
          pending.thumbprint === input.thumbprint &&
          input.scopes.every((scope) => pending.scopes.includes(scope))
        ) {
          return Effect.succeed({ token: pending.token, joined: true });
        }
      }
      const pending = {
        generation,
        accountId,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        token: Deferred.makeUnsafe<ManagedRelayAccessTokenCacheEntry, ManagedRelayClientError>(),
      };
      pendingExchanges.add(pending);
      return exchangeAccessToken(input).pipe(
        Effect.map(toCacheEntry),
        Effect.tap((token) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (cache.generation !== generation) return;
            const active = cache.tokens.filter((entry) => entry.expiresAtMillis > now + 5_000);
            cache = { generation, tokens: [...active, token] };
          }),
        ),
        Effect.onExit((exit) => {
          pendingExchanges.delete(pending);
          return Deferred.done(pending.token, exit);
        }),
        Effect.andThen(saveTokens),
        Effect.interruptible,
        Effect.forkIn(serviceScope, { startImmediately: true }),
        Effect.as({ token: pending.token, joined: false }),
      );
    }).pipe(Effect.uninterruptible);

  const obtainAccessToken = Effect.fn("clientRuntime.managedRelay.obtainAccessToken")(
    function* (input: {
      readonly startGeneration: number;
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly thumbprint: string;
    }) {
      yield* Effect.annotateCurrentSpan({
        "relay.client_id": options.clientId,
        "relay.scopes": input.scopes.join(" "),
      });
      const nowMillis = yield* Clock.currentTimeMillis;
      const accountId = yield* relayAccountId(input.clerkToken);
      const toCacheEntry = (
        response: RelayDpopAccessTokenResponse,
      ): ManagedRelayAccessTokenCacheEntry => ({
        accountId: Option.getOrElse(accountId, () => ""),
        clientId: options.clientId,
        relayUrl,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        accessToken: response.access_token,
        expiresAtMillis: nowMillis + response.expires_in * 1_000,
      });
      if (Option.isNone(accountId)) {
        yield* Effect.annotateCurrentSpan({
          "relay.token_cache.result": "bypass",
          "relay.token_cache.bypass_reason": "invalid_subject_token",
        });
        return toCacheEntry(yield* exchangeAccessToken(input));
      }
      const match = {
        accountId: accountId.value,
        clientId: options.clientId,
        relayUrl,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        nowMillis,
      };
      if (cache.generation !== input.startGeneration) {
        yield* Effect.annotateCurrentSpan({
          "relay.token_cache.result": "bypass",
          "relay.token_cache.bypass_reason": "reset_during_obtain",
        });
        return toCacheEntry(yield* exchangeAccessToken(input));
      }
      const cached = cache.tokens.find((token) => tokenMatches(token, match));
      yield* Effect.annotateCurrentSpan({
        "relay.token_cache.result": cached ? "hit" : "miss",
      });
      if (cached) return cached;
      const join = joinExchange(input, accountId.value, toCacheEntry);
      const { token, joined } = yield* join;
      if (!joined) return yield* Deferred.await(token);
      // It may have hung since before this caller came, so its failure is not this caller's.
      return yield* Deferred.await(token).pipe(
        Effect.catch(() => join.pipe(Effect.flatMap((retry) => Deferred.await(retry.token)))),
      );
    },
  );

  const authorize = Effect.fn("clientRuntime.managedRelay.authorize")(function* (input: {
    readonly startGeneration: number;
    readonly clerkToken: string;
    readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
    readonly target: DpopProofTarget;
  }) {
    yield* Effect.annotateCurrentSpan({
      "relay.client_id": options.clientId,
      "relay.scopes": input.scopes.join(" "),
      "http.request.method": input.target.method,
      "url.full": input.target.url,
    });
    const thumbprint = yield* signer.thumbprint;
    const token = yield* obtainAccessToken({
      startGeneration: input.startGeneration,
      clerkToken: input.clerkToken,
      scopes: input.scopes,
      thumbprint,
    });
    const proof = yield* signer
      .createProof({
        ...input.target,
        accessToken: token.accessToken,
      })
      .pipe(
        Effect.mapError(
          (error) => new ManagedRelayRequestProofCreationError(proofCreationErrorFields(error)),
        ),
      );
    return { accessToken: token.accessToken, proof, thumbprint };
  });

  const invalidateAccessToken = Effect.fn("clientRuntime.managedRelay.invalidateAccessToken")(
    function* (accessToken: string, startGeneration: number) {
      if (cache.generation !== startGeneration) return false;
      const tokens = cache.tokens.filter((token) => token.accessToken !== accessToken);
      if (tokens.length === cache.tokens.length) return false;
      cache = { ...cache, tokens };
      yield* saveTokens;
      return true;
    },
  );

  const runDpopRequest = <A>(
    input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly target: DpopProofTarget;
      /** The cache when a request that waited was made, so a sign-out meanwhile keeps its token out. */
      readonly startGeneration?: number;
    },
    request: (
      authorization: ManagedRelayAuthorization,
    ) => Effect.Effect<A, ManagedRelayClientError>,
  ): Effect.Effect<A, ManagedRelayClientError> => {
    const attempt = (
      startGeneration: number,
      refreshRejectedToken: boolean,
    ): Effect.Effect<A, ManagedRelayClientError> =>
      authorize({ ...input, startGeneration }).pipe(
        Effect.flatMap((authorization) =>
          request(authorization).pipe(
            Effect.catchIf(isRejectedDpopAccessToken, (error) =>
              invalidateAccessToken(authorization.accessToken, startGeneration).pipe(
                Effect.tap((invalidated) =>
                  Effect.annotateCurrentSpan({
                    "relay.token_cache.invalidated": invalidated,
                    "relay.token_cache.invalidation_reason": "invalid_bearer",
                    "relay.token_cache.retry_after_invalidation": refreshRejectedToken,
                  }),
                ),
                Effect.tap((invalidated) =>
                  invalidated && refreshRejectedToken
                    ? Effect.logWarning(
                        "Relay rejected a cached DPoP access token; refreshing it once.",
                      )
                    : Effect.void,
                ),
                Effect.andThen(
                  refreshRejectedToken ? attempt(startGeneration, false) : Effect.fail(error),
                ),
              ),
            ),
          ),
        ),
      );
    return Effect.suspend(() => attempt(input.startGeneration ?? cache.generation, true));
  };

  type ConnectEnvironmentId = RelayClientEnvironmentRecord["environmentId"];
  /** One credential, and how to send a request with it. */
  interface ConnectAccess {
    readonly key: string;
    readonly send: <A>(
      target: DpopProofTarget,
      request: (
        authorization: ManagedRelayAuthorization,
      ) => Effect.Effect<A, ManagedRelayClientError>,
    ) => Effect.Effect<A, ManagedRelayClientError>;
  }
  // An Android launch reports "background" until its screen attaches, when its connects should share
  // requests. So that counts only once the app has been on screen, or as a change.
  const { appState } = options;
  let hasLaunched = appState?.current() !== "background";
  if (appState !== undefined) {
    const stop = appState.onChange(() => {
      hasLaunched = true;
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
  }
  const batchAppState = appState && {
    ...appState,
    current: () => (hasLaunched ? appState.current() : null),
  };
  const connectBatcher = makeConnectBatcher<
    Result.Result<RelayEnvironmentConnectResponse, ManagedRelayClientError>,
    ManagedRelayClientError
  >({
    gathered: awaitAppClosed(batchAppState).pipe(
      Effect.timeoutOption(options.connectBatchWindow ?? CONNECT_BATCH_WINDOW),
      Effect.asVoid,
    ),
    scope: serviceScope,
  });
  // An older relay has no batches. A client that runs for long asks it again at its next launch.
  let batchUnsupported = false;
  const connectFailed = relayRequestError("connect relay environment");

  const connectBatch = (
    { send }: ConnectAccess,
    environmentIds: ReadonlyArray<ConnectEnvironmentId>,
    deviceId: string | undefined,
  ) =>
    send(dpopProofTargets.connectEnvironments(), (authorization) =>
      client.deviceClient
        .connectEnvironments({
          headers: dpopHeaders(authorization),
          payload: {
            environmentIds,
            clientProofKeyThumbprint: authorization.thumbprint,
            ...(deviceId === undefined ? {} : { deviceId }),
          },
        })
        .pipe(Effect.mapError(connectFailed), timeoutRelayRequest("Relay environment connection")),
    ).pipe(
      Effect.map(({ results }) => {
        const answers = new Map<
          ConnectEnvironmentId,
          Result.Result<RelayEnvironmentConnectResponse, ManagedRelayClientError>
        >();
        for (const result of results) {
          if (result.status === "connected") {
            answers.set(result.environmentId, Result.succeed(result.connection));
          } else if (result.status === "failed") {
            answers.set(result.environmentId, Result.fail(connectFailed(result.error)));
          }
        }
        return answers;
      }),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (isMissingEndpoint(error)) batchUnsupported = true;
        }),
      ),
      Effect.withSpan("clientRuntime.managedRelay.connectBatch", {
        attributes: { "relay.connect.batch_size": environmentIds.length },
      }),
    );

  /** Fails when the request did. The result is the environment's own. */
  // Untraced: the caller's span and the batch's own cover it.
  const connectInBatch = Effect.fnUntraced(function* (
    access: ConnectAccess,
    environmentId: ConnectEnvironmentId,
    deviceId: string | undefined,
  ) {
    const shared = yield* connectBatcher(
      `${access.key}\n${deviceId ?? ""}`,
      environmentId,
      (environmentIds) => connectBatch(access, environmentIds, deviceId),
    );
    if (shared !== undefined) return shared;
    // Far slower than the rest of its batch. Alone, the relay gives it all the time there is.
    const alone = yield* connectBatch(access, [environmentId], deviceId);
    return (
      alone.get(environmentId) ??
      Result.fail(
        new ManagedRelayRequestTimeoutError({
          activity: "Relay environment connection",
          timeoutMs: MANAGED_RELAY_REQUEST_TIMEOUT_MS,
          traceId: null,
        }),
      )
    );
  });

  const connectAlone = (
    { send }: ConnectAccess,
    environmentId: ConnectEnvironmentId,
    deviceId: string | undefined,
  ) =>
    send(dpopProofTargets.connectEnvironment(environmentId), (authorization) => {
      const payload: RelayEnvironmentConnectRequest = {
        ...(deviceId ? { deviceId } : {}),
        clientKeyThumbprint: authorization.thumbprint,
      };
      return client.dpopClient
        .connectEnvironment({
          headers: dpopHeaders(authorization),
          params: { environmentId },
          payload,
        })
        .pipe(Effect.mapError(connectFailed), timeoutRelayRequest("Relay environment connection"));
    });

  const isDeviceCredentialOf =
    (accountId: string, thumbprint: string) => (token: ManagedRelayAccessTokenCacheEntry) =>
      token.device !== undefined &&
      token.accountId === accountId &&
      token.relayUrl === relayUrl &&
      token.thumbprint === thumbprint;
  // By account. A reset forgets them, so an account that signs in again enrolls again.
  const lastEnrollments = new Map<string, number>();
  const enrolling = new Set<string>();

  const mobileRegistrationRequest = <A>(
    input: {
      readonly clerkToken: string;
      readonly target: DpopProofTarget;
    },
    request: (
      authorization: ManagedRelayAuthorization,
    ) => Effect.Effect<A, ManagedRelayClientError>,
  ) =>
    runDpopRequest(
      {
        ...input,
        scopes: [RelayMobileRegistrationScope],
      },
      request,
    );

  return ManagedRelayClient.of({
    relayUrl,
    listEnvironments: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .listEnvironments({ headers: bearerHeaders(input.clerkToken) })
          .pipe(
            Effect.map((response) => response.environments),
            Effect.mapError(relayRequestError("list relay-managed environments")),
            timeoutRelayRequest("Relay environment listing"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.listEnvironments"),
      withRelayClientTracing,
    ),
    listDevices: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .listDevicesV2({
            headers: bearerHeaders(input.clerkToken),
          })
          .pipe(
            Effect.map((response) => response.devices),
            Effect.mapError(relayRequestError("list relay client devices")),
            timeoutRelayRequest("Relay client device listing"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.listDevices"),
      withRelayClientTracing,
    ),
    createEnvironmentLinkChallenge: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .createEnvironmentLinkChallenge({
            headers: bearerHeaders(input.clerkToken),
            payload: input.payload,
          })
          .pipe(
            Effect.mapError(relayRequestError("create relay environment link challenge")),
            timeoutRelayRequest("Relay environment link challenge"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.createEnvironmentLinkChallenge"),
      withRelayClientTracing,
    ),
    linkEnvironment: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .linkEnvironment({
            headers: bearerHeaders(input.clerkToken),
            payload: input.payload,
          })
          .pipe(
            Effect.mapError(relayRequestError("link relay environment")),
            timeoutRelayRequest("Relay environment linking"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.linkEnvironment"),
      withRelayClientTracing,
    ),
    unlinkEnvironment: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .unlinkEnvironment({
            headers: bearerHeaders(input.clerkToken),
            params: { environmentId: input.environmentId },
            query: input.linkedAt === undefined ? {} : { linkedAt: input.linkedAt },
          })
          .pipe(
            Effect.mapError(relayRequestError("unlink relay environment")),
            timeoutRelayRequest("Relay environment unlinking"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.unlinkEnvironment"),
      withRelayClientTracing,
    ),
    listHostRequests: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .listHostRequests({ headers: bearerHeaders(input.clerkToken) })
          .pipe(
            Effect.map((response) => response.requests),
            Effect.mapError(relayRequestError("list relay host requests")),
            timeoutRelayRequest("Relay host request listing"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.listHostRequests"),
      withRelayClientTracing,
    ),
    approveHostRequest: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .approveHostRequest({
            headers: bearerHeaders(input.clerkToken),
            params: { requestId: input.requestId },
            payload: { hostKeyThumbprint: input.hostKeyThumbprint },
          })
          .pipe(
            Effect.mapError(relayRequestError("approve relay host request")),
            timeoutRelayRequest("Relay host request approval"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.approveHostRequest"),
      withRelayClientTracing,
    ),
    rejectHostRequest: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .rejectHostRequest({
            headers: bearerHeaders(input.clerkToken),
            params: { requestId: input.requestId },
          })
          .pipe(
            Effect.mapError(relayRequestError("reject relay host request")),
            timeoutRelayRequest("Relay host request rejection"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.rejectHostRequest"),
      withRelayClientTracing,
    ),
    getT3ChatLink: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .getT3ChatLink({ headers: bearerHeaders(input.clerkToken) })
          .pipe(
            Effect.mapError(relayRequestError("read linked T3 Chat account")),
            timeoutRelayRequest("Relay T3 Chat link lookup"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.getT3ChatLink"),
      withRelayClientTracing,
    ),
    createT3ChatLinkRequest: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .createT3ChatLinkRequest({ headers: bearerHeaders(input.clerkToken) })
          .pipe(
            Effect.mapError(relayRequestError("start T3 Chat linking")),
            timeoutRelayRequest("Relay T3 Chat link request"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.createT3ChatLinkRequest"),
      withRelayClientTracing,
    ),
    unlinkT3Chat: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .unlinkT3Chat({ headers: bearerHeaders(input.clerkToken) })
          .pipe(
            Effect.mapError(relayRequestError("unlink T3 Chat account")),
            timeoutRelayRequest("Relay T3 Chat unlinking"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.unlinkT3Chat"),
      withRelayClientTracing,
    ),
    getEnvironmentStatus: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "environment.id": input.environmentId,
        });
        return yield* runDpopRequest(
          {
            clerkToken: input.clerkToken,
            scopes: input.scopes,
            target: dpopProofTargets.getEnvironmentStatus(input.environmentId),
          },
          (authorization) =>
            client.dpopClient
              .getEnvironmentStatus({
                headers: dpopHeaders(authorization),
                params: { environmentId: input.environmentId },
              })
              .pipe(
                Effect.mapError(relayRequestError("get relay environment status")),
                timeoutRelayRequest("Relay environment status request"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.getEnvironmentStatus"),
      withRelayClientTracing,
    ),
    connectEnvironment: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "environment.id": input.environmentId,
        });
        const { generation: startGeneration } = yield* readCache;
        const { clerkToken, scopes } = input;
        const access: ConnectAccess = {
          key: `${startGeneration}\n${scopes.join(" ")}\n${clerkToken}`,
          send: (target, request) =>
            runDpopRequest({ clerkToken, scopes, target, startGeneration }, request),
        };
        if (!batchUnsupported) {
          const result = yield* connectInBatch(access, input.environmentId, input.deviceId).pipe(
            Effect.asSome,
            Effect.catchIf(isMissingEndpoint, () => Effect.succeedNone),
          );
          if (Option.isSome(result)) return yield* Effect.fromResult(result.value);
        }
        return yield* connectAlone(access, input.environmentId, input.deviceId);
      },
      Effect.withSpan("clientRuntime.managedRelay.connectEnvironment"),
      withRelayClientTracing,
    ),
    connectWithSavedAccess: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "environment.id": input.environmentId });
        const { generation, tokens } = yield* readCache;
        if (tokens.length === 0) return Option.none();
        const thumbprint = yield* signer.thumbprint;
        const nowMillis = yield* Clock.currentTimeMillis;
        const match = {
          accountId: input.accountId,
          clientId: options.clientId,
          relayUrl,
          thumbprint,
          scopes: [RelayEnvironmentConnectScope],
          nowMillis,
        };
        const isDeviceCredential = isDeviceCredentialOf(input.accountId, thumbprint);
        const saved =
          tokens.find((token) => input.isConfirmed && tokenMatches(token, match)) ??
          tokens.find((token) => isDeviceCredential(token) && token.expiresAtMillis > nowMillis);
        if (saved === undefined || (saved.device !== undefined && batchUnsupported)) {
          return Option.none();
        }
        yield* Effect.annotateCurrentSpan({
          "relay.saved_access": saved.device === undefined ? "access-token" : "device-credential",
        });
        const { accessToken } = saved;
        const access: ConnectAccess = {
          key: accessToken,
          send: (target, request) =>
            signer.createProof({ ...target, accessToken }).pipe(
              Effect.mapError(
                (error) =>
                  new ManagedRelayRequestProofCreationError(proofCreationErrorFields(error)),
              ),
              Effect.flatMap((proof) => request({ accessToken, proof, thumbprint })),
              Effect.tapError((error) =>
                isRejectedDpopAccessToken(error)
                  ? invalidateAccessToken(accessToken, generation)
                  : Effect.void,
              ),
            ),
        };
        const connected = batchUnsupported
          ? connectAlone(access, input.environmentId, input.deviceId).pipe(
              Effect.map(Result.succeed),
            )
          : connectInBatch(access, input.environmentId, input.deviceId);
        const result = yield* connected.pipe(
          Effect.asSome,
          // The relay turned down the request, not the environment. Clerk can still vouch for it.
          Effect.catchIf(
            (error) => isMissingEndpoint(error) || isRequestTurnedDown(error),
            () => Effect.succeedNone,
          ),
        );
        if (Option.isNone(result)) return Option.none();
        const connection = yield* Effect.fromResult(result.value);
        return Option.some({
          ...connection,
          ...(saved.device === undefined ? {} : { signInId: saved.device.signInId }),
        });
      },
      Effect.withSpan("clientRuntime.managedRelay.connectWithSavedAccess"),
      withRelayClientTracing,
    ),
    enrollDevice: Effect.fnUntraced(
      function* (input) {
        if (options.accessTokenStore === undefined) return;
        const { generation, tokens } = yield* readCache;
        const thumbprint = yield* signer.thumbprint;
        const nowMillis = yield* Clock.currentTimeMillis;
        const isDeviceCredential = isDeviceCredentialOf(input.accountId, thumbprint);
        const issuedAt = tokens.find(isDeviceCredential)?.device?.issuedAtMillis;
        if (issuedAt !== undefined && nowMillis - issuedAt < DEVICE_CREDENTIAL_RENEW_MS) return;
        // Every connect asks. A relay that gives none is not asked again for a while.
        const lastMillis = lastEnrollments.get(input.accountId);
        if (lastMillis !== undefined && nowMillis - lastMillis < DEVICE_ENROLLMENT_RETRY_MS) return;
        const running = `${generation}\n${input.accountId}`;
        if (enrolling.has(running)) return;
        enrolling.add(running);
        yield* Effect.addFinalizer(() => Effect.sync(() => enrolling.delete(running)));
        const clerkToken = yield* input.clerkToken;
        if (Option.isNone(clerkToken)) return;
        const subject = yield* relayAccountId(clerkToken.value);
        const signInToken = yield* input.signInToken;
        if (Option.isNone(signInToken) || Option.getOrNull(subject) !== input.accountId) return;
        const scopes = [RelayEnvironmentConnectScope];
        const response = yield* exchangeAccessToken({
          clerkToken: clerkToken.value,
          scopes,
          signInToken: signInToken.value,
        }).pipe(
          Effect.onExit(() =>
            readCache.pipe(
              Effect.map((state) => {
                if (state.generation === generation)
                  lastEnrollments.set(input.accountId, nowMillis);
              }),
            ),
          ),
        );
        const device = response.device_credential;
        if (device === undefined) return;
        const issuedAtMillis = yield* Clock.currentTimeMillis;
        yield* addTokens(
          generation,
          [
            {
              accountId: input.accountId,
              clientId: options.clientId,
              relayUrl,
              thumbprint,
              scopes: [],
              accessToken: device.credential,
              expiresAtMillis: issuedAtMillis + device.expires_in * 1_000,
              device: { signInId: device.sign_in_id, issuedAtMillis },
            },
          ],
          (token) => token.device !== undefined,
        );
      },
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logDebug(
          "Could not get a T3 Connect device credential.",
          safeErrorLogAttributes(Cause.squash(cause)),
        ),
      ),
      Effect.withSpan("clientRuntime.managedRelay.enrollDevice"),
      withRelayClientTracing,
    ),
    registerDevice: Effect.fnUntraced(
      function* (input) {
        return yield* mobileRegistrationRequest(
          {
            clerkToken: input.clerkToken,
            target: dpopProofTargets.registerDevice(),
          },
          (authorization) =>
            client.mobile
              .registerDevice({
                headers: dpopHeaders(authorization),
                payload: input.payload,
              })
              .pipe(
                Effect.mapError(relayRequestError("register relay mobile device")),
                timeoutRelayRequest("Relay mobile device registration"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.registerDevice"),
      withRelayClientTracing,
    ),
    unregisterDevice: Effect.fnUntraced(
      function* (input) {
        return yield* mobileRegistrationRequest(
          {
            clerkToken: input.clerkToken,
            target: dpopProofTargets.unregisterDevice(input.deviceId),
          },
          (authorization) =>
            client.mobile
              .unregisterDevice({
                headers: dpopHeaders(authorization),
                params: { deviceId: input.deviceId },
              })
              .pipe(
                Effect.mapError(relayRequestError("unregister relay mobile device")),
                timeoutRelayRequest("Relay mobile device unregistration"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.unregisterDevice"),
      withRelayClientTracing,
    ),
    getAgentActivitySnapshot: Effect.fnUntraced(
      function* (input) {
        return yield* mobileRegistrationRequest(
          {
            clerkToken: input.clerkToken,
            target: dpopProofTargets.getAgentActivitySnapshot(),
          },
          (authorization) =>
            client.mobile
              .getAgentActivitySnapshot({
                query: input.liveActivityEnvironmentId
                  ? { liveActivityEnvironmentId: input.liveActivityEnvironmentId }
                  : {},
                headers: dpopHeaders(authorization),
              })
              .pipe(
                Effect.mapError(relayRequestError("read relay agent activity snapshot")),
                timeoutRelayRequest("Relay agent activity snapshot"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.getAgentActivitySnapshot"),
      withRelayClientTracing,
    ),
    registerLiveActivity: Effect.fnUntraced(
      function* (input) {
        return yield* mobileRegistrationRequest(
          {
            clerkToken: input.clerkToken,
            target: dpopProofTargets.registerLiveActivity(),
          },
          (authorization) =>
            client.mobile
              .registerLiveActivity({
                headers: dpopHeaders(authorization),
                payload: input.payload,
              })
              .pipe(
                Effect.mapError(relayRequestError("register relay live activity")),
                timeoutRelayRequest("Relay Live Activity registration"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.registerLiveActivity"),
      withRelayClientTracing,
    ),
    resetTokenCache: Effect.suspend(() => {
      const tokens: typeof cache.tokens = [];
      cache = { generation: cache.generation + 1, tokens };
      lastEnrollments.clear();
      const clear = Effect.suspend(() => {
        storedTokens = tokens;
        return options.accessTokenStore?.clear ?? Effect.void;
      });
      // A token from after the reset can have been saved before the lock was free.
      return storeLock.withPermits(1)(clear).pipe(Effect.andThen(saveTokens));
    }).pipe(Effect.withSpan("clientRuntime.managedRelay.resetTokenCache"), withRelayClientTracing),
  });
});

export const layer = (options: ManagedRelayClientLayerOptions) =>
  Layer.effect(ManagedRelayClient, make(options));
