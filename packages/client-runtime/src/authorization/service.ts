import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import {
  AuthAccessTokenType,
  connectDeviceVerificationCode,
  type ClientConnectionMethod,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  exchangeRemoteDpopAccessToken,
  type RemoteEnvironmentAuthError,
  resolveDirectBearerWebSocketConnection,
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
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import { isNearbyAddress } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { EnvironmentQueryStore } from "../state/queryPersistence.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  readonly descriptorFromCache?: boolean;
}

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Send Bearer authorization directly on the WebSocket upgrade instead of minting a ticket first.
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
      readonly allowSavedDescriptor?: boolean;
      readonly allowPersistedCache?: boolean;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * The access token is not bound to an origin, and each proof is minted
       * for the URL it signs, so a token from the relay also works on the
       * environment's LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly allowSavedDescriptor?: boolean;
      readonly allowPersistedCache?: boolean;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly connectionId: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly allowSavedDescriptor?: boolean;
      readonly allowPersistedCache?: boolean;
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
    /** Records a verified HTTPS descriptor so later connects and reconnects skip GET descriptor. */
    readonly rememberVerifiedDescriptor: (
      httpBaseUrl: string,
      descriptor: ExecutionEnvironmentDescriptor,
    ) => Effect.Effect<void>;
    /** Drops a cached HTTPS descriptor (and skips persisted cache until re-verified). */
    readonly forgetVerifiedDescriptor: (
      expectedEnvironmentId: EnvironmentId,
      httpBaseUrl: string,
    ) => Effect.Effect<void>;
    /** Reads a verified HTTPS descriptor from memory or persisted server-config cache. */
    readonly readSavedDescriptor: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly allowPersistedCache: boolean;
    }) => Effect.Effect<Option.Option<ExecutionEnvironmentDescriptor>>;
    /**
     * Re-checks the descriptor after a connect that skipped it fails, so a re-paired or
     * protocol-incompatible server reports its real blocked reason instead of an auth/socket error.
     */
    readonly diagnoseCachedDescriptorFailure: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly cause: ConnectionAttemptError;
    }) => Effect.Effect<never, ConnectionAttemptError>;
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
const DESCRIPTOR_DIAGNOSIS_TIMEOUT_MS = 3_000;

function normalizedHttpsOrigin(httpBaseUrl: string): string | null {
  try {
    const url = new URL(httpBaseUrl);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function savedDescriptorKey(environmentId: EnvironmentId, origin: string): string {
  return `${environmentId}\0${origin}`;
}

function persistedDescriptorKey(origin: string): string {
  return `verified-descriptor:${origin}`;
}

const persistedDescriptorCodec = Schema.fromJsonString(
  Schema.toCodecJson(ExecutionEnvironmentDescriptor),
);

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
  const cacheStore = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
  const queryStore = yield* EnvironmentQueryStore;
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
  // HTTPS origins prove host identity via TLS, so a compatible descriptor verified from
  // that origin can be reused across reconnects and relaunches, then re-checked on initialConfig
  // or on any connect failure. Plain HTTP origins are never cached here.
  const verifiedDescriptors = new Map<string, ExecutionEnvironmentDescriptor>();
  const persistedDescriptors = new Map<string, string>();
  const skipPersistedDescriptor = new Set<string>();

  const persistDescriptorPayload = (
    environmentId: EnvironmentId,
    origin: string,
    payload: string,
  ) =>
    queryStore === null
      ? Effect.void
      : queryStore.save(environmentId, persistedDescriptorKey(origin), payload);

  const rememberVerifiedDescriptor = Effect.fnUntraced(function* (
    httpBaseUrl: string,
    descriptor: ExecutionEnvironmentDescriptor,
  ) {
    const origin = normalizedHttpsOrigin(httpBaseUrl);
    if (origin === null) return;
    const key = savedDescriptorKey(descriptor.environmentId, origin);
    const originSuffix = `\0${origin}`;
    for (const [existingKey, existing] of verifiedDescriptors.entries()) {
      if (existingKey !== key && existingKey.endsWith(originSuffix)) {
        verifiedDescriptors.delete(existingKey);
        persistedDescriptors.delete(existingKey);
        skipPersistedDescriptor.add(existingKey);
        yield* persistDescriptorPayload(existing.environmentId, origin, "");
      }
    }
    if (orchestrationProtocolCompatibilityError(descriptor) !== null) {
      verifiedDescriptors.delete(key);
      persistedDescriptors.delete(key);
      skipPersistedDescriptor.add(key);
      yield* persistDescriptorPayload(descriptor.environmentId, origin, "");
      return;
    }
    verifiedDescriptors.set(key, descriptor);
    skipPersistedDescriptor.delete(key);
    if (queryStore !== null) {
      const encoded = yield* Schema.encodeEffect(persistedDescriptorCodec)(descriptor).pipe(
        Effect.option,
      );
      if (Option.isSome(encoded) && persistedDescriptors.get(key) !== encoded.value) {
        persistedDescriptors.set(key, encoded.value);
        yield* persistDescriptorPayload(descriptor.environmentId, origin, encoded.value);
      }
    }
  });

  const forgetVerifiedDescriptor = Effect.fnUntraced(function* (
    expectedEnvironmentId: EnvironmentId,
    httpBaseUrl: string,
  ) {
    checkedDescriptors.delete(httpBaseUrl);
    const origin = normalizedHttpsOrigin(httpBaseUrl);
    if (origin === null) return;
    const key = savedDescriptorKey(expectedEnvironmentId, origin);
    verifiedDescriptors.delete(key);
    persistedDescriptors.delete(key);
    skipPersistedDescriptor.add(key);
    yield* persistDescriptorPayload(expectedEnvironmentId, origin, "");
  });

  const readSavedDescriptor = Effect.fnUntraced(function* (input: {
    readonly expectedEnvironmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly allowPersistedCache: boolean;
  }): Effect.fn.Return<Option.Option<ExecutionEnvironmentDescriptor>> {
    const origin = normalizedHttpsOrigin(input.httpBaseUrl);
    if (origin === null) return Option.none();
    const key = savedDescriptorKey(input.expectedEnvironmentId, origin);
    const memory = verifiedDescriptors.get(key);
    if (
      memory !== undefined &&
      memory.environmentId === input.expectedEnvironmentId &&
      orchestrationProtocolCompatibilityError(memory) === null
    ) {
      return Option.some(memory);
    }
    if (skipPersistedDescriptor.has(key)) {
      return Option.none();
    }
    if (queryStore !== null) {
      const stored = yield* queryStore.load(
        input.expectedEnvironmentId,
        persistedDescriptorKey(origin),
      );
      if (Option.isSome(stored) && stored.value.length > 0) {
        const decoded = yield* Schema.decodeEffect(persistedDescriptorCodec)(stored.value).pipe(
          Effect.option,
        );
        if (
          Option.isSome(decoded) &&
          decoded.value.environmentId === input.expectedEnvironmentId &&
          orchestrationProtocolCompatibilityError(decoded.value) === null
        ) {
          verifiedDescriptors.set(key, decoded.value);
          persistedDescriptors.set(key, stored.value);
          return Option.some(decoded.value);
        }
      }
    }
    if (!input.allowPersistedCache || Option.isNone(cacheStore)) {
      return Option.none();
    }
    const cachedConfig = yield* cacheStore.value
      .loadServerConfig(input.expectedEnvironmentId)
      .pipe(Effect.catch(() => Effect.succeedNone));
    if (Option.isNone(cachedConfig)) return Option.none();
    const descriptor = cachedConfig.value.environment;
    if (
      descriptor.environmentId !== input.expectedEnvironmentId ||
      orchestrationProtocolCompatibilityError(descriptor) !== null
    ) {
      return Option.none();
    }
    verifiedDescriptors.set(key, descriptor);
    return Option.some(descriptor);
  });

  const diagnoseCachedDescriptorFailure = Effect.fn(
    "clientRuntime.connection.remote.diagnoseCachedDescriptorFailure",
  )(function* (input: {
    readonly expectedEnvironmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly connectionMethod: ClientConnectionMethod;
    readonly cause: ConnectionAttemptError;
  }): Effect.fn.Return<never, ConnectionAttemptError> {
    yield* forgetVerifiedDescriptor(input.expectedEnvironmentId, input.httpBaseUrl);
    const fresh = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: input.httpBaseUrl,
      timeoutMs: DESCRIPTOR_DIAGNOSIS_TIMEOUT_MS,
      hedge: false,
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.option);
    if (Option.isSome(fresh)) {
      if (fresh.value.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: fresh.value.environmentId,
        });
      }
      const compatibilityError = orchestrationProtocolCompatibilityError(fresh.value);
      if (compatibilityError !== null) {
        return yield* compatibilityError;
      }
      yield* rememberVerifiedDescriptor(input.httpBaseUrl, fresh.value);
    }
    return yield* input.cause;
  });

  const diagnoseIfCached = <A>(
    fromCache: boolean,
    expectedEnvironmentId: EnvironmentId,
    httpBaseUrl: string,
    connectionMethod: ClientConnectionMethod,
    effect: Effect.Effect<A, ConnectionAttemptError>,
  ): Effect.Effect<A, ConnectionAttemptError> =>
    fromCache
      ? effect.pipe(
          Effect.catchIf(
            (cause) =>
              !(
                cause._tag === "ConnectionTransientError" &&
                (cause.reason === "network" || cause.reason === "timeout")
              ),
            (cause) =>
              diagnoseCachedDescriptorFailure({
                expectedEnvironmentId,
                httpBaseUrl,
                connectionMethod,
                cause,
              }),
          ),
        )
      : effect;

  /**
   * A saved LAN address can belong to another machine on a different network.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly allowSavedDescriptor?: boolean;
      readonly allowPersistedCache?: boolean;
    }): Effect.fn.Return<
      { readonly descriptor: ExecutionEnvironmentDescriptor; readonly fromCache: boolean },
      ConnectionAttemptError
    > {
      const checked = checkedDescriptors.get(input.httpBaseUrl);
      checkedDescriptors.delete(input.httpBaseUrl);
      // A remembered mismatch still reads again, so a host that answers for the
      // right environment a moment later is not blocked.
      if (
        checked !== undefined &&
        checked.descriptor.environmentId === input.expectedEnvironmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
      ) {
        return { descriptor: checked.descriptor, fromCache: false };
      }
      if (input.allowSavedDescriptor !== false) {
        const saved = yield* readSavedDescriptor({
          expectedEnvironmentId: input.expectedEnvironmentId,
          httpBaseUrl: input.httpBaseUrl,
          allowPersistedCache: input.allowPersistedCache ?? false,
        });
        if (Option.isSome(saved)) {
          return { descriptor: saved.value, fromCache: true };
        }
      }
      const descriptor = yield* fetchDescriptor(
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
      yield* rememberVerifiedDescriptor(input.httpBaseUrl, descriptor);
      return { descriptor, fromCache: false };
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
      readonly allowSavedDescriptor?: boolean;
      readonly allowPersistedCache?: boolean;
    }) {
      const { descriptor, fromCache } = yield* verifyDirectEndpoint(input);
      const socket = yield* diagnoseIfCached(
        fromCache,
        input.expectedEnvironmentId,
        input.httpBaseUrl,
        input.connectionMethod,
        options.directWebSocketHeaders === true
          ? resolveDirectBearerWebSocketConnection({
              wsBaseUrl: input.wsBaseUrl,
              bearerToken: input.bearerToken,
              clientMetadata: presentation.metadata,
              connectionMethod: input.connectionMethod,
            })
          : resolveRemoteWebSocketConnectionUrl({
              wsBaseUrl: input.wsBaseUrl,
              httpBaseUrl: input.httpBaseUrl,
              bearerToken: input.bearerToken,
              clientMetadata: presentation.metadata,
              connectionMethod: input.connectionMethod,
            }).pipe(
              Effect.map((socketUrl) => ({ socketUrl })),
              Effect.mapError((error) => mapRemoteEnvironmentError(error, input.connectionMethod)),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            ),
      );
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        ...socket,
        descriptor,
        ...(fromCache ? { descriptorFromCache: true } : {}),
        httpAuthorization: {
          _tag: "Bearer" as const,
          token: input.bearerToken,
        },
      };
    },
  );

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
      yield* rememberVerifiedDescriptor(bootstrap.endpoint.httpBaseUrl, descriptor);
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
      const { descriptor, fromCache } = yield* verifyDirectEndpoint({
        expectedEnvironmentId: input.expectedEnvironmentId,
        httpBaseUrl: input.httpBaseUrl,
        connectionMethod: "direct",
        ...(input.allowSavedDescriptor === undefined
          ? {}
          : { allowSavedDescriptor: input.allowSavedDescriptor }),
        ...(input.allowPersistedCache === undefined
          ? {}
          : { allowPersistedCache: input.allowPersistedCache }),
      });
      const connection = { connectionId: input.connectionId, httpBaseUrl: input.httpBaseUrl };
      const openSocket = (credential: DpopConnectionCredential) =>
        resolveRemoteDpopWebSocketConnectionUrl({
          wsBaseUrl: input.wsBaseUrl,
          httpBaseUrl: input.httpBaseUrl,
          accessToken: credential.accessToken,
          createProof: (proof) =>
            signer
              .createProof(proof)
              .pipe(
                Effect.mapError(
                  proofError(msg("Could not create the websocket authorization proof.")),
                ),
              ),
          clientMetadata: presentation.metadata,
          connectionMethod: "direct",
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);
      const { credential, socketUrl } = yield* diagnoseIfCached(
        fromCache,
        input.expectedEnvironmentId,
        input.httpBaseUrl,
        "direct",
        Effect.gen(function* () {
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
          return { credential, socketUrl: socket.success };
        }),
      );
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        httpBaseUrl: input.httpBaseUrl,
        socketUrl,
        descriptor,
        ...(fromCache ? { descriptorFromCache: true } : {}),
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
    const verifiedDirect =
      endpoint === undefined
        ? undefined
        : yield* verifyDirectEndpoint({
            expectedEnvironmentId: input.expectedEnvironmentId,
            httpBaseUrl: endpoint.httpBaseUrl,
            connectionMethod: "direct",
            ...(input.allowSavedDescriptor === undefined
              ? {}
              : { allowSavedDescriptor: input.allowSavedDescriptor }),
            ...(input.allowPersistedCache === undefined
              ? {}
              : { allowPersistedCache: input.allowPersistedCache }),
          });
    const directDescriptor = verifiedDirect?.descriptor;
    const directFromCache = verifiedDirect?.fromCache ?? false;
    const authorized = (
      token: TokenStore.RemoteDpopAccessToken,
      socketUrl: string,
      descriptor: ExecutionEnvironmentDescriptor,
      descriptorFromCache = false,
    ) => ({
      ...httpAuthorization(token, endpoint?.httpBaseUrl),
      socketUrl,
      descriptor,
      ...(descriptorFromCache ? { descriptorFromCache: true } : {}),
    });
    // A cached token comes without a descriptor. Reuse a saved verified HTTPS descriptor
    // when available; otherwise run the descriptor read beside the ticket request.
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
      const socket = createDpopSocketUrl(issued.token, timeoutMs, endpoint).pipe(Effect.result);
      const known = directDescriptor ?? issued.descriptor;
      if (known !== undefined) {
        return Result.map(yield* socket, (socketUrl) =>
          authorized(
            issued.token,
            socketUrl,
            known,
            directDescriptor !== undefined && directFromCache,
          ),
        );
      }
      if (input.allowSavedDescriptor !== false) {
        const saved = yield* readSavedDescriptor({
          expectedEnvironmentId: input.expectedEnvironmentId,
          httpBaseUrl: issued.token.endpoint.httpBaseUrl,
          allowPersistedCache: input.allowPersistedCache ?? true,
        });
        if (Option.isSome(saved)) {
          return Result.map(yield* socket, (socketUrl) =>
            authorized(issued.token, socketUrl, saved.value, true),
          );
        }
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
      yield* rememberVerifiedDescriptor(issued.token.endpoint.httpBaseUrl, descriptor);
      return Result.succeed(authorized(issued.token, opened.success, descriptor));
    });
    let selected = yield* getDpopToken(input);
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
        const mapped = mapDpopSocketError(cachedSocket.failure, connectionMethod);
        return yield* diagnoseIfCached(
          directFromCache,
          input.expectedEnvironmentId,
          endpoint.httpBaseUrl,
          "direct",
          Effect.fail(mapped),
        );
      }
      yield* assertSession(selected.identity);
      selected = yield* getDpopToken({
        ...input,
        rejectedAccessToken: selected.token.accessToken,
      });
    }
    const socket = yield* openSocket(selected);
    if (Result.isFailure(socket)) {
      if (endpoint === undefined || socket.failure._tag === "ConnectionBlockedError") {
        yield* tokenLock.withPermits(1)(
          removeRejectedToken(input.expectedEnvironmentId, selected.token.accessToken),
        );
      }
      const mapped = mapDpopSocketError(socket.failure, connectionMethod);
      if (endpoint !== undefined && directFromCache) {
        return yield* diagnoseIfCached(
          true,
          input.expectedEnvironmentId,
          endpoint.httpBaseUrl,
          "direct",
          Effect.fail(mapped),
        );
      }
      return yield* mapped;
    }
    yield* assertSession(selected.identity);
    return socket.success;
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
      yield* rememberVerifiedDescriptor(httpBaseUrl, descriptor.value);
    }),
    rememberVerifiedDescriptor,
    forgetVerifiedDescriptor,
    readSavedDescriptor,
    diagnoseCachedDescriptorFailure,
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
