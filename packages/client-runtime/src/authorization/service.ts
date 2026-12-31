import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  AuthAccessTokenType,
  connectDeviceVerificationCode,
  type AuthWebSocketTicketResult,
} from "@t3tools/contracts/auth";
import { type ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  buildRemoteDpopWebSocketConnectionUrl,
  directWebSocketUrl,
  exchangeRemoteDpopAccessToken,
  type RemoteEnvironmentAuthError,
  resolveDirectBearerWebSocketConnection,
  resolveDirectDpopWebSocketConnection,
  resolveRemoteDpopWebSocketConnectionUrl,
  resolveRemoteWebSocketConnectionUrl,
} from "./remote.ts";
import {
  credentialMissingError,
  environmentMismatchError,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "../connection/errors.ts";
import { DpopConnectionCredential } from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type DirectDpopConnection,
} from "../connection/model.ts";
import { isNearbyAddress } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import {
  DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

/**
 * Both ways to go on from one checked address and DPoP token, where the socket can set headers.
 * Neither has started: whoever opens the socket decides when, and may run both.
 */
export interface HeadersOrTicket<A> {
  readonly withHeaders: Effect.Effect<A, ConnectionAttemptError>;
  /** Everything a client without headers does from here on. */
  readonly withTicket: Effect.Effect<A, ConnectionAttemptError>;
}

export type AuthorizedSocket =
  | AuthorizedRemoteEnvironment
  | HeadersOrTicket<AuthorizedRemoteEnvironment>;

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Authenticate the WebSocket upgrade with headers instead of a ticket, on direct addresses.
   * Needs a `Socket.WebSocketConstructor` that accepts `{ headers }`. `"dpop"` leaves Bearer
   * tokens on tickets: only a DPoP upgrade has a ticket ready in case it does not open.
   */
  readonly directWebSocketHeaders?: boolean | "dpop";
}

export interface AuthorizedRemoteHttpEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly httpAuthorization: Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * The access token is not bound to an origin, and each proof is minted
       * for the URL it signs, so a token from the relay also works on the
       * environment's LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    }) => Effect.Effect<AuthorizedSocket, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly connectionId: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
    }) => Effect.Effect<AuthorizedSocket, ConnectionAttemptError>;
    readonly authorizeDirectDpopHttp: (
      connection: DirectDpopConnection,
      rejectedAccessToken?: string,
    ) => Effect.Effect<
      Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>,
      ConnectionAttemptError
    >;
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly rejectedAccessToken?: string;
      readonly directHttpBaseUrl?: string;
    }) => Effect.Effect<AuthorizedRemoteHttpEnvironment, ConnectionAttemptError>;
    /**
     * Lets the next direct authorization of this address skip its own descriptor
     * read. Kept only where the address reaches the same machine on every network.
     */
    readonly rememberCheckedDescriptor: (
      httpBaseUrl: string,
      descriptor: Option.Option<ExecutionEnvironmentDescriptor>,
      keepsItsHost: boolean,
    ) => Effect.Effect<void>;
    /**
     * Renews a live socket's token before it expires, so the server moves the
     * socket to the new session instead of closing it. Runs until interrupted.
     */
    readonly renewDpopBeforeExpiry: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly expiresAtEpochMs: number;
      /** A learned route still needs cloud bootstrap, unlike a directly paired connection. */
      readonly directHttpBaseUrl?: string;
      readonly directConnection?: DirectDpopConnection;
    }) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const CACHED_ENDPOINT_SOCKET_TIMEOUT_MS = 3_000;
const DPOP_AUTHORIZATION_TIMEOUT_MS = 30_000;
// Then the host is asked as well, and the first of the two to let the device in wins. Early enough
// for the host to answer within DPOP_AUTHORIZATION_TIMEOUT_MS, also while other hosts' hung requests
// hold up this one's.
const RELAY_PATIENCE_MS = 15_000;
const CLOUD_SESSION_LOAD_GRACE_NANOS = 30_000_000_000n;
const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// Monotonic age cap bounds in-memory retention when the client clock lags behind the server's
// 5-minute ticket TTL; `expiresAt <= now` also filters already-expired or post-suspend tickets.
const BUNDLED_WEBSOCKET_TICKET_MAX_AGE_NANOS = 60_000_000_000n;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_DESCRIPTOR_TIMEOUT_MS = 3_000;

/** A token with the descriptor its mint read. A cached token has none. */
type RelayAnswer = "approved" | ManagedRelay.ManagedRelayClientError;

type TakeBundledWebSocketTicket = () => Effect.Effect<
  Option.Option<AuthWebSocketTicketResult["ticket"]>
>;

interface IssuedDpopToken {
  readonly token: TokenStore.RemoteDpopAccessToken;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /** Set when the host renewed this saved token, because the relay was out. */
  readonly renewedFrom?: TokenStore.RemoteDpopAccessToken;
  /** Single-use in-memory RPC ticket returned with a fresh `/oauth/token` exchange. */
  readonly takeWebSocketTicket?: TakeBundledWebSocketTicket;
}

interface DirectDpopTokenResult {
  readonly credential: DpopConnectionCredential;
  readonly takeWebSocketTicket?: TakeBundledWebSocketTicket;
}

const bundleWebSocketTicket = (
  ticket: AuthWebSocketTicketResult | undefined,
  receivedAtNanos: bigint,
): TakeBundledWebSocketTicket | undefined => {
  if (ticket === undefined) return undefined;
  let available: AuthWebSocketTicketResult | undefined = ticket;
  return Effect.fnUntraced(function* () {
    const next = available;
    available = undefined;
    if (next === undefined) return Option.none();
    const elapsedNanos = (yield* Clock.monotonicTimeNanos) - receivedAtNanos;
    if (elapsedNanos < 0n || elapsedNanos >= BUNDLED_WEBSOCKET_TICKET_MAX_AGE_NANOS) {
      return Option.none();
    }
    const now = yield* Clock.currentTimeMillis;
    if (DateTime.toEpochMillis(next.expiresAt) <= now) {
      return Option.none();
    }
    return Option.some(next.ticket);
  });
};

const pendingTokenKey = (environmentId: EnvironmentId, directHttpBaseUrl: string | undefined) =>
  JSON.stringify([environmentId, directHttpBaseUrl ?? null]);

function mapDpopSocketError(
  error: RemoteEnvironmentAuthError | ConnectionAttemptError,
  connectionMethod: "relay" | "direct",
) {
  return error._tag === "ConnectionTransientError" || error._tag === "ConnectionBlockedError"
    ? error
    : mapRemoteDpopEnvironmentError(error, connectionMethod);
}

/** The host never judged the token: no answer came, or only the tunnel's own error page. */
const isUndelivered = (error: RemoteEnvironmentAuthError | ConnectionAttemptError) =>
  error._tag === "RemoteEnvironmentAuthTimeoutError" ||
  error._tag === "RemoteEnvironmentAuthFetchError" ||
  (error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" && error.status >= 500);

function approvalPendingError(
  hostLabel: string,
  thumbprint: string,
  traceId: string,
  via: "relay" | "direct",
) {
  const verificationCode = connectDeviceVerificationCode(thumbprint);
  return new ConnectionTransientError({
    reason: "approval-pending",
    ...translatableDetail(
      msg`Approve this device on ${{ host: hostLabel }}. It shows code ${{ verificationCode }}.`,
    ),
    verificationCode,
    traceId,
    hop: "server",
    via,
    failureCause: "approval_pending",
  });
}

const fetchDescriptor = Effect.fn("clientRuntime.connection.remote.fetchDescriptor")(function* (
  httpBaseUrl: string,
  connectionMethod: ClientConnectionMethod,
  timeoutMs?: number,
) {
  return yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }).pipe(Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)));
});

const makeWithOptions = Effect.fn("RemoteEnvironmentAuthorization.make")(function* (
  options: RemoteEnvironmentAuthorizationOptions = {},
) {
  const serviceScope = yield* Scope.Scope;
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const cloudSession = yield* ClientCapabilities.CloudSession;
  const deviceIdentity = yield* ClientCapabilities.RelayDeviceIdentity;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const tokenStore = yield* TokenStore.RemoteDpopAccessTokenStore;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const httpClient = yield* HttpClient.HttpClient;
  const tokenLock = yield* Semaphore.make(1);
  const startedAt = yield* Clock.monotonicTimeNanos;
  const directTokenLocks = yield* KeyedLock.make<string>();
  let tokenCacheVersion = 0;
  const tokenCacheVersions = new Map<EnvironmentId, number>();
  const tokenOwners = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly identity: ClientCapabilities.CloudSessionIdentity }
  >();
  // Saved tokens that hosts issued, not the relay.
  const hostIssuedTokens = new Map<EnvironmentId, string>();
  // An unreachable relay must not hold up a mint on a learned direct route.
  const pendingTokens = new Map<
    string,
    {
      readonly id: object;
      readonly identity: ClientCapabilities.CloudSessionIdentity;
      readonly thumbprint: string;
      readonly issued: Effect.Effect<IssuedDpopToken, ConnectionAttemptError>;
    }
  >();

  // A route or host check hands its descriptor to the connect it leads to, once,
  // so the connect skips a round trip. Only over HTTPS or loopback: any other
  // plain http address can belong to another machine after a network change.
  const checkedDescriptors = new Map<
    string,
    { readonly descriptor: ExecutionEnvironmentDescriptor; readonly at: bigint }
  >();

  /**
   * A saved LAN address can belong to another machine on a different network.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) {
      const checked = checkedDescriptors.get(input.httpBaseUrl);
      checkedDescriptors.delete(input.httpBaseUrl);
      // A remembered mismatch still reads again, so a host that answers for the
      // right environment a moment later is not blocked.
      const descriptor =
        checked !== undefined &&
        checked.descriptor.environmentId === input.expectedEnvironmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
          ? checked.descriptor
          : yield* fetchDescriptor(
              input.httpBaseUrl,
              input.connectionMethod,
              // An SSH forward listens on loopback but reaches a remote host.
              input.connectionMethod === "direct" && isNearbyAddress(input.httpBaseUrl)
                ? NEARBY_DESCRIPTOR_TIMEOUT_MS
                : undefined,
            ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: descriptor.environmentId,
        });
      }
      return descriptor;
    },
  );

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(
    function* (input: {
      readonly expectedEnvironmentId: Parameters<
        RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]
      >[0]["expectedEnvironmentId"];
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) {
      const descriptor = yield* verifyDirectEndpoint(input);
      const socket =
        options.directWebSocketHeaders === true
          ? yield* resolveDirectBearerWebSocketConnection({
              wsBaseUrl: input.wsBaseUrl,
              bearerToken: input.bearerToken,
              clientMetadata: presentation.metadata,
              connectionMethod: input.connectionMethod,
            })
          : {
              socketUrl: yield* resolveRemoteWebSocketConnectionUrl({
                wsBaseUrl: input.wsBaseUrl,
                httpBaseUrl: input.httpBaseUrl,
                bearerToken: input.bearerToken,
                clientMetadata: presentation.metadata,
                connectionMethod: input.connectionMethod,
              }).pipe(
                Effect.mapError(mapRemoteEnvironmentError),
                Effect.provideService(HttpClient.HttpClient, httpClient),
              ),
            };
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        ...socket,
        descriptor,
        httpAuthorization: {
          _tag: "Bearer" as const,
          token: input.bearerToken,
        },
      };
    },
  );

  const proofError = (detail: string) => () =>
    new ConnectionBlockedError({ reason: "configuration", ...translatableDetail(detail) });

  const createSocketProof = (proof: Parameters<typeof signer.createProof>[0]) =>
    signer
      .createProof(proof)
      .pipe(
        Effect.mapError(proofError(msg("Could not create the websocket authorization proof."))),
      );

  const createDpopSocketUrl = Effect.fn("clientRuntime.connection.remote.createDpopSocketUrl")(
    function* (input: {
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly accessToken: string;
      readonly connectionMethod: "relay" | "direct";
      readonly timeoutMs?: number;
      readonly takeWebSocketTicket?: TakeBundledWebSocketTicket;
    }) {
      const bundledTicket =
        input.takeWebSocketTicket === undefined
          ? Option.none()
          : yield* input.takeWebSocketTicket();
      if (Option.isSome(bundledTicket)) {
        return yield* buildRemoteDpopWebSocketConnectionUrl({
          wsBaseUrl: input.wsBaseUrl,
          ticket: bundledTicket.value,
          createProof: createSocketProof,
          clientMetadata: presentation.metadata,
          connectionMethod: input.connectionMethod,
        });
      }
      return yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: input.wsBaseUrl,
        httpBaseUrl: input.httpBaseUrl,
        accessToken: input.accessToken,
        createProof: createSocketProof,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const sessionChanged = () =>
    new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(
        msg("Your cloud sign-in changed. Sign in again to authorize the environment."),
      ),
    });

  // A missing identity before the attempt captures one means the cloud session
  // has not loaded, not a sign-out, so both errors stay transient and retry.
  // Only a captured identity that goes away or changes is evidence of one.
  const sessionPending = () =>
    new ConnectionTransientError({
      reason: "session-pending",
      ...translatableDetail(msg("Waiting for the T3 Connect sign-in to load.")),
    });

  const approvalWithdrawn = () =>
    new ConnectionTransientError({
      reason: "remote-unavailable",
      ...translatableDetail(msg("Timed out renewing the environment credential.")),
    });

  const signInMissing = () =>
    new ConnectionTransientError({
      reason: "session-pending",
      hop: "device",
      failureCause: "sign_in_missing",
      ...translatableDetail(msg("The T3 Connect sign-in did not load.")),
    });

  const assertSession = Effect.fnUntraced(function* (
    identity: ClientCapabilities.CloudSessionIdentity,
  ) {
    const current = yield* cloudSession.identity;
    if (Option.isNone(current) || current.value !== identity) {
      return yield* sessionChanged();
    }
  });

  // Called under tokenLock so a late rejection cannot remove a newer credential.
  const removeRejectedToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    accessToken: string,
  ) {
    const cached = yield* tokenStore.get(environmentId);
    if (Option.isSome(cached) && cached.value.accessToken === accessToken) {
      yield* tokenStore.remove(environmentId);
      tokenOwners.delete(environmentId);
      tokenCacheVersions.set(environmentId, ++tokenCacheVersion);
    }
  });

  // A token the host turned down is never used again. It stays saved as expired,
  // because during a relay outage it is what this device renews with.
  const expireRejectedToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    accessToken: string,
  ) {
    const cached = yield* tokenStore.get(environmentId);
    if (
      Option.isSome(cached) &&
      cached.value.accessToken === accessToken &&
      cached.value.expiresAtEpochMs > 0
    ) {
      yield* tokenStore.put(
        new TokenStore.RemoteDpopAccessToken({ ...cached.value, expiresAtEpochMs: 0 }),
      );
      tokenOwners.delete(environmentId);
      tokenCacheVersions.set(environmentId, ++tokenCacheVersion);
    }
  });

  // The host refused nothing, so direct addresses go on with the saved token. T3 Connect asks the
  // relay for a new one, which can name another tunnel.
  const markTunnelFailed = (token: TokenStore.RemoteDpopAccessToken) =>
    tokenLock.withPermits(1)(
      tokenStore.markTunnelFailed(token.environmentId, token.endpoint.httpBaseUrl),
    );

  const obtainBootstrap = Effect.fn("relay.connection.bootstrap.obtain")(function* (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
    onRelayAnswer: (answer: RelayAnswer) => Effect.Effect<void>,
  ) {
    yield* assertSession(identity);
    const clerkToken = yield* cloudSession.clerkToken.pipe(
      // The sign-in service failed here, before any request reached the host.
      Effect.mapError((error) =>
        error._tag === "ConnectionTransientError"
          ? new ConnectionTransientError({ ...error, hop: "relay" })
          : error,
      ),
      Effect.withSpan("relay.connection.cloudSessionToken.resolve"),
    );
    const deviceId = yield* deviceIdentity.deviceId.pipe(
      Effect.withSpan("relay.connection.deviceIdentity.resolve"),
    );
    yield* assertSession(identity);
    const connected = yield* relay
      .connectEnvironment({
        clerkToken,
        scopes: [RelayEnvironmentConnectScope],
        environmentId,
        ...(Option.isSome(deviceId) ? { deviceId: deviceId.value } : {}),
      })
      .pipe(
        Effect.tapError(onRelayAnswer),
        Effect.tap(() => onRelayAnswer("approved")),
        Effect.mapError(mapManagedRelayError),
      );
    if (connected.environmentId !== environmentId) {
      return yield* environmentMismatchError({
        expected: environmentId,
        actual: connected.environmentId,
      });
    }
    yield* assertSession(identity);
    return connected;
  });

  const exchangeDpopToken = Effect.fn("clientRuntime.connection.remote.exchangeDpopToken")(
    function* (
      environmentId: EnvironmentId,
      thumbprint: string,
      identity: ClientCapabilities.CloudSessionIdentity,
      directHttpBaseUrl: string | undefined,
      includeRpcWebSocketTicket: boolean,
      onRelayAnswer: (answer: RelayAnswer) => Effect.Effect<void>,
    ) {
      const bootstrap = yield* obtainBootstrap(environmentId, identity, onRelayAnswer);
      // A LAN address can change hosts during the cloud call. Check it again before signing.
      const httpBaseUrl = directHttpBaseUrl ?? bootstrap.endpoint.httpBaseUrl;
      const connectionMethod = directHttpBaseUrl === undefined ? "relay" : "direct";
      const descriptor = yield* fetchDescriptor(httpBaseUrl, connectionMethod).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.withSpan("environment.authorization.descriptor"),
      );
      if (descriptor.environmentId !== environmentId) {
        return yield* environmentMismatchError({
          expected: environmentId,
          actual: descriptor.environmentId,
        });
      }
      const bootstrapProof = yield* signer
        .createProof({
          method: "POST",
          url: environmentEndpointUrl(httpBaseUrl, "/oauth/token"),
        })
        .pipe(
          Effect.mapError(
            () =>
              new ConnectionBlockedError({
                reason: "configuration",
                ...translatableDetail(msg("Could not create the environment authorization proof.")),
              }),
          ),
        );
      const signIn =
        descriptor.capabilities.connectSessionRenewal === true
          ? yield* cloudSession.signIn ?? Effect.succeedNone
          : Option.none();
      yield* assertSession(identity);
      const access = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl,
        credential: bootstrap.credential,
        dpopProof: bootstrapProof,
        clientMetadata: presentation.metadata,
        ...(Option.isSome(signIn) ? { accountSession: signIn.value.id } : {}),
        ...(includeRpcWebSocketTicket ? { websocketTicketUse: "rpc" as const } : {}),
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "EnvironmentConnectApprovalPendingError"
            ? approvalPendingError(descriptor.label, thumbprint, error.traceId, connectionMethod)
            : mapRemoteDpopEnvironmentError(error, connectionMethod),
        ),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.withSpan("environment.authorization.accessToken.exchange"),
      );
      const issuedAt = yield* Clock.currentTimeMillis;
      const takeWebSocketTicket = bundleWebSocketTicket(
        access.websocket_ticket,
        yield* Clock.monotonicTimeNanos,
      );
      const token = new TokenStore.RemoteDpopAccessToken({
        environmentId: descriptor.environmentId,
        accountId: identity.accountId,
        label: descriptor.label,
        endpoint: bootstrap.endpoint,
        accessToken: access.access_token,
        expiresAtEpochMs: issuedAt + access.expires_in * 1_000,
        dpopThumbprint: thumbprint,
      });
      return {
        token,
        descriptor,
        ...(takeWebSocketTicket === undefined ? {} : { takeWebSocketTicket }),
      } satisfies IssuedDpopToken;
    },
  );

  /**
   * Asks the host for a new token while the relay is out. Only over its tunnel, also for a direct
   * route: the tunnel is always HTTPS, and it is how the host knows it still belongs to the account.
   * None when the host doesn't let the device in.
   */
  const renewAtHost = Effect.fn("clientRuntime.connection.remote.renewAtHost")(
    function* (
      approved: TokenStore.RemoteDpopAccessToken,
      identity: ClientCapabilities.CloudSessionIdentity,
      directHttpBaseUrl: string | undefined,
      includeRpcWebSocketTicket: boolean,
    ) {
      const { httpBaseUrl } = approved.endpoint;
      const signIn = yield* cloudSession.signIn ?? Effect.succeedNone;
      if (Option.isNone(signIn) || !httpBaseUrl.startsWith("https://")) return Option.none();
      const descriptor = yield* fetchDescriptor(httpBaseUrl, "relay").pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      );
      if (
        descriptor.environmentId !== approved.environmentId ||
        descriptor.capabilities.connectSessionRenewal !== true
      ) {
        return Option.none();
      }
      const accountToken = yield* signIn.value.proveLive;
      if (Option.isNone(accountToken)) return Option.none();
      const dpopProof = yield* signer.createProof({
        method: "POST",
        url: environmentEndpointUrl(httpBaseUrl, "/oauth/token"),
      });
      yield* assertSession(identity);
      const access = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl,
        credential: approved.accessToken,
        credentialType: AuthAccessTokenType,
        accountToken: accountToken.value,
        dpopProof,
        clientMetadata: presentation.metadata,
        ...(includeRpcWebSocketTicket ? { websocketTicketUse: "rpc" as const } : {}),
      });
      const takeWebSocketTicket = bundleWebSocketTicket(
        access.websocket_ticket,
        yield* Clock.monotonicTimeNanos,
      );
      const token = new TokenStore.RemoteDpopAccessToken({
        ...approved,
        label: descriptor.label,
        accessToken: access.access_token,
        expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
        tunnelFailed: false,
      });
      return Option.some<IssuedDpopToken>({
        token,
        renewedFrom: approved,
        // A direct route checks its own address.
        ...(directHttpBaseUrl === undefined ? { descriptor } : {}),
        ...(takeWebSocketTicket === undefined ? {} : { takeWebSocketTicket }),
      });
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
    // The relay's outage is what the user can wait out, so that is what gets reported.
    Effect.orElseSucceed(Option.none<IssuedDpopToken>),
  );

  /** A token from the relay, or from the host if the relay gives no answer. */
  const issueDpopToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    thumbprint: string,
    identity: ClientCapabilities.CloudSessionIdentity,
    directHttpBaseUrl: string | undefined,
    approved: Option.Option<TokenStore.RemoteDpopAccessToken>,
    includeRpcWebSocketTicket: boolean,
  ): Effect.fn.Return<IssuedDpopToken, ConnectionAttemptError, Scope.Scope> {
    const relayAnswer = yield* Ref.make<RelayAnswer | undefined>(undefined);
    const fromRelay = exchangeDpopToken(
      environmentId,
      thumbprint,
      identity,
      directHttpBaseUrl,
      includeRpcWebSocketTicket,
      (answer) => Ref.set(relayAnswer, answer),
    );
    if (Option.isNone(approved)) return yield* fromRelay;
    const renew = Effect.gen(function* () {
      const saved = yield* tokenLock.withPermits(1)(tokenStore.get(environmentId));
      // Gone when the relay refused on another route meanwhile.
      const isApproved = Option.exists(
        saved,
        (token) => token.accessToken === approved.value.accessToken,
      );
      if (!isApproved) return Option.none<IssuedDpopToken>();
      return yield* renewAtHost(
        approved.value,
        identity,
        directHttpBaseUrl,
        includeRpcWebSocketTicket,
      );
    }).pipe(Effect.orElseSucceed(Option.none<IssuedDpopToken>));
    const relay = yield* Effect.forkScoped(fromRelay);

    let renewal: Fiber.Fiber<Option.Option<IssuedDpopToken>> | undefined;
    const settled = yield* Fiber.await(relay).pipe(Effect.timeoutOption(RELAY_PATIENCE_MS));
    // Once the relay has approved, the rest is up to the host, however long it takes.
    if (Option.isNone(settled) && (yield* Ref.get(relayAnswer)) !== "approved") {
      renewal = yield* Effect.forkScoped(renew);
      const renewed = yield* Effect.raceFirst(
        Fiber.join(renewal),
        Fiber.await(relay).pipe(Effect.as(Option.none<IssuedDpopToken>())),
      );
      if (Option.isSome(renewed)) return renewed.value;
    }
    const exit = yield* Fiber.await(relay);
    const answer = yield* Ref.get(relayAnswer);
    if (answer === undefined || answer === "approved") return yield* exit;
    if (ManagedRelay.isRelayRefusal(answer)) {
      // An outage that follows a refusal must not bring the earlier approval back, and what a host
      // issued on another route meanwhile goes too. A newer token from the relay stays.
      yield* tokenLock.withPermits(1)(
        Effect.gen(function* () {
          yield* removeRejectedToken(environmentId, approved.value.accessToken);
          const hostIssued = hostIssuedTokens.get(environmentId);
          if (hostIssued !== undefined) yield* removeRejectedToken(environmentId, hostIssued);
        }),
      );
    } else if (ManagedRelay.isRelayOutage(answer)) {
      const renewed = yield* renewal === undefined ? renew : Fiber.join(renewal);
      if (Option.isSome(renewed)) return renewed.value;
    }
    return yield* exit;
  }, Effect.scoped);

  const getDpopToken = Effect.fn("clientRuntime.connection.remote.getDpopToken")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDpopHttp"]>[0] & {
      readonly includeRpcWebSocketTicket?: boolean;
    },
  ) {
    const session = yield* cloudSession.identity;
    if (Option.isNone(session)) {
      const elapsed = (yield* Clock.monotonicTimeNanos) - startedAt;
      return yield* elapsed < CLOUD_SESSION_LOAD_GRACE_NANOS ? sessionPending() : signInMissing();
    }
    const identity = session.value;
    const thumbprint = yield* signer.thumbprint.pipe(
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            ...translatableDetail(msg("Could not load the environment authorization key.")),
          }),
      ),
      Effect.withSpan("environment.authorization.dpopKey.resolve"),
    );
    // Expired and rejected ones included.
    const readSavedToken = Effect.gen(function* () {
      const cached = yield* tokenStore
        .get(input.expectedEnvironmentId)
        .pipe(Effect.withSpan("environment.authorization.accessToken.cache"));
      const owner = tokenOwners.get(input.expectedEnvironmentId);
      return Option.filter(
        cached,
        (token) =>
          token.environmentId === input.expectedEnvironmentId &&
          token.accountId === identity.accountId &&
          token.dpopThumbprint === thumbprint &&
          (owner?.accessToken !== token.accessToken || owner.identity === identity),
      );
    });
    const readUsableToken = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      return Option.filter(
        yield* readSavedToken,
        (token) =>
          token.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS &&
          token.accessToken !== input.rejectedAccessToken &&
          (input.directHttpBaseUrl !== undefined || token.tunnelFailed !== true),
      );
    });
    const selected = yield* tokenLock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertSession(identity);
        const cached = yield* readUsableToken;
        if (Option.isSome(cached)) {
          tokenOwners.set(input.expectedEnvironmentId, {
            accessToken: cached.value.accessToken,
            identity,
          });
          return {
            issued: Effect.succeed<IssuedDpopToken>({ token: cached.value }),
            fromCache: true,
          };
        }
        if (input.rejectedAccessToken !== undefined) {
          yield* expireRejectedToken(input.expectedEnvironmentId, input.rejectedAccessToken);
        }
        const key = pendingTokenKey(input.expectedEnvironmentId, input.directHttpBaseUrl);
        const pending = pendingTokens.get(key);
        if (pending?.identity === identity && pending.thumbprint === thumbprint) {
          return { issued: pending.issued, fromCache: false };
        }

        const startVersion = tokenCacheVersions.get(input.expectedEnvironmentId) ?? 0;
        const id = {};
        const fiber = yield* issueDpopToken(
          input.expectedEnvironmentId,
          thumbprint,
          identity,
          input.directHttpBaseUrl,
          yield* readSavedToken,
          input.includeRpcWebSocketTicket === true,
        ).pipe(
          Effect.flatMap((issued) =>
            tokenLock.withPermits(1)(
              Effect.gen(function* () {
                const { token } = issued;
                yield* assertSession(identity);
                if (pendingTokens.get(key)?.id === id) {
                  pendingTokens.delete(key);
                }
                if (issued.renewedFrom !== undefined) {
                  const saved = yield* readSavedToken;
                  if (
                    Option.isNone(saved) ||
                    saved.value.accessToken !== issued.renewedFrom.accessToken
                  ) {
                    // Another route heard from the relay meanwhile, which outranks the host: either
                    // it has a token by now, or it was refused.
                    const usable = yield* readUsableToken;
                    if (Option.isSome(usable)) return { token: usable.value };
                    return yield* approvalWithdrawn();
                  }
                }
                // Only a relay mint verifies the tunnel. A LAN mint must not undo a rotation or eviction.
                if (
                  issued.renewedFrom === undefined &&
                  input.directHttpBaseUrl !== undefined &&
                  ((tokenCacheVersions.get(token.environmentId) ?? 0) !== startVersion ||
                    Option.isSome(yield* readUsableToken))
                ) {
                  return issued;
                }
                yield* tokenStore
                  .put(token)
                  .pipe(Effect.withSpan("environment.authorization.accessToken.persist"));
                const current = yield* cloudSession.identity;
                if (Option.isNone(current) || current.value !== identity) {
                  yield* removeRejectedToken(input.expectedEnvironmentId, token.accessToken);
                  return yield* sessionChanged();
                }
                tokenCacheVersions.set(token.environmentId, ++tokenCacheVersion);
                tokenOwners.set(input.expectedEnvironmentId, {
                  accessToken: token.accessToken,
                  identity,
                });
                if (issued.renewedFrom === undefined) hostIssuedTokens.delete(token.environmentId);
                else hostIssuedTokens.set(token.environmentId, token.accessToken);
                return issued;
              }),
            ),
          ),
          Effect.timeoutOrElse({
            duration: DPOP_AUTHORIZATION_TIMEOUT_MS,
            orElse: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  ...translatableDetail(msg("Timed out renewing the environment credential.")),
                }),
              ),
          }),
          Effect.ensuring(
            tokenLock.withPermits(1)(
              Effect.sync(() => {
                if (pendingTokens.get(key)?.id === id) {
                  pendingTokens.delete(key);
                }
              }),
            ),
          ),
          // One caller's timeout must not cancel renewal for other HTTP requests.
          Effect.forkIn(serviceScope),
        );
        const issued = Fiber.join(fiber);
        pendingTokens.set(key, { id, identity, thumbprint, issued });
        return { issued, fromCache: false };
      }),
    );
    yield* Effect.annotateCurrentSpan({
      "connection.remote_token_cache": selected.fromCache ? "hit" : "miss",
    });
    const issued = yield* selected.issued;
    yield* assertSession(identity);
    return { ...issued, fromCache: selected.fromCache, identity };
  });

  // Requests for the same credential share a renewal without waiting on other hosts.
  const directDpopToken = Effect.fn("clientRuntime.connection.remote.directDpopToken")(function* (
    connection: DirectDpopConnection,
    rejectedAccessToken?: string,
    tokenOptions?: { readonly includeRpcWebSocketTicket?: boolean },
  ): Effect.fn.Return<DirectDpopTokenResult, ConnectionAttemptError> {
    return yield* directTokenLocks.withLock(
      connection.connectionId,
      Effect.gen(function* () {
        const stored = yield* credentials.get(connection.connectionId);
        if (Option.isNone(stored) || stored.value._tag !== "DpopConnectionCredential") {
          return yield* credentialMissingError(connection.connectionId);
        }
        const current = stored.value;
        const now = yield* Clock.currentTimeMillis;
        if (
          current.accessToken !== rejectedAccessToken &&
          current.expiresAtEpochMs - DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS > now
        ) {
          return { credential: current };
        }
        const proof = yield* signer
          .createProof({
            method: "POST",
            url: environmentEndpointUrl(connection.httpBaseUrl, "/oauth/token"),
          })
          .pipe(
            Effect.mapError(
              proofError(msg("Could not create the environment authorization proof.")),
            ),
          );
        const access = yield* exchangeRemoteDpopAccessToken({
          httpBaseUrl: connection.httpBaseUrl,
          credential: current.accessToken,
          credentialType: AuthAccessTokenType,
          dpopProof: proof,
          ...(tokenOptions?.includeRpcWebSocketTicket
            ? { websocketTicketUse: "rpc" as const }
            : {}),
        }).pipe(
          Effect.mapError((error) => mapRemoteDpopEnvironmentError(error, "direct")),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.withSpan("environment.authorization.directRenewal"),
        );
        const takeWebSocketTicket = bundleWebSocketTicket(
          access.websocket_ticket,
          yield* Clock.monotonicTimeNanos,
        );
        const renewed = new DpopConnectionCredential({
          accessToken: access.access_token,
          expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
        });
        yield* credentials.put(connection.connectionId, renewed);
        return {
          credential: renewed,
          ...(takeWebSocketTicket === undefined ? {} : { takeWebSocketTicket }),
        };
      }),
    );
  });

  const dpopSocketHeaders =
    options.directWebSocketHeaders === true || options.directWebSocketHeaders === "dpop";

  // The token may only leave while the check of its address is fresh. A ticket request leaves at
  // once, so a socket with headers does too, or not at all: while the device id for its URL still
  // loads from storage, the connect goes on as without headers.
  const dpopHeaderSocket = Effect.fnUntraced(function* (wsBaseUrl: string, accessToken: string) {
    if (!dpopSocketHeaders) return Option.none();
    const building = yield* directWebSocketUrl({
      wsBaseUrl,
      clientMetadata: presentation.metadata,
    }).pipe(Effect.forkChild({ startImmediately: true }));
    const url = building.pollUnsafe();
    return url === undefined || Exit.isFailure(url)
      ? Option.none()
      : Option.some(
          resolveDirectDpopWebSocketConnection({
            url: url.value,
            accessToken,
            createProof: createSocketProof,
          }),
        );
  });

  const directHttpAuthorization = (
    connection: DirectDpopConnection,
    credential: DpopConnectionCredential,
  ) =>
    ({
      _tag: "Dpop",
      accessToken: credential.accessToken,
      expiresAtEpochMs: credential.expiresAtEpochMs,
      directConnection: connection,
    }) as const;

  const authorizeDirectDpop = Effect.fn("clientRuntime.connection.remote.authorizeDirectDpop")(
    function* (
      input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDirectDpop"]>[0],
    ) {
      const descriptor = yield* verifyDirectEndpoint({
        expectedEnvironmentId: input.expectedEnvironmentId,
        httpBaseUrl: input.httpBaseUrl,
        connectionMethod: "direct",
      });
      const connection = { connectionId: input.connectionId, httpBaseUrl: input.httpBaseUrl };
      const minted = yield* directDpopToken(connection, undefined, {
        includeRpcWebSocketTicket: true,
      });
      const authorized = (
        credential: DpopConnectionCredential,
        socket: Pick<AuthorizedRemoteEnvironment, "socketUrl" | "socketHeaders">,
      ) => ({
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        ...socket,
        descriptor,
        httpAuthorization: directHttpAuthorization(connection, credential),
      });
      const openSocket = (selected: DirectDpopTokenResult) =>
        createDpopSocketUrl({
          httpBaseUrl: input.httpBaseUrl,
          wsBaseUrl: input.wsBaseUrl,
          accessToken: selected.credential.accessToken,
          connectionMethod: "direct",
          ...(selected.takeWebSocketTicket === undefined
            ? {}
            : { takeWebSocketTicket: selected.takeWebSocketTicket }),
        }).pipe(Effect.result);
      const withTicket = Effect.gen(function* () {
        let selected = minted;
        let socket = yield* openSocket(selected);
        // A token the host refuses before its expiry, such as after a clock jump, renews once.
        if (
          Result.isFailure(socket) &&
          socket.failure._tag === "EnvironmentAuthInvalidError" &&
          socket.failure.reason === "invalid_credential" &&
          socket.failure.credentialFailureReason !== "session_revoked" &&
          socket.failure.dpopFailureReason === undefined
        ) {
          selected = yield* directDpopToken(connection, selected.credential.accessToken, {
            includeRpcWebSocketTicket: true,
          });
          socket = yield* openSocket(selected);
        }
        if (Result.isFailure(socket)) {
          const failure = socket.failure;
          return yield* failure._tag === "ConnectionBlockedError"
            ? failure
            : mapRemoteDpopEnvironmentError(failure, "direct");
        }
        return authorized(selected.credential, { socketUrl: socket.success });
      });
      const headerSocket = yield* dpopHeaderSocket(input.wsBaseUrl, minted.credential.accessToken);
      if (Option.isNone(headerSocket)) return yield* withTicket;
      return {
        withHeaders: Effect.map(headerSocket.value, (socket) =>
          authorized(minted.credential, socket),
        ),
        withTicket,
      };
    },
  );

  const httpAuthorization = (
    token: TokenStore.RemoteDpopAccessToken,
    httpBaseUrl = token.endpoint.httpBaseUrl,
  ): AuthorizedRemoteHttpEnvironment => ({
    environmentId: token.environmentId,
    label: token.label,
    httpBaseUrl,
    httpAuthorization: {
      _tag: "Dpop",
      accessToken: token.accessToken,
      expiresAtEpochMs: token.expiresAtEpochMs,
    },
  });

  const authorizeDpop = Effect.fn("clientRuntime.connection.remote.authorizeDpop")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDpop"]>[0],
  ) {
    const endpoint = input.directEndpoint;
    const connectionMethod = endpoint === undefined ? "relay" : "direct";
    const directDescriptor =
      endpoint === undefined
        ? undefined
        : yield* verifyDirectEndpoint({
            expectedEnvironmentId: input.expectedEnvironmentId,
            httpBaseUrl: endpoint.httpBaseUrl,
            connectionMethod: "direct",
          });
    const authorized = (
      token: TokenStore.RemoteDpopAccessToken,
      socketUrl: string,
      descriptor: ExecutionEnvironmentDescriptor,
    ) => ({ ...httpAuthorization(token, endpoint?.httpBaseUrl), socketUrl, descriptor });
    const request = {
      expectedEnvironmentId: input.expectedEnvironmentId,
      ...(endpoint === undefined ? {} : { directHttpBaseUrl: endpoint.httpBaseUrl }),
      includeRpcWebSocketTicket: true,
    };
    // A cached token comes without a descriptor. That read needs no ticket, so
    // it runs beside the ticket request, and a failed ticket abandons it.
    type OpenSocketResult = Result.Result<
      ReturnType<typeof authorized>,
      RemoteEnvironmentAuthError | ConnectionAttemptError
    >;
    let staleRelayDescriptor = false;
    const openSocket = Effect.fnUntraced(function* (
      issued: IssuedDpopToken,
      timeoutMs?: number,
    ): Effect.fn.Return<OpenSocketResult, ConnectionAttemptError> {
      staleRelayDescriptor = false;
      const target = endpoint ?? issued.token.endpoint;
      const socket = createDpopSocketUrl({
        httpBaseUrl: target.httpBaseUrl,
        wsBaseUrl: target.wsBaseUrl,
        accessToken: issued.token.accessToken,
        connectionMethod,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(issued.takeWebSocketTicket === undefined
          ? {}
          : { takeWebSocketTicket: issued.takeWebSocketTicket }),
      }).pipe(Effect.result);
      const known = issued.descriptor ?? directDescriptor;
      if (known !== undefined) {
        return Result.map(yield* socket, (socketUrl) => authorized(issued.token, socketUrl, known));
      }
      const reading = yield* fetchDescriptor(issued.token.endpoint.httpBaseUrl, "relay").pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.forkChild,
      );
      const opened = yield* socket;
      if (Result.isFailure(opened)) {
        yield* Fiber.interrupt(reading);
        return Result.fail(opened.failure);
      }
      const descriptor = yield* Fiber.join(reading);
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        staleRelayDescriptor = true;
        return Result.fail(
          environmentMismatchError({
            expected: input.expectedEnvironmentId,
            actual: descriptor.environmentId,
          }),
        );
      }
      return Result.succeed(authorized(issued.token, opened.success, descriptor));
    });
    const minted = yield* getDpopToken(request);
    const withTicket = Effect.gen(function* () {
      let selected = minted;
      if (selected.fromCache) {
        const cachedSocket = yield* openSocket(selected, CACHED_ENDPOINT_SOCKET_TIMEOUT_MS);
        if (Result.isSuccess(cachedSocket)) {
          yield* assertSession(selected.identity);
          return cachedSocket.success;
        }
        if (cachedSocket.failure._tag === "ConnectionBlockedError" && !staleRelayDescriptor) {
          return yield* mapDpopSocketError(cachedSocket.failure, connectionMethod);
        }
        // An unreachable direct address says nothing about the token, so keep
        // it for the T3 Connect route rather than forcing a relay round trip.
        if (endpoint !== undefined && cachedSocket.failure._tag !== "EnvironmentAuthInvalidError") {
          return yield* mapDpopSocketError(cachedSocket.failure, connectionMethod);
        }
        yield* assertSession(selected.identity);
        if (isUndelivered(cachedSocket.failure)) {
          yield* markTunnelFailed(selected.token);
          selected = yield* getDpopToken(request);
        } else {
          selected = yield* getDpopToken({
            ...request,
            rejectedAccessToken: selected.token.accessToken,
          });
        }
      }
      const socket = yield* openSocket(selected);
      if (Result.isFailure(socket)) {
        if (endpoint === undefined && isUndelivered(socket.failure)) {
          yield* markTunnelFailed(selected.token);
        } else if (endpoint === undefined || socket.failure._tag === "ConnectionBlockedError") {
          yield* tokenLock.withPermits(1)(
            expireRejectedToken(input.expectedEnvironmentId, selected.token.accessToken),
          );
        }
        return yield* mapDpopSocketError(socket.failure, connectionMethod);
      }
      yield* assertSession(selected.identity);
      return socket.success;
    });
    // Only on a direct address. On a tunnel, the ticket request is what finds a retired
    // tunnel or a refused token before a socket opens, without waiting on the descriptor.
    if (endpoint === undefined || directDescriptor === undefined) return yield* withTicket;
    const headerSocket = yield* dpopHeaderSocket(endpoint.wsBaseUrl, minted.token.accessToken);
    if (Option.isNone(headerSocket)) return yield* withTicket;
    const withHeaders = Effect.gen(function* () {
      const socket = yield* headerSocket.value;
      yield* assertSession(minted.identity);
      return {
        ...httpAuthorization(minted.token, endpoint.httpBaseUrl),
        ...socket,
        descriptor: minted.descriptor ?? directDescriptor,
      };
    });
    return { withHeaders, withTicket };
  });

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    // Untraced: it runs on every route and host check.
    rememberCheckedDescriptor: Effect.fnUntraced(function* (httpBaseUrl, descriptor, keepsItsHost) {
      if (Option.isNone(descriptor) || !keepsItsHost) {
        checkedDescriptors.delete(httpBaseUrl);
        return;
      }
      checkedDescriptors.set(httpBaseUrl, {
        descriptor: descriptor.value,
        at: yield* Clock.monotonicTimeNanos,
      });
    }),
    authorizeDpop: Effect.fn("environment.authorization")(function (input) {
      return authorizeDpop(input);
    }),
    authorizeDirectDpop,
    authorizeDirectDpopHttp: Effect.fn("environment.authorization.directHttp")(
      function* (connection, rejectedAccessToken) {
        const { credential } = yield* directDpopToken(connection, rejectedAccessToken);
        return directHttpAuthorization(connection, credential);
      },
    ),
    // The relay tracer must wrap span creation, not just the token request.
    authorizeDpopHttp: Effect.fnUntraced(function* (input) {
      return yield* getDpopToken(input).pipe(
        Effect.map(({ token }) => httpAuthorization(token, input.directHttpBaseUrl)),
        Effect.withSpan("environment.authorization.http"),
        withRelayClientTracing,
      );
    }),
    // Untraced: a span here would stay open for the socket's lifetime. Each renewal has its own.
    renewDpopBeforeExpiry: Effect.fnUntraced(function* (input) {
      const direct = input.directConnection;
      let expiresAtEpochMs = input.expiresAtEpochMs;
      let now = yield* Clock.currentTimeMillis;
      // Past expiry the server has closed a T3 Connect socket. A direct socket stays open for
      // its session's whole renewal window, so it keeps retrying until a blocked credential.
      while (direct !== undefined || now < expiresAtEpochMs) {
        // getDpopToken reuses a cached token until it is within the skew of expiry.
        // The floor spaces out retries and keeps a wall-clock jump from spinning.
        const floor = now < expiresAtEpochMs ? 5_000 : DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS;
        yield* Effect.sleep(
          Math.max(floor, expiresAtEpochMs - DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS - now),
        );
        const renewed = yield* (
          direct === undefined
            ? getDpopToken(input).pipe(Effect.map(({ token }) => token.expiresAtEpochMs))
            : directDpopToken(direct).pipe(
                Effect.map(({ credential }) => credential.expiresAtEpochMs),
              )
        ).pipe(
          Effect.withSpan("environment.authorization.renewSocket"),
          withRelayClientTracing,
          // A relay blip retries until expiry; a blocked credential ends the loop.
          Effect.catchTags({ ConnectionTransientError: () => Effect.succeed(expiresAtEpochMs) }),
        );
        expiresAtEpochMs = Math.max(expiresAtEpochMs, renewed);
        now = yield* Clock.currentTimeMillis;
      }
    }),
  });
});

export const layerWithOptions = (options: RemoteEnvironmentAuthorizationOptions = {}) =>
  Layer.effect(RemoteEnvironmentAuthorization, makeWithOptions(options));
