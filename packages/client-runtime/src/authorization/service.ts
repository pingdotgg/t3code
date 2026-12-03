import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import { AuthAccessTokenType, connectDeviceVerificationCode } from "@t3tools/contracts/auth";
import { EnvironmentId, type ClientConnectionMethod } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  exchangeRemoteDpopAccessToken,
  type RemoteEnvironmentAuthError,
  resolveRemoteDpopWebSocketConnectionUrl,
  resolveRemoteWebSocketConnectionUrl,
  resolveRemoteWebSocketHeaderConnection,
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
import { addressKeepsItsHost, isNearbyAddress } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { WebSocketUpgradeHeaders } from "../rpc/session.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  /** Missing when the socket opens without an HTTP descriptor read; validated from `ServerConfig`. */
  readonly label?: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /**
   * True when a TLS (`https:`/`wss:`) or loopback route skipped `GET /.well-known/t3/environment`
   * so the socket can open immediately and validate `environmentId` directly from `ServerConfig`.
   */
  readonly skipDescriptor?: true;
  /** True when a cached relay token was signed locally without contacting the endpoint yet. */
  readonly fromCachedRelayToken?: true;
}

interface RemoteSocket {
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
}

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Send authorization directly on the WebSocket upgrade instead of minting a ticket first.
   * Prefer providing `WebSocketUpgradeHeaders`; kept for compatibility with existing callers.
   */
  readonly directWebSocketHeaders?: boolean;
}

interface SocketCredentialOptions {
  /**
   * Asks the host for a socket ticket even where upgrade headers could carry the
   * credential, so the host has checked the credential when this returns.
   */
  readonly ticket?: boolean | undefined;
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
      readonly ticket?: SocketCredentialOptions["ticket"];
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * The access token is not bound to an origin, and each proof is minted
       * for the URL it signs, so a token from the relay also works on the
       * environment's LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly ticket?: SocketCredentialOptions["ticket"];
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly connectionId: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly ticket?: SocketCredentialOptions["ticket"];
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
     * Sends this host's socket credential in a ticket instead of upgrade headers, for this
     * session. The driver sets it when a header upgrade is refused and clears it again
     * when the ticket shows the credential itself was the problem.
     */
    readonly setUpgradeHeadersRefused?: (
      httpBaseUrl: string,
      refused: boolean,
    ) => Effect.Effect<void>;
    /** Drops a cached relay token when its skipped-descriptor socket fails to reach or validate the host. */
    readonly evictCachedDpopToken?: (
      environmentId: EnvironmentId,
      accessToken: string,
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
  }
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const CACHED_ENDPOINT_SOCKET_TIMEOUT_MS = 3_000;
const DPOP_AUTHORIZATION_TIMEOUT_MS = 30_000;
const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_DESCRIPTOR_TIMEOUT_MS = 3_000;
const DEFAULT_DIRECT_DESCRIPTOR_TIMEOUT_MS = 10_000;
// Evicts a half-open OS keep-alive socket on foreground resume without aborting non-idempotent RPCs.
const FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS = 500;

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
  fastKeepAliveEviction = false,
) {
  const totalTimeoutMs = timeoutMs ?? DEFAULT_DIRECT_DESCRIPTOR_TIMEOUT_MS;
  const descriptor =
    fastKeepAliveEviction && totalTimeoutMs > FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS
      ? yield* fetchRemoteEnvironmentDescriptor({
          httpBaseUrl,
          timeoutMs: FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS,
        }).pipe(
          Effect.catchTags({
            RemoteEnvironmentAuthTimeoutError: () =>
              fetchRemoteEnvironmentDescriptor({
                httpBaseUrl,
                timeoutMs: totalTimeoutMs - FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS,
              }),
          }),
          Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)),
        )
      : yield* fetchRemoteEnvironmentDescriptor({
          httpBaseUrl,
          timeoutMs: totalTimeoutMs,
        }).pipe(Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)));
  return descriptor;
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
  const upgradeHeaders =
    (yield* WebSocketUpgradeHeaders) || options.directWebSocketHeaders === true;
  const headerRefusingHosts = new Set<string>();
  const sendsUpgradeHeaders = (httpBaseUrl: string, { ticket }: SocketCredentialOptions) =>
    upgradeHeaders && ticket !== true && !headerRefusingHosts.has(httpBaseUrl);
  // Key-bound DPoP credentials over TLS or loopback can open the socket directly; the open WS's
  // first ServerConfig validates environmentId and protocol compatibility. Reusable Bearer tokens
  // and plain non-loopback http: MUST always verify GET /.well-known/t3/environment first.
  const opensBeforeDescriptor = (httpBaseUrl: string, credentialOptions: SocketCredentialOptions) =>
    sendsUpgradeHeaders(httpBaseUrl, credentialOptions) && addressKeepsItsHost(httpBaseUrl);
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
              upgradeHeaders,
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

  const described = (descriptor: ExecutionEnvironmentDescriptor) => ({
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    descriptor,
  });

  const consumeFreshCheckedDescriptor = Effect.fnUntraced(function* (
    httpBaseUrl: string,
    expectedEnvironmentId: EnvironmentId,
  ) {
    const checked = checkedDescriptors.get(httpBaseUrl);
    checkedDescriptors.delete(httpBaseUrl);
    if (
      checked !== undefined &&
      checked.descriptor.environmentId === expectedEnvironmentId &&
      (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
    ) {
      return checked.descriptor;
    }
    return undefined;
  });

  // Only key-bound DPoP endpoints may skip the HTTP descriptor read on TLS/loopback.
  const describeDirectEndpoint = Effect.fnUntraced(function* (input: {
    readonly expectedEnvironmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly connectionMethod: ClientConnectionMethod;
    readonly ticket?: SocketCredentialOptions["ticket"];
  }) {
    if (opensBeforeDescriptor(input.httpBaseUrl, input)) {
      const checked = yield* consumeFreshCheckedDescriptor(
        input.httpBaseUrl,
        input.expectedEnvironmentId,
      );
      return checked !== undefined
        ? described(checked)
        : { environmentId: input.expectedEnvironmentId, skipDescriptor: true as const };
    }
    return described(yield* verifyDirectEndpoint(input));
  });

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(
    function* (input: {
      readonly expectedEnvironmentId: Parameters<
        RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]
      >[0]["expectedEnvironmentId"];
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly ticket?: SocketCredentialOptions["ticket"];
    }) {
      // Reusable Bearer tokens must verify the destination environmentId before sending credentials.
      const description = described(yield* verifyDirectEndpoint(input));
      const socket: RemoteSocket = sendsUpgradeHeaders(input.httpBaseUrl, input)
        ? yield* resolveRemoteWebSocketHeaderConnection({
            wsBaseUrl: input.wsBaseUrl,
            credential: { _tag: "Bearer", token: input.bearerToken },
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
        ...description,
        httpBaseUrl: input.httpBaseUrl,
        ...socket,
        httpAuthorization: {
          _tag: "Bearer" as const,
          token: input.bearerToken,
        },
      } satisfies AuthorizedRemoteEnvironment;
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

  /** A ticket request when the platform socket cannot carry the credential in its headers. */
  const openDpopSocket = Effect.fn("clientRuntime.connection.remote.openDpopSocket")(
    function* (input: {
      readonly endpoint: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly accessToken: string;
      readonly connectionMethod: "relay" | "direct";
      readonly timeoutMs?: number;
      readonly ticket: SocketCredentialOptions["ticket"];
    }) {
      if (sendsUpgradeHeaders(input.endpoint.httpBaseUrl, input)) {
        return yield* resolveRemoteWebSocketHeaderConnection({
          wsBaseUrl: input.endpoint.wsBaseUrl,
          credential: {
            _tag: "Dpop",
            accessToken: input.accessToken,
            createProof: createSocketProof,
          },
          clientMetadata: presentation.metadata,
          connectionMethod: input.connectionMethod,
        });
      }
      const socketUrl = yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: input.endpoint.wsBaseUrl,
        httpBaseUrl: input.endpoint.httpBaseUrl,
        accessToken: input.accessToken,
        createProof: createSocketProof,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
      return { socketUrl } satisfies RemoteSocket;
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
      const descriptorInput = {
        expectedEnvironmentId: input.expectedEnvironmentId,
        httpBaseUrl: input.httpBaseUrl,
        connectionMethod: "direct" as const,
        ticket: input.ticket,
      };
      const description = opensBeforeDescriptor(input.httpBaseUrl, input)
        ? yield* describeDirectEndpoint(descriptorInput)
        : (yield* Effect.all(
            [
              describeDirectEndpoint(descriptorInput),
              // Pre-warm the local DPoP keypair while the plain-HTTP descriptor check is in flight
              // so proof signing starts immediately after host verification without sending credentials early.
              signer.thumbprint.pipe(Effect.ignore),
            ],
            { concurrency: "unbounded" },
          ))[0];
      const connection = { connectionId: input.connectionId, httpBaseUrl: input.httpBaseUrl };
      const openSocket = (credential: DpopConnectionCredential) =>
        openDpopSocket({
          endpoint: input,
          accessToken: credential.accessToken,
          connectionMethod: "direct",
          ticket: input.ticket,
        }).pipe(Effect.result);
      let credential = yield* directDpopToken(connection);
      let socket = yield* openSocket(credential);
      // A token the host refuses before its expiry, such as after a clock jump, renews once.
      if (Result.isFailure(socket) && socket.failure._tag === "EnvironmentAuthInvalidError") {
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
        ...description,
        httpBaseUrl: input.httpBaseUrl,
        ...socket.success,
        httpAuthorization: directHttpAuthorization(connection, credential),
      } satisfies AuthorizedRemoteEnvironment;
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
    const directDescription =
      endpoint === undefined
        ? undefined
        : yield* describeDirectEndpoint({
            expectedEnvironmentId: input.expectedEnvironmentId,
            httpBaseUrl: endpoint.httpBaseUrl,
            connectionMethod: "direct",
            ticket: input.ticket,
          });
    // Omit stale cached token.label so deferred/skipped relay authorization uses the catalog label
    // provisionally and always updates to the validated descriptor/ServerConfig label.
    const authorized = (
      token: TokenStore.RemoteDpopAccessToken,
      socket: RemoteSocket,
      description:
        | ReturnType<typeof described>
        | { readonly environmentId: EnvironmentId; readonly skipDescriptor: true },
      fromCachedRelayToken: boolean,
    ): AuthorizedRemoteEnvironment => {
      const { label: _cachedTokenLabel, ...httpAuth } = httpAuthorization(
        token,
        endpoint?.httpBaseUrl,
      );
      return {
        ...httpAuth,
        ...socket,
        ...description,
        ...(fromCachedRelayToken ? { fromCachedRelayToken: true as const } : {}),
      };
    };
    // A cached token comes without a descriptor. When ticket mode runs, the descriptor read
    // runs beside the ticket request; when upgrade headers skip the descriptor on TLS/loopback,
    // the socket validates environmentId directly from ServerConfig.
    const openSocket = Effect.fnUntraced(function* (
      issued: IssuedDpopToken,
      fromCache: boolean,
      timeoutMs?: number,
    ) {
      const targetEndpoint = endpoint ?? issued.token.endpoint;
      const socket = openDpopSocket({
        endpoint: targetEndpoint,
        accessToken: issued.token.accessToken,
        connectionMethod,
        ticket: input.ticket,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }).pipe(Effect.result);
      const known =
        directDescription ??
        (issued.descriptor !== undefined
          ? described(issued.descriptor)
          : opensBeforeDescriptor(targetEndpoint.httpBaseUrl, input)
            ? { environmentId: input.expectedEnvironmentId, skipDescriptor: true as const }
            : undefined);
      const skippedCachedRelay =
        fromCache && endpoint === undefined && known !== undefined && "skipDescriptor" in known;
      if (known !== undefined) {
        return Result.map(yield* socket, (opened) =>
          authorized(issued.token, opened, known, skippedCachedRelay),
        );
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
      return Result.succeed(
        authorized(issued.token, opened.success, described(yield* Fiber.join(reading)), false),
      );
    });
    let selected = yield* getDpopToken(input);
    if (selected.fromCache) {
      const cachedSocket = yield* openSocket(selected, true, CACHED_ENDPOINT_SOCKET_TIMEOUT_MS);
      if (Result.isSuccess(cachedSocket)) {
        yield* assertSession(selected.identity);
        return cachedSocket.success;
      }
      if (cachedSocket.failure._tag === "ConnectionBlockedError") {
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

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    setUpgradeHeadersRefused: Effect.fnUntraced(function* (httpBaseUrl, refused) {
      yield* Effect.sync(() => {
        if (refused) headerRefusingHosts.add(httpBaseUrl);
        else headerRefusingHosts.delete(httpBaseUrl);
      });
    }),
    evictCachedDpopToken: Effect.fnUntraced(function* (environmentId, accessToken) {
      yield* tokenLock
        .withPermits(1)(removeRejectedToken(environmentId, accessToken))
        .pipe(Effect.ignore);
    }),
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
      for (;;) {
        if (direct === undefined && now >= expiresAtEpochMs) break;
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

export const make = makeWithOptions();

export const layerWithOptions = (options: RemoteEnvironmentAuthorizationOptions = {}) =>
  Layer.effect(RemoteEnvironmentAuthorization, makeWithOptions(options));

export const layer = layerWithOptions();
