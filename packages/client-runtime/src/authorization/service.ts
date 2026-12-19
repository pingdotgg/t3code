import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  AuthAccessTokenType,
  connectDeviceVerificationCode,
  type ClientConnectionMethod,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  exchangeRemoteDpopAccessToken,
  type RemoteEnvironmentAuthError,
  resolveDirectBearerWebSocketConnection,
  resolveDirectDpopWebSocketConnection,
  resolveFirstFrameBearerWebSocketConnection,
  resolveFirstFrameDpopWebSocketConnection,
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
  type PreparedConnection,
} from "../connection/model.ts";
import { isNearbyAddress } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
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
  readonly socketInitialFrame?: Redacted.Redacted<string>;
  readonly wsAuthMode?: "direct-headers" | "first-frame";
  readonly dpopTokenFromCache?: boolean;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Send Bearer and DPoP authorization directly on the WebSocket upgrade instead of minting a ticket first.
   * Only enable when the runtime `Socket.WebSocketConstructor` accepts a `{ headers }` options object.
   */
  readonly directWebSocketHeaders?: boolean;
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
      readonly disableCompression?: boolean;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * The access token is not bound to an origin, and each proof is minted
       * for the URL it signs, so a token from the relay also works on the
       * environment's LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly connectionId: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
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
      readonly directConnection?: DirectDpopConnection;
    }) => Effect.Effect<void, ConnectionAttemptError>;
    /**
     * Diagnoses or recovers when a header- or first-frame-authenticated socket fails before ready,
     * returning a replacement connection (renewed credential or ticket fallback) to try once.
     */
    readonly recoverWebSocketAuth: (input: {
      readonly prepared: PreparedConnection;
      readonly failure: ConnectionAttemptError;
    }) => Effect.Effect<
      {
        readonly connection: AuthorizedRemoteEnvironment;
        readonly fellBackToTicket: boolean;
      },
      ConnectionAttemptError
    >;
    /** Remembers an origin where header/first-frame auth fell back to a ticket so reconnects skip the failed path. */
    readonly rememberTicketFallback: (httpBaseUrl: string) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const CACHED_ENDPOINT_SOCKET_TIMEOUT_MS = 3_000;
const DPOP_AUTHORIZATION_TIMEOUT_MS = 30_000;
const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_DESCRIPTOR_TIMEOUT_MS = 3_000;
const WS_AUTH_RECOVERY_PROBE_TIMEOUT_MS = 2_500;

function originKey(httpBaseUrl: string): string {
  return URL.parse(httpBaseUrl)?.origin ?? httpBaseUrl;
}

function baseWsUrlFromSocketUrl(socketUrl: string): string {
  const parsed = new URL(socketUrl);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** A token with the descriptor its mint read. A cached token has none. */
interface IssuedDpopToken {
  readonly token: TokenStore.RemoteDpopAccessToken;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

function mapDpopSocketError(
  error: RemoteEnvironmentAuthError | ConnectionAttemptError,
  connectionMethod: "relay" | "direct",
) {
  return error._tag === "ConnectionTransientError" || error._tag === "ConnectionBlockedError"
    ? error
    : mapRemoteDpopEnvironmentError(error, connectionMethod);
}

function approvalPendingError(hostLabel: string, thumbprint: string, traceId: string) {
  const verificationCode = connectDeviceVerificationCode(thumbprint);
  return new ConnectionTransientError({
    reason: "approval-pending",
    ...translatableDetail(
      msg`Approve this device on ${{ host: hostLabel }}. It shows code ${{ verificationCode }}.`,
    ),
    verificationCode,
    traceId,
    hop: "server",
    via: "relay",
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
  const directTokenLocks = yield* KeyedLock.make<string>();
  const tokenOwners = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly identity: ClientCapabilities.CloudSessionIdentity }
  >();
  const pendingTokens = new Map<
    EnvironmentId,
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
  // Origins where upgrade-header or first-frame auth failed and a ticket succeeded.
  const ticketFallbackOrigins = new Set<string>();

  const selectWsAuthMode = (
    httpBaseUrl: string,
    descriptor: ExecutionEnvironmentDescriptor | undefined,
  ): "direct-headers" | "first-frame" | "ticket" => {
    if (ticketFallbackOrigins.has(originKey(httpBaseUrl))) return "ticket";
    if (options.directWebSocketHeaders === true) return "direct-headers";
    if (descriptor?.capabilities.wsFirstFrameAuth === true) return "first-frame";
    return "ticket";
  };

  const createSocketProof = (proof: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly accessToken: string;
  }) =>
    signer.createProof(proof).pipe(
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            ...translatableDetail(msg("Could not create the websocket authorization proof.")),
          }),
      ),
    );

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

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]>[0],
  ) {
    const descriptor = yield* verifyDirectEndpoint(input);
    const mode = selectWsAuthMode(input.httpBaseUrl, descriptor);
    const socket =
      mode === "direct-headers"
        ? {
            ...(yield* resolveDirectBearerWebSocketConnection({
              wsBaseUrl: input.wsBaseUrl,
              bearerToken: input.bearerToken,
              clientMetadata: presentation.metadata,
              connectionMethod: input.connectionMethod,
            })),
            wsAuthMode: "direct-headers" as const,
          }
        : mode === "first-frame"
          ? {
              ...(yield* resolveFirstFrameBearerWebSocketConnection({
                wsBaseUrl: input.wsBaseUrl,
                bearerToken: input.bearerToken,
                clientMetadata: presentation.metadata,
                connectionMethod: input.connectionMethod,
                ...(input.disableCompression === true ? { disableCompression: true } : {}),
              })),
              wsAuthMode: "first-frame" as const,
            }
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
  });

  type DirectOrFirstFrameSocket = {
    readonly socketUrl: string;
    readonly socketHeaders?: Readonly<Record<string, string>>;
    readonly socketInitialFrame?: Redacted.Redacted<string>;
    readonly wsAuthMode: "direct-headers" | "first-frame";
  };

  const buildDirectOrFirstFrameDpopSocket = Effect.fnUntraced(function* (
    mode: "direct-headers" | "first-frame",
    input: {
      readonly wsBaseUrl: string;
      readonly accessToken: string;
      readonly connectionMethod: "relay" | "direct";
    },
  ): Effect.fn.Return<DirectOrFirstFrameSocket, ConnectionBlockedError> {
    if (mode === "direct-headers") {
      const socket = yield* resolveDirectDpopWebSocketConnection({
        wsBaseUrl: input.wsBaseUrl,
        accessToken: input.accessToken,
        createProof: createSocketProof,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
      });
      return { ...socket, wsAuthMode: "direct-headers" as const };
    }
    const socket = yield* resolveFirstFrameDpopWebSocketConnection({
      wsBaseUrl: input.wsBaseUrl,
      accessToken: input.accessToken,
      createProof: createSocketProof,
      clientMetadata: presentation.metadata,
      connectionMethod: input.connectionMethod,
    });
    return { ...socket, wsAuthMode: "first-frame" as const };
  });

  const createDpopSocketUrl = Effect.fn("clientRuntime.connection.remote.createDpopSocketUrl")(
    function* (
      token: TokenStore.RemoteDpopAccessToken,
      timeoutMs?: number,
      directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
    ) {
      const endpoint = directEndpoint ?? token.endpoint;
      return yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: endpoint.wsBaseUrl,
        httpBaseUrl: endpoint.httpBaseUrl,
        accessToken: token.accessToken,
        createProof: (proof) =>
          signer.createProof(proof).pipe(
            Effect.mapError(
              () =>
                new ConnectionBlockedError({
                  reason: "configuration",
                  ...translatableDetail(msg("Could not create the websocket authorization proof.")),
                }),
            ),
          ),
        clientMetadata: presentation.metadata,
        connectionMethod: directEndpoint === undefined ? "relay" : "direct",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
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
  // is still loading, not a sign-out. Only a captured identity that goes away
  // or changes is evidence of one.
  const sessionPending = () =>
    new ConnectionTransientError({
      reason: "session-pending",
      ...translatableDetail(msg("Waiting for the T3 Connect sign-in to load.")),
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
    }
  });

  const obtainBootstrap = Effect.fn("relay.connection.bootstrap.obtain")(function* (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
  ) {
    yield* assertSession(identity);
    const clerkToken = yield* cloudSession.clerkToken.pipe(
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
      .pipe(Effect.mapError(mapManagedRelayError));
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
    ) {
      const bootstrap = yield* obtainBootstrap(environmentId, identity);
      const descriptor = yield* fetchDescriptor(bootstrap.endpoint.httpBaseUrl, "relay").pipe(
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
          url: environmentEndpointUrl(bootstrap.endpoint.httpBaseUrl, "/oauth/token"),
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
      yield* assertSession(identity);
      const access = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl: bootstrap.endpoint.httpBaseUrl,
        credential: bootstrap.credential,
        dpopProof: bootstrapProof,
        clientMetadata: presentation.metadata,
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "EnvironmentConnectApprovalPendingError"
            ? approvalPendingError(descriptor.label, thumbprint, error.traceId)
            : mapRemoteDpopEnvironmentError(error),
        ),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.withSpan("environment.authorization.accessToken.exchange"),
      );
      const issuedAt = yield* Clock.currentTimeMillis;
      const token = new TokenStore.RemoteDpopAccessToken({
        environmentId: descriptor.environmentId,
        accountId: identity.accountId,
        label: descriptor.label,
        endpoint: bootstrap.endpoint,
        accessToken: access.access_token,
        expiresAtEpochMs: issuedAt + access.expires_in * 1_000,
        dpopThumbprint: thumbprint,
      });
      return { token, descriptor } satisfies IssuedDpopToken;
    },
  );

  const getDpopToken = Effect.fn("clientRuntime.connection.remote.getDpopToken")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDpopHttp"]>[0],
  ) {
    const session = yield* cloudSession.identity;
    if (Option.isNone(session)) {
      return yield* sessionPending();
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
    const selected = yield* tokenLock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertSession(identity);
        const now = yield* Clock.currentTimeMillis;
        const cached = yield* tokenStore
          .get(input.expectedEnvironmentId)
          .pipe(Effect.withSpan("environment.authorization.accessToken.cache"));
        const owner = tokenOwners.get(input.expectedEnvironmentId);
        if (
          Option.isSome(cached) &&
          cached.value.environmentId === input.expectedEnvironmentId &&
          cached.value.accountId === identity.accountId &&
          cached.value.dpopThumbprint === thumbprint &&
          cached.value.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS &&
          cached.value.accessToken !== input.rejectedAccessToken &&
          (owner?.accessToken !== cached.value.accessToken || owner.identity === identity)
        ) {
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
          yield* removeRejectedToken(input.expectedEnvironmentId, input.rejectedAccessToken);
        }
        const pending = pendingTokens.get(input.expectedEnvironmentId);
        if (pending?.identity === identity && pending.thumbprint === thumbprint) {
          return { issued: pending.issued, fromCache: false };
        }

        const id = {};
        const fiber = yield* exchangeDpopToken(
          input.expectedEnvironmentId,
          thumbprint,
          identity,
        ).pipe(
          Effect.flatMap((issued) =>
            tokenLock.withPermits(1)(
              Effect.gen(function* () {
                const { token } = issued;
                yield* assertSession(identity);
                yield* tokenStore
                  .put(token)
                  .pipe(Effect.withSpan("environment.authorization.accessToken.persist"));
                const current = yield* cloudSession.identity;
                if (Option.isNone(current) || current.value !== identity) {
                  yield* removeRejectedToken(input.expectedEnvironmentId, token.accessToken);
                  return yield* sessionChanged();
                }
                tokenOwners.set(input.expectedEnvironmentId, {
                  accessToken: token.accessToken,
                  identity,
                });
                if (pendingTokens.get(input.expectedEnvironmentId)?.id === id) {
                  pendingTokens.delete(input.expectedEnvironmentId);
                }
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
                if (pendingTokens.get(input.expectedEnvironmentId)?.id === id) {
                  pendingTokens.delete(input.expectedEnvironmentId);
                }
              }),
            ),
          ),
          // One caller's timeout must not cancel renewal for other HTTP requests.
          Effect.forkIn(serviceScope),
        );
        const issued = Fiber.join(fiber);
        pendingTokens.set(input.expectedEnvironmentId, { id, identity, thumbprint, issued });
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

  const proofError = (detail: string) => () =>
    new ConnectionBlockedError({ reason: "configuration", ...translatableDetail(detail) });

  // Requests for the same credential share a renewal without waiting on other hosts.
  const directDpopToken = Effect.fn("clientRuntime.connection.remote.directDpopToken")(function* (
    connection: DirectDpopConnection,
    rejectedAccessToken?: string,
  ) {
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
          return current;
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
        }).pipe(
          Effect.mapError((error) => mapRemoteDpopEnvironmentError(error, "direct")),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.withSpan("environment.authorization.directRenewal"),
        );
        const renewed = new DpopConnectionCredential({
          accessToken: access.access_token,
          expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1_000,
        });
        yield* credentials.put(connection.connectionId, renewed);
        return renewed;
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
      const mode = selectWsAuthMode(input.httpBaseUrl, descriptor);
      if (mode !== "ticket") {
        const credential = yield* directDpopToken(connection);
        const socket = yield* buildDirectOrFirstFrameDpopSocket(mode, {
          wsBaseUrl: input.wsBaseUrl,
          accessToken: credential.accessToken,
          connectionMethod: "direct",
        });
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          httpBaseUrl: input.httpBaseUrl,
          ...socket,
          descriptor,
          httpAuthorization: directHttpAuthorization(connection, credential),
        };
      }
      const openSocket = (credential: DpopConnectionCredential) =>
        resolveRemoteDpopWebSocketConnectionUrl({
          wsBaseUrl: input.wsBaseUrl,
          httpBaseUrl: input.httpBaseUrl,
          accessToken: credential.accessToken,
          createProof: createSocketProof,
          clientMetadata: presentation.metadata,
          connectionMethod: "direct",
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);
      let credential = yield* directDpopToken(connection);
      let socket = yield* openSocket(credential);
      // A token the host refuses before its expiry, such as after a clock jump, renews once.
      if (
        Result.isFailure(socket) &&
        socket.failure._tag === "EnvironmentAuthInvalidError" &&
        socket.failure.reason === "invalid_credential" &&
        socket.failure.credentialFailureReason !== "session_revoked" &&
        socket.failure.dpopFailureReason === undefined
      ) {
        credential = yield* directDpopToken(connection, credential.accessToken);
        socket = yield* openSocket(credential);
      }
      if (Result.isFailure(socket)) {
        const failure = socket.failure;
        return yield* failure._tag === "ConnectionBlockedError"
          ? failure
          : mapRemoteDpopEnvironmentError(failure, "direct");
      }
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        socketUrl: socket.success,
        descriptor,
        httpAuthorization: directHttpAuthorization(connection, credential),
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
      socket: {
        readonly socketUrl: string;
        readonly socketHeaders?: Readonly<Record<string, string>>;
        readonly socketInitialFrame?: Redacted.Redacted<string>;
        readonly wsAuthMode?: "direct-headers" | "first-frame";
      },
      descriptor: ExecutionEnvironmentDescriptor,
      fromCache: boolean,
    ): AuthorizedRemoteEnvironment => ({
      ...httpAuthorization(token, endpoint?.httpBaseUrl),
      ...socket,
      ...(fromCache && socket.wsAuthMode !== undefined ? { dpopTokenFromCache: true } : {}),
      descriptor,
    });
    // A cached token comes without a descriptor. When a ticket is needed,
    // the descriptor read runs beside the ticket request and a failed ticket abandons it.
    type OpenSocketResult = Result.Result<
      AuthorizedRemoteEnvironment,
      RemoteEnvironmentAuthError | ConnectionAttemptError
    >;
    let staleRelayDescriptor = false;
    const openSocket = Effect.fnUntraced(function* (
      issued: IssuedDpopToken,
      fromCache: boolean,
      timeoutMs?: number,
    ): Effect.fn.Return<OpenSocketResult, ConnectionAttemptError> {
      staleRelayDescriptor = false;
      const targetEndpoint = endpoint ?? issued.token.endpoint;
      const known = directDescriptor ?? issued.descriptor;
      if (known !== undefined) {
        const mode = selectWsAuthMode(targetEndpoint.httpBaseUrl, known);
        if (mode !== "ticket") {
          const direct = yield* buildDirectOrFirstFrameDpopSocket(mode, {
            wsBaseUrl: targetEndpoint.wsBaseUrl,
            accessToken: issued.token.accessToken,
            connectionMethod,
          }).pipe(Effect.result);
          return Result.map(direct, (socket) => authorized(issued.token, socket, known, fromCache));
        }
        const ticketed = yield* createDpopSocketUrl(issued.token, timeoutMs, endpoint).pipe(
          Effect.result,
        );
        return Result.map(ticketed, (socketUrl) =>
          authorized(issued.token, { socketUrl }, known, fromCache),
        );
      }
      const descriptorResult = yield* fetchDescriptor(
        issued.token.endpoint.httpBaseUrl,
        "relay",
        timeoutMs,
      ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);
      if (Result.isFailure(descriptorResult)) {
        return Result.fail(descriptorResult.failure);
      }
      const descriptor = descriptorResult.success;
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        staleRelayDescriptor = true;
        return Result.fail(
          environmentMismatchError({
            expected: input.expectedEnvironmentId,
            actual: descriptor.environmentId,
          }),
        );
      }
      const mode = selectWsAuthMode(targetEndpoint.httpBaseUrl, descriptor);
      if (mode !== "ticket") {
        const direct = yield* buildDirectOrFirstFrameDpopSocket(mode, {
          wsBaseUrl: targetEndpoint.wsBaseUrl,
          accessToken: issued.token.accessToken,
          connectionMethod,
        }).pipe(Effect.result);
        return Result.map(direct, (socket) =>
          authorized(issued.token, socket, descriptor, fromCache),
        );
      }
      const opened = yield* createDpopSocketUrl(issued.token, timeoutMs, endpoint).pipe(
        Effect.result,
      );
      return Result.map(opened, (socketUrl) =>
        authorized(issued.token, { socketUrl }, descriptor, fromCache),
      );
    });
    let selected = yield* getDpopToken(input);
    if (selected.fromCache) {
      const cachedSocket = yield* openSocket(selected, true, CACHED_ENDPOINT_SOCKET_TIMEOUT_MS);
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
      selected = yield* getDpopToken({
        ...input,
        rejectedAccessToken: selected.token.accessToken,
      });
    }
    const socket = yield* openSocket(selected, false);
    if (Result.isFailure(socket)) {
      if (endpoint === undefined || socket.failure._tag === "ConnectionBlockedError") {
        yield* tokenLock.withPermits(1)(
          removeRejectedToken(input.expectedEnvironmentId, selected.token.accessToken),
        );
      }
      return yield* mapDpopSocketError(socket.failure, connectionMethod);
    }
    yield* assertSession(selected.identity);
    return socket.success;
  });

  const recoverWebSocketAuth: RemoteEnvironmentAuthorization["Service"]["recoverWebSocketAuth"] =
    Effect.fn("clientRuntime.connection.remote.recoverWebSocketAuth")(function* ({
      prepared,
      failure,
    }) {
      const auth = prepared.httpAuthorization;
      const wsAuthMode = prepared.wsAuthMode;
      if (auth === null || wsAuthMode === undefined) {
        return yield* failure;
      }
      const via = prepared.target._tag === "RelayConnectionTarget" ? "relay" : "direct";
      const connectionMethod: ClientConnectionMethod =
        prepared.target._tag === "SshConnectionTarget" ? "ssh" : via;
      const wsBaseUrl = baseWsUrlFromSocketUrl(prepared.socketUrl);

      if (failure._tag === "ConnectionBlockedError") {
        if (auth._tag !== "Dpop") {
          return yield* failure;
        }
        if (auth.directConnection !== undefined) {
          const canRenew =
            failure.reason === "authentication" &&
            failure.failureCause !== "session_revoked" &&
            failure.failureCause !== "clock_skew" &&
            failure.failureCause !== "dpop_proof_rejected";
          if (!canRenew) {
            return yield* failure;
          }
          const renewed = yield* directDpopToken(auth.directConnection, auth.accessToken);
          const socket = yield* buildDirectOrFirstFrameDpopSocket(wsAuthMode, {
            wsBaseUrl,
            accessToken: renewed.accessToken,
            connectionMethod: "direct",
          });
          return {
            connection: {
              environmentId: prepared.environmentId,
              label: prepared.label,
              httpBaseUrl: prepared.httpBaseUrl,
              ...socket,
              ...(prepared.descriptor === undefined ? {} : { descriptor: prepared.descriptor }),
              httpAuthorization: directHttpAuthorization(auth.directConnection, renewed),
            },
            fellBackToTicket: false,
          };
        }
        if (prepared.dpopTokenFromCache === true) {
          const fresh = yield* getDpopToken({
            expectedEnvironmentId: prepared.environmentId,
            rejectedAccessToken: auth.accessToken,
          });
          const targetEndpoint =
            prepared.target._tag === "RelayConnectionTarget"
              ? fresh.token.endpoint
              : { httpBaseUrl: prepared.httpBaseUrl, wsBaseUrl };
          const socket = yield* buildDirectOrFirstFrameDpopSocket(wsAuthMode, {
            wsBaseUrl: targetEndpoint.wsBaseUrl,
            accessToken: fresh.token.accessToken,
            connectionMethod: via,
          });
          return {
            connection: {
              ...httpAuthorization(fresh.token, targetEndpoint.httpBaseUrl),
              ...socket,
              ...(fresh.descriptor !== undefined
                ? { descriptor: fresh.descriptor }
                : prepared.descriptor !== undefined
                  ? { descriptor: prepared.descriptor }
                  : {}),
            },
            fellBackToTicket: false,
          };
        }
        if (prepared.target._tag === "RelayConnectionTarget") {
          yield* tokenLock.withPermits(1)(
            removeRejectedToken(prepared.environmentId, auth.accessToken),
          );
        }
        return yield* failure;
      }

      if (failure._tag !== "ConnectionTransientError" || failure.reason !== "transport") {
        return yield* failure;
      }

      if (auth._tag === "Bearer") {
        const ticketUrl = yield* resolveRemoteWebSocketConnectionUrl({
          wsBaseUrl,
          httpBaseUrl: prepared.httpBaseUrl,
          bearerToken: auth.token,
          clientMetadata: presentation.metadata,
          connectionMethod,
          timeoutMs: WS_AUTH_RECOVERY_PROBE_TIMEOUT_MS,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);
        if (Result.isSuccess(ticketUrl)) {
          return {
            connection: {
              environmentId: prepared.environmentId,
              label: prepared.label,
              httpBaseUrl: prepared.httpBaseUrl,
              socketUrl: ticketUrl.success,
              ...(prepared.descriptor === undefined ? {} : { descriptor: prepared.descriptor }),
              httpAuthorization: auth,
            },
            fellBackToTicket: true,
          };
        }
        const mapped = mapRemoteEnvironmentError(ticketUrl.failure, connectionMethod);
        return yield* mapped._tag === "ConnectionBlockedError" &&
        (mapped.reason === "authentication" || mapped.reason === "permission")
          ? mapped
          : failure;
      }

      const probeDpopTicket = (
        accessToken: string,
        target: { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
        timeoutMs?: number,
      ) =>
        resolveRemoteDpopWebSocketConnectionUrl({
          wsBaseUrl: target.wsBaseUrl,
          httpBaseUrl: target.httpBaseUrl,
          accessToken,
          createProof: createSocketProof,
          clientMetadata: presentation.metadata,
          connectionMethod: via,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);

      const probeResult = yield* probeDpopTicket(
        auth.accessToken,
        { httpBaseUrl: prepared.httpBaseUrl, wsBaseUrl },
        WS_AUTH_RECOVERY_PROBE_TIMEOUT_MS,
      );
      if (Result.isSuccess(probeResult)) {
        return {
          connection: {
            environmentId: prepared.environmentId,
            label: prepared.label,
            httpBaseUrl: prepared.httpBaseUrl,
            socketUrl: probeResult.success,
            ...(prepared.descriptor === undefined ? {} : { descriptor: prepared.descriptor }),
            httpAuthorization: auth,
          },
          fellBackToTicket: true,
        };
      }

      const probeFailure = probeResult.failure;
      if (auth.directConnection !== undefined) {
        if (
          probeFailure._tag === "EnvironmentAuthInvalidError" &&
          probeFailure.reason === "invalid_credential" &&
          probeFailure.credentialFailureReason !== "session_revoked" &&
          probeFailure.dpopFailureReason === undefined
        ) {
          const renewed = yield* directDpopToken(auth.directConnection, auth.accessToken);
          const renewedTicket = yield* probeDpopTicket(renewed.accessToken, {
            httpBaseUrl: prepared.httpBaseUrl,
            wsBaseUrl,
          });
          if (Result.isSuccess(renewedTicket)) {
            return {
              connection: {
                environmentId: prepared.environmentId,
                label: prepared.label,
                httpBaseUrl: prepared.httpBaseUrl,
                socketUrl: renewedTicket.success,
                ...(prepared.descriptor === undefined ? {} : { descriptor: prepared.descriptor }),
                httpAuthorization: directHttpAuthorization(auth.directConnection, renewed),
              },
              fellBackToTicket: false,
            };
          }
          return yield* mapDpopSocketError(renewedTicket.failure, "direct");
        }
        const mapped = mapDpopSocketError(probeFailure, "direct");
        return yield* mapped._tag === "ConnectionBlockedError" &&
        (mapped.reason === "authentication" || mapped.reason === "permission")
          ? mapped
          : failure;
      }

      if (
        prepared.dpopTokenFromCache === true &&
        (probeFailure._tag === "EnvironmentAuthInvalidError" ||
          prepared.target._tag === "RelayConnectionTarget")
      ) {
        const fresh = yield* getDpopToken({
          expectedEnvironmentId: prepared.environmentId,
          rejectedAccessToken: auth.accessToken,
        });
        const targetEndpoint =
          prepared.target._tag === "RelayConnectionTarget"
            ? fresh.token.endpoint
            : { httpBaseUrl: prepared.httpBaseUrl, wsBaseUrl };
        const freshTicket = yield* probeDpopTicket(fresh.token.accessToken, targetEndpoint);
        if (Result.isSuccess(freshTicket)) {
          return {
            connection: {
              ...httpAuthorization(fresh.token, targetEndpoint.httpBaseUrl),
              socketUrl: freshTicket.success,
              ...(fresh.descriptor !== undefined
                ? { descriptor: fresh.descriptor }
                : prepared.descriptor !== undefined
                  ? { descriptor: prepared.descriptor }
                  : {}),
            },
            fellBackToTicket: false,
          };
        }
        return yield* mapDpopSocketError(freshTicket.failure, via);
      }

      if (probeFailure._tag === "EnvironmentAuthInvalidError") {
        if (prepared.target._tag === "RelayConnectionTarget") {
          yield* tokenLock.withPermits(1)(
            removeRejectedToken(prepared.environmentId, auth.accessToken),
          );
        }
        return yield* mapRemoteDpopEnvironmentError(probeFailure, via);
      }
      const mapped = mapDpopSocketError(probeFailure, via);
      return yield* mapped._tag === "ConnectionBlockedError" &&
      (mapped.reason === "authentication" || mapped.reason === "permission")
        ? mapped
        : failure;
    });

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    recoverWebSocketAuth,
    rememberTicketFallback: Effect.fn("RemoteEnvironmentAuthorization.rememberTicketFallback")(
      (httpBaseUrl: string) =>
        Effect.sync(() => {
          ticketFallbackOrigins.add(originKey(httpBaseUrl));
        }),
    ),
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
        const credential = yield* directDpopToken(connection, rejectedAccessToken);
        return directHttpAuthorization(connection, credential);
      },
    ),
    // The relay tracer must wrap span creation, not just the token request.
    authorizeDpopHttp: Effect.fnUntraced(function* (input) {
      return yield* getDpopToken(input).pipe(
        Effect.map(({ token }) => httpAuthorization(token)),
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
            ? getDpopToken({ expectedEnvironmentId: input.expectedEnvironmentId }).pipe(
                Effect.map(({ token }) => token.expiresAtEpochMs),
              )
            : directDpopToken(direct).pipe(Effect.map((credential) => credential.expiresAtEpochMs))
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
