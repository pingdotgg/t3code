import {
  RelayAccessTokenType,
  RelayApi,
  type RelayClientEnvironmentRecord,
  type RelayClientDeviceRecord,
  RelayConnectEnvironmentEndpoint,
  RelayConnectGrantEndpoint,
  type RelayDeviceRegistrationRequest,
  RelayDpopAccessTokenScope,
  RelayDpopTokenExchangeGrantType,
  type RelayEnvironmentConnectGrantResponse,
  type RelayEnvironmentConnectRequest,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentLinkChallengeRequest,
  type RelayEnvironmentLinkChallengeResponse,
  type RelayEnvironmentLinkRequest,
  type RelayEnvironmentLinkResponse,
  type RelayEnvironmentStatusResponse,
  RelayExchangeDpopAccessTokenEndpoint,
  RelayGetEnvironmentStatusEndpoint,
  RelayJwtSubjectTokenType,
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
  RelayVerifyConnectGrantEndpoint,
  type RelayVerifyConnectGrantRequest,
  type RelayHostRequest,
  type RelayHostRequestId,
} from "@t3tools/contracts/relay";
import { encodeOAuthScope, oauthScopeSetEquals } from "@t3tools/shared/oauthScope";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpMethod from "effect/http/HttpMethod";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { msg } from "gt-i18n";
import { NETWORK_BLOCKING_HINT, RELAY_TIMEOUT_HINT } from "../errors/network.ts";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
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
  "turn off relay environment tunnel",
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
  "Relay environment tunnel change",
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
  "Relay environment tunnel change": msg("Turning off the tunnel timed out."),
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
  "turn off relay environment tunnel": {
    failed: msg("Could not turn off the tunnel."),
    failedWithDetail: msg("Could not turn off the tunnel:"),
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

export interface ManagedRelayAccessTokenCacheEntry {
  readonly accountId: string;
  readonly clientId: RelayPublicClientId;
  readonly relayUrl: string;
  readonly thumbprint: string;
  readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
  readonly accessToken: string;
  readonly expiresAtMillis: number;
}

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
  readonly accessTokenStore?: ManagedRelayAccessTokenStore;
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
    /** `ok` is false when the machine would become unreachable: its T3 Code needs a tunnel. */
    readonly turnOffEnvironmentTunnel: (input: {
      readonly clerkToken: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
    /** A token that lets `to` take over the tunnel, if there is one. `ok` is as for turning it off. */
    readonly handOverEnvironmentTunnel: (input: {
      readonly clerkToken: string;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly to: RelayClientEnvironmentRecord["environmentId"];
    }) => Effect.Effect<
      { readonly ok: boolean; readonly handover?: string | undefined },
      ManagedRelayClientError
    >;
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
    }) => Effect.Effect<RelayEnvironmentConnectResponse, ManagedRelayClientError>;
    /** A signed request to deliver to the environment itself, for signing in without its tunnel. */
    readonly createConnectGrant: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly deviceId?: string;
    }) => Effect.Effect<RelayEnvironmentConnectGrantResponse, ManagedRelayClientError>;
    /** Fails unless the linked environment signed `answer`. */
    readonly verifyConnectGrant: (input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly environmentId: RelayClientEnvironmentRecord["environmentId"];
      readonly answer: RelayVerifyConnectGrantRequest;
    }) => Effect.Effect<RelayOkResponse, ManagedRelayClientError>;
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
    readonly getAgentActivitySnapshot: (input: {
      readonly clerkToken: string;
    }) => Effect.Effect<RelayAgentActivitySnapshotResponse, ManagedRelayClientError>;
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

function isRejectedDpopAccessToken(error: ManagedRelayClientError): boolean {
  return (
    error._tag === "ManagedRelayRequestFailedError" &&
    error.relayError?._tag === "RelayAuthInvalidError" &&
    error.relayError.reason === "invalid_bearer"
  );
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
    turnOffEnvironmentTunnel: unavailable("clientRuntime.managedRelay.turnOffEnvironmentTunnel"),
    handOverEnvironmentTunnel: unavailable("clientRuntime.managedRelay.handOverEnvironmentTunnel"),
    getT3ChatLink: unavailable("clientRuntime.managedRelay.getT3ChatLink"),
    listHostRequests: unavailable("clientRuntime.managedRelay.listHostRequests"),
    approveHostRequest: unavailable("clientRuntime.managedRelay.approveHostRequest"),
    rejectHostRequest: unavailable("clientRuntime.managedRelay.rejectHostRequest"),
    createT3ChatLinkRequest: unavailable("clientRuntime.managedRelay.createT3ChatLinkRequest"),
    unlinkT3Chat: unavailable("clientRuntime.managedRelay.unlinkT3Chat"),
    getEnvironmentStatus: unavailable("clientRuntime.managedRelay.getEnvironmentStatus"),
    connectEnvironment: unavailable("clientRuntime.managedRelay.connectEnvironment"),
    createConnectGrant: unavailable("clientRuntime.managedRelay.createConnectGrant"),
    verifyConnectGrant: unavailable("clientRuntime.managedRelay.verifyConnectGrant"),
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
  const initialTokens = options.accessTokenStore ? yield* options.accessTokenStore.load : [];
  const cachedTokens = yield* SynchronizedRef.make<{
    readonly generation: number;
    readonly tokens: ReadonlyArray<ManagedRelayAccessTokenCacheEntry>;
  }>({
    generation: 0,
    tokens: initialTokens.filter((token) => token.clientId === options.clientId),
  });
  // Keep lookups off the unlocked cache path while a reset is waiting on or clearing the store.
  let resetsInFlight = 0;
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
    createConnectGrant: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayConnectGrantEndpoint.method,
      url: urlBuilder.dpopClient.createConnectGrant({ params: { environmentId } }),
    }),
    verifyConnectGrant: (
      environmentId: RelayClientEnvironmentRecord["environmentId"],
    ): DpopProofTarget => ({
      method: RelayVerifyConnectGrantEndpoint.method,
      url: urlBuilder.dpopClient.verifyConnectGrant({ params: { environmentId } }),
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
      url: urlBuilder.mobile.getAgentActivitySnapshot(),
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
      if (Option.isNone(accountId)) {
        yield* Effect.annotateCurrentSpan({
          "relay.token_cache.result": "bypass",
          "relay.token_cache.bypass_reason": "invalid_subject_token",
        });
        const response = yield* exchangeAccessToken(input);
        return {
          accountId: "",
          clientId: options.clientId,
          relayUrl,
          thumbprint: input.thumbprint,
          scopes: input.scopes,
          accessToken: response.access_token,
          expiresAtMillis: nowMillis + response.expires_in * 1_000,
        } satisfies ManagedRelayAccessTokenCacheEntry;
      }
      const match = {
        accountId: accountId.value,
        clientId: options.clientId,
        relayUrl,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        nowMillis,
      };
      const snapshot = yield* SynchronizedRef.get(cachedTokens);
      const cached =
        resetsInFlight === 0 && snapshot.generation === input.startGeneration
          ? snapshot.tokens.find((token) => tokenMatches(token, match))
          : undefined;
      if (cached) {
        yield* Effect.annotateCurrentSpan({
          "relay.token_cache.result": "hit",
        });
        return cached;
      }
      const result = yield* SynchronizedRef.modifyEffect(cachedTokens, (state) =>
        Effect.gen(function* () {
          if (state.generation !== input.startGeneration) {
            return [Option.none<ManagedRelayAccessTokenCacheEntry>(), state] as const;
          }
          const lookupMillis = yield* Clock.currentTimeMillis;
          const activeTokens = state.tokens.filter(
            (token) => token.expiresAtMillis > lookupMillis + 5_000,
          );
          const cached = activeTokens.find((token) =>
            tokenMatches(token, { ...match, nowMillis: lookupMillis }),
          );
          if (cached) {
            yield* Effect.annotateCurrentSpan({
              "relay.token_cache.result": "hit",
            });
            return [Option.some(cached), { ...state, tokens: activeTokens }] as const;
          }
          yield* Effect.annotateCurrentSpan({
            "relay.token_cache.result": "miss",
          });
          const response = yield* exchangeAccessToken(input);
          const next: ManagedRelayAccessTokenCacheEntry = {
            accountId: accountId.value,
            clientId: options.clientId,
            relayUrl,
            thumbprint: input.thumbprint,
            scopes: input.scopes,
            accessToken: response.access_token,
            expiresAtMillis: lookupMillis + response.expires_in * 1_000,
          };
          const nextTokens = [...activeTokens, next];
          if (options.accessTokenStore) {
            yield* options.accessTokenStore.save(nextTokens);
          }
          return [Option.some(next), { ...state, tokens: nextTokens }] as const;
        }),
      ).pipe(Effect.withSpan("clientRuntime.managedRelay.tokenCacheCriticalSection"));
      if (Option.isSome(result)) {
        return result.value;
      }
      yield* Effect.annotateCurrentSpan({
        "relay.token_cache.result": "bypass",
        "relay.token_cache.bypass_reason": "reset_during_obtain",
      });
      const response = yield* exchangeAccessToken(input);
      return {
        accountId: accountId.value,
        clientId: options.clientId,
        relayUrl,
        thumbprint: input.thumbprint,
        scopes: input.scopes,
        accessToken: response.access_token,
        expiresAtMillis: nowMillis + response.expires_in * 1_000,
      } satisfies ManagedRelayAccessTokenCacheEntry;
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
      return yield* SynchronizedRef.modifyEffect(cachedTokens, (state) => {
        if (state.generation !== startGeneration) return Effect.succeed([false, state] as const);
        const nextTokens = state.tokens.filter((token) => token.accessToken !== accessToken);
        if (nextTokens.length === state.tokens.length) {
          return Effect.succeed([false, state] as const);
        }
        return (
          options.accessTokenStore ? options.accessTokenStore.save(nextTokens) : Effect.void
        ).pipe(Effect.as([true, { ...state, tokens: nextTokens }] as const));
      });
    },
  );

  const runDpopRequest = <A>(
    input: {
      readonly clerkToken: string;
      readonly scopes: ReadonlyArray<RelayDpopAccessTokenScope>;
      readonly target: DpopProofTarget;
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
    return SynchronizedRef.get(cachedTokens).pipe(
      Effect.flatMap(({ generation }) => attempt(generation, true)),
    );
  };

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
        const request = { headers: bearerHeaders(input.clerkToken) };
        return yield* client.client.listEnvironmentsV2(request).pipe(
          Effect.map((response) => response.environments),
          // A relay from before machines could go without a tunnel, such as one rolled back.
          Effect.catchIf(
            (cause) => HttpClientError.isHttpClientError(cause) && cause.response?.status === 404,
            () =>
              client.client.listEnvironments(request).pipe(
                Effect.map((response) =>
                  response.environments.map((environment) => ({
                    ...environment,
                    directAccess: false,
                    tunnelActive: environment.endpoint.providerKind === "cloudflare_tunnel",
                    routes: [],
                  })),
                ),
              ),
          ),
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
    turnOffEnvironmentTunnel: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .turnOffEnvironmentTunnel({
            headers: bearerHeaders(input.clerkToken),
            params: { environmentId: input.environmentId },
          })
          .pipe(
            Effect.mapError(relayRequestError("turn off relay environment tunnel")),
            timeoutRelayRequest("Relay environment tunnel change"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.turnOffEnvironmentTunnel"),
      withRelayClientTracing,
    ),
    handOverEnvironmentTunnel: Effect.fnUntraced(
      function* (input) {
        return yield* client.client
          .handOverEnvironmentTunnel({
            headers: bearerHeaders(input.clerkToken),
            params: { environmentId: input.environmentId },
            payload: { to: input.to },
          })
          .pipe(
            Effect.mapError(relayRequestError("turn off relay environment tunnel")),
            timeoutRelayRequest("Relay environment tunnel change"),
          );
      },
      Effect.withSpan("clientRuntime.managedRelay.handOverEnvironmentTunnel"),
      withRelayClientTracing,
    ),
    createConnectGrant: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "environment.id": input.environmentId });
        return yield* runDpopRequest(
          {
            clerkToken: input.clerkToken,
            scopes: input.scopes,
            target: dpopProofTargets.createConnectGrant(input.environmentId),
          },
          (authorization) =>
            client.dpopClient
              .createConnectGrant({
                headers: dpopHeaders(authorization),
                params: { environmentId: input.environmentId },
                payload: {
                  ...(input.deviceId ? { deviceId: input.deviceId } : {}),
                  clientProofKeyThumbprint: authorization.thumbprint,
                },
              })
              .pipe(
                Effect.mapError(relayRequestError("connect relay environment")),
                timeoutRelayRequest("Relay environment connection"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.createConnectGrant"),
      withRelayClientTracing,
    ),
    verifyConnectGrant: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "environment.id": input.environmentId });
        return yield* runDpopRequest(
          {
            clerkToken: input.clerkToken,
            scopes: input.scopes,
            target: dpopProofTargets.verifyConnectGrant(input.environmentId),
          },
          (authorization) =>
            client.dpopClient
              .verifyConnectGrant({
                headers: dpopHeaders(authorization),
                params: { environmentId: input.environmentId },
                payload: input.answer,
              })
              .pipe(
                Effect.mapError(relayRequestError("connect relay environment")),
                timeoutRelayRequest("Relay environment connection"),
              ),
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.verifyConnectGrant"),
      withRelayClientTracing,
    ),
    connectEnvironment: Effect.fnUntraced(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "environment.id": input.environmentId,
        });
        return yield* runDpopRequest(
          {
            clerkToken: input.clerkToken,
            scopes: input.scopes,
            target: dpopProofTargets.connectEnvironment(input.environmentId),
          },
          (authorization) => {
            const payload: RelayEnvironmentConnectRequest = {
              ...(input.deviceId ? { deviceId: input.deviceId } : {}),
              clientKeyThumbprint: authorization.thumbprint,
            };
            return client.dpopClient
              .connectEnvironment({
                headers: dpopHeaders(authorization),
                params: { environmentId: input.environmentId },
                payload,
              })
              .pipe(
                Effect.mapError(relayRequestError("connect relay environment")),
                timeoutRelayRequest("Relay environment connection"),
              );
          },
        );
      },
      Effect.withSpan("clientRuntime.managedRelay.connectEnvironment"),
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
    resetTokenCache: Effect.acquireUseRelease(
      Effect.sync(() => {
        resetsInFlight += 1;
      }),
      () =>
        SynchronizedRef.updateEffect(cachedTokens, (state) =>
          (options.accessTokenStore ? options.accessTokenStore.clear : Effect.void).pipe(
            Effect.as({ generation: state.generation + 1, tokens: [] }),
          ),
        ),
      () =>
        Effect.sync(() => {
          resetsInFlight -= 1;
        }),
    ).pipe(Effect.withSpan("clientRuntime.managedRelay.resetTokenCache"), withRelayClientTracing),
  });
});

export const layer = (options: ManagedRelayClientLayerOptions) =>
  Layer.effect(ManagedRelayClient, make(options));
