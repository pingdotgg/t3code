import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import { AuthAccessTokenType, connectDeviceVerificationCode } from "@t3tools/contracts/auth";
import { type ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  buildBearerWebSocketConnectionUrl,
  buildDpopWebSocketConnectionUrl,
  exchangeRemoteDpopAccessToken,
  issueRemoteDpopWebSocketTicket,
  issueRemoteWebSocketTicket,
  type RemoteEnvironmentAuthError,
  resolveDirectBearerWebSocketConnection,
  resolveDirectDpopWebSocketConnection,
} from "./remote.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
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
import * as ConnectionWakeups from "../connection/wakeups.ts";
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
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import {
  DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";

export interface AuthorizationFastPathUsage {
  readonly usedCachedDescriptor: boolean;
  readonly usedCachedTicket: boolean;
  readonly usedDirectHeaders: boolean;
}

export interface AuthorizationRequestOptions {
  /** Attempt-scoped descriptor already verified by a route check (never persisted for plain HTTP). */
  readonly verifiedDescriptor?: ExecutionEnvironmentDescriptor;
  /** Reuse verified HTTPS descriptors and RAM-only RPC wsTickets when the caller self-heals on pre-open failure. */
  readonly fastPath?: boolean;
  /** Force fresh descriptor verification and fresh ticket minting (disables direct WS headers and RAM caches). */
  readonly bypassFastPath?: boolean;
  /** Records which pre-WS HTTP shortcuts this authorization took. */
  readonly onFastPath?: (usage: AuthorizationFastPathUsage) => void;
}

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export interface RemoteEnvironmentAuthorizationOptions {
  /**
   * Send Bearer or DPoP authorization directly on the WebSocket upgrade instead of minting a ticket first.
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
    readonly authorizeBearer: (
      input: {
        readonly expectedEnvironmentId: EnvironmentId;
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly bearerToken: string;
        readonly connectionMethod: ClientConnectionMethod;
      } & AuthorizationRequestOptions,
    ) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (
      input: {
        readonly expectedEnvironmentId: EnvironmentId;
        /**
         * The access token is not bound to an origin, and each proof is minted
         * for the URL it signs, so a token from the relay also works on the
         * environment's LAN or tailnet address.
         */
        readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      } & AuthorizationRequestOptions,
    ) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /** A saved address paired with this device's DPoP key, which renews with the host itself. */
    readonly authorizeDirectDpop: (
      input: {
        readonly expectedEnvironmentId: EnvironmentId;
        readonly connectionId: string;
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
      } & AuthorizationRequestOptions,
    ) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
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
    /** Clears RAM-only wsTicket, verified HTTPS descriptor, and checked-descriptor caches. */
    readonly evictConnectionCaches: (input?: {
      readonly environmentId?: EnvironmentId;
      readonly httpBaseUrl?: string;
      readonly kind?: "bearer" | "dpop";
    }) => Effect.Effect<void>;
    readonly lookupVerifiedHttpsDescriptor: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly credentialHash?: string;
      readonly allowSameOriginCookiePrimary?: boolean;
    }) => Effect.Effect<Option.Option<ExecutionEnvironmentDescriptor>>;
    readonly rememberVerifiedHttpsDescriptor: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly descriptor: ExecutionEnvironmentDescriptor;
      readonly credentialHash?: string;
      readonly allowSameOriginCookiePrimary?: boolean;
    }) => Effect.Effect<void>;
    readonly refreshVerifiedHttpsDescriptor: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly descriptor: ExecutionEnvironmentDescriptor;
      readonly allowSameOriginCookiePrimary?: boolean;
    }) => Effect.Effect<void>;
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
const CLOUD_SESSION_LOAD_GRACE_NANOS = 30_000_000_000n;
const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_DESCRIPTOR_TIMEOUT_MS = 3_000;
const WS_TICKET_REFRESH_SKEW_MS = 60_000;
const WS_TICKET_FALLBACK_TTL_MS = 5 * 60_000;
const WS_TICKET_CACHE_MAX_ENTRIES = 64;

interface CachedWebSocketTicket {
  readonly kind: "bearer" | "dpop";
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  readonly use: "rpc";
  readonly ticket: string;
  readonly expiresAtEpochMs: number;
}

interface VerifiedHttpsDescriptorEntry {
  readonly kind: "bearer" | "dpop" | "none";
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  readonly credentialHash: string | undefined;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

const normalizeBaseUrl = (httpBaseUrl: string) => httpBaseUrl.replace(/\/+$/, "");

const wsTicketCacheKey = (
  environmentId: EnvironmentId,
  httpBaseUrl: string,
  credentialHash: string,
  use: "rpc",
) => `${environmentId}\0${normalizeBaseUrl(httpBaseUrl)}\0${credentialHash}\0${use}`;

const verifiedHttpsKey = (environmentId: EnvironmentId, httpBaseUrl: string) =>
  `${environmentId}\0${normalizeBaseUrl(httpBaseUrl)}`;

const dpopCredentialHash = (accessToken: string, thumbprint: string) =>
  hashTelemetryId(`${accessToken}\0${thumbprint}`);

/** A token with the descriptor its mint read. A cached token has none. */
interface IssuedDpopToken {
  readonly token: TokenStore.RemoteDpopAccessToken;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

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
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const tokenLock = yield* Semaphore.make(1);
  const startedAt = yield* Clock.monotonicTimeNanos;
  const directTokenLocks = yield* KeyedLock.make<string>();
  let tokenCacheVersion = 0;
  const tokenCacheVersions = new Map<EnvironmentId, number>();
  const tokenOwners = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly identity: ClientCapabilities.CloudSessionIdentity }
  >();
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
  // RAM-only per-session cache strictly for verified, protocol-compatible HTTPS routes.
  const verifiedHttpsDescriptors = new Map<string, VerifiedHttpsDescriptorEntry>();
  // RAM-only short-lived RPC wsTicket cache (never persisted); DPoP upgrades still sign fresh proofs.
  const cachedWsTickets = new Map<string, CachedWebSocketTicket>();
  let lastCloudIdentity: ClientCapabilities.CloudSessionIdentity | undefined;

  const evictWsTickets = (filter: {
    readonly environmentId?: EnvironmentId;
    readonly httpBaseUrl?: string;
    readonly kind?: "bearer" | "dpop";
  }) => {
    const targetUrl =
      filter.httpBaseUrl === undefined ? undefined : normalizeBaseUrl(filter.httpBaseUrl);
    for (const [key, entry] of cachedWsTickets) {
      if (filter.environmentId !== undefined && entry.environmentId !== filter.environmentId) {
        continue;
      }
      if (targetUrl !== undefined && entry.httpBaseUrl !== targetUrl) {
        continue;
      }
      if (filter.kind !== undefined && entry.kind !== filter.kind) {
        continue;
      }
      cachedWsTickets.delete(key);
    }
  };

  const evictVerifiedHttpsDescriptors = (filter: {
    readonly environmentId?: EnvironmentId;
    readonly httpBaseUrl?: string;
    readonly kind?: "bearer" | "dpop" | "none";
  }) => {
    const targetUrl =
      filter.httpBaseUrl === undefined ? undefined : normalizeBaseUrl(filter.httpBaseUrl);
    for (const [key, entry] of verifiedHttpsDescriptors) {
      if (filter.environmentId !== undefined && entry.environmentId !== filter.environmentId) {
        continue;
      }
      if (targetUrl !== undefined && entry.httpBaseUrl !== targetUrl) {
        continue;
      }
      if (filter.kind !== undefined && entry.kind !== filter.kind) {
        continue;
      }
      verifiedHttpsDescriptors.delete(key);
    }
  };

  const evictCheckedDescriptors = (filter?: {
    readonly environmentId?: EnvironmentId;
    readonly httpBaseUrl?: string;
  }) => {
    if (
      filter === undefined ||
      (filter.environmentId === undefined && filter.httpBaseUrl === undefined)
    ) {
      checkedDescriptors.clear();
      return;
    }
    if (filter.httpBaseUrl !== undefined) {
      checkedDescriptors.delete(normalizeBaseUrl(filter.httpBaseUrl));
      return;
    }
    for (const [url, entry] of checkedDescriptors) {
      if (entry.descriptor.environmentId === filter.environmentId) {
        checkedDescriptors.delete(url);
      }
    }
  };

  const clearDpopCaches = () => {
    const evictedUrls = new Set<string>();
    for (const [key, entry] of cachedWsTickets) {
      if (entry.kind === "dpop") {
        evictedUrls.add(entry.httpBaseUrl);
        cachedWsTickets.delete(key);
      }
    }
    for (const [key, entry] of verifiedHttpsDescriptors) {
      if (entry.kind === "dpop") {
        evictedUrls.add(entry.httpBaseUrl);
        verifiedHttpsDescriptors.delete(key);
      }
    }
    for (const url of evictedUrls) {
      checkedDescriptors.delete(url);
    }
  };

  if (Option.isSome(wakeups)) {
    yield* wakeups.value.changes.pipe(
      Stream.filter((reason) => reason === "credentials-changed"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          clearDpopCaches();
          lastCloudIdentity = Option.getOrUndefined(yield* cloudSession.identity);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  const readCachedWsTicket = (key: string, now: number): string | undefined => {
    const cached = cachedWsTickets.get(key);
    if (cached === undefined) return undefined;
    if (cached.expiresAtEpochMs <= now + WS_TICKET_REFRESH_SKEW_MS) {
      cachedWsTickets.delete(key);
      return undefined;
    }
    return cached.ticket;
  };

  const writeCachedWsTicket = (input: {
    readonly key: string;
    readonly kind: "bearer" | "dpop";
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly use: "rpc";
    readonly ticket: string;
    readonly expiresAtEpochMs: number;
    readonly now: number;
  }) => {
    const normalizedUrl = normalizeBaseUrl(input.httpBaseUrl);
    const expiresAtEpochMs = Number.isFinite(input.expiresAtEpochMs)
      ? input.expiresAtEpochMs
      : input.now + WS_TICKET_FALLBACK_TTL_MS;
    // Evict older credential entries for the same route when rotating credentials.
    for (const [existingKey, existing] of cachedWsTickets) {
      if (
        existing.environmentId === input.environmentId &&
        existing.httpBaseUrl === normalizedUrl &&
        existing.use === input.use
      ) {
        cachedWsTickets.delete(existingKey);
      }
    }
    if (expiresAtEpochMs <= input.now + WS_TICKET_REFRESH_SKEW_MS) return;
    if (cachedWsTickets.size >= WS_TICKET_CACHE_MAX_ENTRIES) {
      for (const [existingKey, existing] of cachedWsTickets) {
        if (existing.expiresAtEpochMs <= input.now + WS_TICKET_REFRESH_SKEW_MS) {
          cachedWsTickets.delete(existingKey);
        }
      }
      while (cachedWsTickets.size >= WS_TICKET_CACHE_MAX_ENTRIES) {
        const oldestKey = cachedWsTickets.keys().next().value;
        if (oldestKey === undefined) break;
        cachedWsTickets.delete(oldestKey);
      }
    }
    cachedWsTickets.set(input.key, {
      kind: input.kind,
      environmentId: input.environmentId,
      httpBaseUrl: normalizedUrl,
      use: input.use,
      ticket: input.ticket,
      expiresAtEpochMs,
    });
  };

  const readVerifiedHttpsDescriptor = (
    expectedEnvironmentId: EnvironmentId,
    httpBaseUrl: string,
    credentialHash: string | undefined,
    allowSameOriginCookiePrimary = false,
  ): ExecutionEnvironmentDescriptor | undefined => {
    if (!httpBaseUrl.startsWith("https:") && !allowSameOriginCookiePrimary) return undefined;
    const entry = verifiedHttpsDescriptors.get(
      verifiedHttpsKey(expectedEnvironmentId, httpBaseUrl),
    );
    if (entry === undefined) return undefined;
    if (
      entry.descriptor.environmentId !== expectedEnvironmentId ||
      entry.credentialHash !== credentialHash
    ) {
      return undefined;
    }
    return entry.descriptor;
  };

  const writeVerifiedHttpsDescriptor = (
    expectedEnvironmentId: EnvironmentId,
    httpBaseUrl: string,
    descriptor: ExecutionEnvironmentDescriptor,
    credentialHash: string | undefined,
    kind: "bearer" | "dpop" | "none",
    allowSameOriginCookiePrimary = false,
  ) => {
    if (!httpBaseUrl.startsWith("https:") && !allowSameOriginCookiePrimary) return;
    const key = verifiedHttpsKey(expectedEnvironmentId, httpBaseUrl);
    if (
      descriptor.environmentId !== expectedEnvironmentId ||
      orchestrationProtocolCompatibilityError(descriptor) !== null
    ) {
      verifiedHttpsDescriptors.delete(key);
      return;
    }
    verifiedHttpsDescriptors.set(key, {
      kind,
      environmentId: expectedEnvironmentId,
      httpBaseUrl: normalizeBaseUrl(httpBaseUrl),
      credentialHash,
      descriptor,
    });
  };

  /**
   * A saved LAN address can belong to another machine on a different network, and an HTTPS name can
   * be moved to another server. `fastPath` skips the read for a descriptor verified earlier, so pass
   * it only when a cached ticket is all this attempt sends, never the credential itself.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly verifiedDescriptor?: ExecutionEnvironmentDescriptor;
      readonly fastPath?: boolean;
      readonly bypassFastPath?: boolean;
      readonly credentialHash?: string;
      readonly credentialKind?: "bearer" | "dpop" | "none";
    }) {
      if (
        input.verifiedDescriptor !== undefined &&
        input.verifiedDescriptor.environmentId === input.expectedEnvironmentId
      ) {
        writeVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          input.httpBaseUrl,
          input.verifiedDescriptor,
          input.credentialHash,
          input.credentialKind ?? "none",
        );
        return { descriptor: input.verifiedDescriptor, usedCachedDescriptor: false };
      }
      const normalizedUrl = normalizeBaseUrl(input.httpBaseUrl);
      const checked = checkedDescriptors.get(normalizedUrl);
      checkedDescriptors.delete(normalizedUrl);
      // A remembered mismatch still reads again, so a host that answers for the
      // right environment a moment later is not blocked.
      if (
        input.bypassFastPath !== true &&
        checked !== undefined &&
        checked.descriptor.environmentId === input.expectedEnvironmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
      ) {
        writeVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          input.httpBaseUrl,
          checked.descriptor,
          input.credentialHash,
          input.credentialKind ?? "none",
        );
        return { descriptor: checked.descriptor, usedCachedDescriptor: false };
      }
      if (input.fastPath === true && input.bypassFastPath !== true) {
        const cached = readVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          input.httpBaseUrl,
          input.credentialHash,
        );
        if (cached !== undefined) {
          return { descriptor: cached, usedCachedDescriptor: true };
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
        evictVerifiedHttpsDescriptors({
          environmentId: input.expectedEnvironmentId,
          httpBaseUrl: input.httpBaseUrl,
        });
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: descriptor.environmentId,
        });
      }
      writeVerifiedHttpsDescriptor(
        input.expectedEnvironmentId,
        input.httpBaseUrl,
        descriptor,
        input.credentialHash,
        input.credentialKind ?? "none",
      );
      return { descriptor, usedCachedDescriptor: false };
    },
  );

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]>[0],
  ) {
    const credentialHash = hashTelemetryId(input.bearerToken);
    const useDirectHeaders =
      options.directWebSocketHeaders === true && input.bypassFastPath !== true;
    const ticketKey = wsTicketCacheKey(
      input.expectedEnvironmentId,
      input.httpBaseUrl,
      credentialHash,
      "rpc",
    );
    const cachedTicket =
      input.fastPath === true && input.bypassFastPath !== true && !useDirectHeaders
        ? readCachedWsTicket(ticketKey, yield* Clock.currentTimeMillis)
        : undefined;
    const { descriptor, usedCachedDescriptor } = yield* verifyDirectEndpoint({
      expectedEnvironmentId: input.expectedEnvironmentId,
      httpBaseUrl: input.httpBaseUrl,
      connectionMethod: input.connectionMethod,
      ...(input.verifiedDescriptor === undefined
        ? {}
        : { verifiedDescriptor: input.verifiedDescriptor }),
      fastPath: cachedTicket !== undefined,
      ...(input.bypassFastPath === undefined ? {} : { bypassFastPath: input.bypassFastPath }),
      credentialHash,
      credentialKind: "bearer",
    });
    let socket: {
      readonly socketUrl: string;
      readonly socketHeaders?: Readonly<Record<string, string>>;
    };
    if (useDirectHeaders) {
      socket = yield* resolveDirectBearerWebSocketConnection({
        wsBaseUrl: input.wsBaseUrl,
        bearerToken: input.bearerToken,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
      });
    } else {
      let ticket = cachedTicket;
      if (ticket === undefined) {
        const issued = yield* issueRemoteWebSocketTicket({
          httpBaseUrl: input.httpBaseUrl,
          bearerToken: input.bearerToken,
          use: "rpc",
        }).pipe(
          Effect.mapError(mapRemoteEnvironmentError),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
        ticket = Redacted.value(issued.ticket);
        writeCachedWsTicket({
          key: ticketKey,
          kind: "bearer",
          environmentId: input.expectedEnvironmentId,
          httpBaseUrl: input.httpBaseUrl,
          use: "rpc",
          ticket,
          expiresAtEpochMs: issued.expiresAt.epochMilliseconds,
          now: yield* Clock.currentTimeMillis,
        });
      }
      socket = {
        socketUrl: yield* buildBearerWebSocketConnectionUrl({
          wsBaseUrl: input.wsBaseUrl,
          ticket,
          clientMetadata: presentation.metadata,
          connectionMethod: input.connectionMethod,
        }),
      };
    }
    input.onFastPath?.({
      usedCachedDescriptor,
      usedCachedTicket: cachedTicket !== undefined,
      usedDirectHeaders: useDirectHeaders,
    });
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

  const proofError = (detail: string) => () =>
    new ConnectionBlockedError({ reason: "configuration", ...translatableDetail(detail) });

  const createProofForSocket = (proof: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly accessToken: string;
  }) =>
    signer
      .createProof(proof)
      .pipe(
        Effect.mapError(proofError(msg("Could not create the websocket authorization proof."))),
      );

  const lookupCachedDpopSocketUrl = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
    readonly wsBaseUrl: string;
    readonly credentialHash: string;
    readonly connectionMethod: "relay" | "direct";
  }) {
    const cachedTicket = readCachedWsTicket(
      wsTicketCacheKey(input.environmentId, input.httpBaseUrl, input.credentialHash, "rpc"),
      yield* Clock.currentTimeMillis,
    );
    if (cachedTicket === undefined) return Option.none<string>();
    const socketUrl = yield* buildDpopWebSocketConnectionUrl({
      wsBaseUrl: input.wsBaseUrl,
      ticket: cachedTicket,
      createProof: createProofForSocket,
      clientMetadata: presentation.metadata,
      connectionMethod: input.connectionMethod,
    });
    return Option.some(socketUrl);
  });

  const mintDpopSocketUrlFor = Effect.fn("clientRuntime.connection.remote.createDpopSocketUrl")(
    function* (input: {
      readonly environmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly accessToken: string;
      readonly credentialHash: string;
      readonly connectionMethod: "relay" | "direct";
      readonly timeoutMs?: number;
    }) {
      const ticketProof = yield* createProofForSocket({
        method: "POST",
        url: environmentEndpointUrl(input.httpBaseUrl, "/api/auth/websocket-ticket/rpc"),
        accessToken: input.accessToken,
      });
      const issued = yield* issueRemoteDpopWebSocketTicket({
        httpBaseUrl: input.httpBaseUrl,
        accessToken: input.accessToken,
        dpopProof: ticketProof,
        use: "rpc",
        fallbackProof: Effect.suspend(() =>
          createProofForSocket({
            method: "POST",
            url: environmentEndpointUrl(input.httpBaseUrl, "/api/auth/websocket-ticket"),
            accessToken: input.accessToken,
          }),
        ),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
      const ticket = Redacted.value(issued.ticket);
      writeCachedWsTicket({
        key: wsTicketCacheKey(input.environmentId, input.httpBaseUrl, input.credentialHash, "rpc"),
        kind: "dpop",
        environmentId: input.environmentId,
        httpBaseUrl: input.httpBaseUrl,
        use: "rpc",
        ticket,
        expiresAtEpochMs: issued.expiresAt.epochMilliseconds,
        now: yield* Clock.currentTimeMillis,
      });
      return yield* buildDpopWebSocketConnectionUrl({
        wsBaseUrl: input.wsBaseUrl,
        ticket,
        createProof: createProofForSocket,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
      });
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const mintDpopSocketUrl = (
    environmentId: EnvironmentId,
    token: TokenStore.RemoteDpopAccessToken,
    timeoutMs?: number,
    directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
  ) => {
    const endpoint = directEndpoint ?? token.endpoint;
    return mintDpopSocketUrlFor({
      environmentId,
      httpBaseUrl: endpoint.httpBaseUrl,
      wsBaseUrl: endpoint.wsBaseUrl,
      accessToken: token.accessToken,
      credentialHash: dpopCredentialHash(token.accessToken, token.dpopThumbprint),
      connectionMethod: directEndpoint === undefined ? "relay" : "direct",
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  };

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
      clearDpopCaches();
      lastCloudIdentity = Option.getOrUndefined(current);
      return yield* sessionChanged();
    }
  });

  // Called under tokenLock so a late rejection cannot remove a newer credential.
  const removeRejectedToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    accessToken: string,
  ) {
    evictWsTickets({ environmentId, kind: "dpop" });
    evictVerifiedHttpsDescriptors({ environmentId, kind: "dpop" });
    const cached = yield* tokenStore.get(environmentId);
    if (Option.isSome(cached) && cached.value.accessToken === accessToken) {
      yield* tokenStore.remove(environmentId);
      tokenOwners.delete(environmentId);
      tokenCacheVersions.set(environmentId, ++tokenCacheVersion);
    }
  });

  const obtainBootstrap = Effect.fn("relay.connection.bootstrap.obtain")(function* (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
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
      directHttpBaseUrl?: string,
    ) {
      const bootstrap = yield* obtainBootstrap(environmentId, identity);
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
      yield* assertSession(identity);
      const access = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl,
        credential: bootstrap.credential,
        dpopProof: bootstrapProof,
        clientMetadata: presentation.metadata,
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
      if (lastCloudIdentity !== undefined) {
        clearDpopCaches();
        lastCloudIdentity = undefined;
      }
      const elapsed = (yield* Clock.monotonicTimeNanos) - startedAt;
      return yield* elapsed < CLOUD_SESSION_LOAD_GRACE_NANOS ? sessionPending() : signInMissing();
    }
    const identity = session.value;
    if (lastCloudIdentity !== undefined && lastCloudIdentity !== identity) {
      clearDpopCaches();
    }
    lastCloudIdentity = identity;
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
    const readUsableToken = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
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
          token.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS &&
          token.accessToken !== input.rejectedAccessToken &&
          (owner?.accessToken !== token.accessToken || owner.identity === identity),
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
          yield* removeRejectedToken(input.expectedEnvironmentId, input.rejectedAccessToken);
        }
        const key = pendingTokenKey(input.expectedEnvironmentId, input.directHttpBaseUrl);
        const pending = pendingTokens.get(key);
        if (pending?.identity === identity && pending.thumbprint === thumbprint) {
          return { issued: pending.issued, fromCache: false };
        }

        const startVersion = tokenCacheVersions.get(input.expectedEnvironmentId) ?? 0;
        const id = {};
        const fiber = yield* exchangeDpopToken(
          input.expectedEnvironmentId,
          thumbprint,
          identity,
          input.directHttpBaseUrl,
        ).pipe(
          Effect.flatMap((issued) =>
            tokenLock.withPermits(1)(
              Effect.gen(function* () {
                const { token } = issued;
                yield* assertSession(identity);
                if (pendingTokens.get(key)?.id === id) {
                  pendingTokens.delete(key);
                }
                // Only a relay mint verifies the tunnel. A LAN mint must not undo a rotation or eviction.
                if (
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
        evictWsTickets({ httpBaseUrl: connection.httpBaseUrl, kind: "dpop" });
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
      const connection = { connectionId: input.connectionId, httpBaseUrl: input.httpBaseUrl };
      const useDirectHeaders =
        options.directWebSocketHeaders === true && input.bypassFastPath !== true;
      const thumbprint = yield* signer.thumbprint.pipe(
        Effect.mapError(proofError(msg("Could not load the environment authorization key."))),
      );
      const stored = yield* credentials.get(input.connectionId);
      const storedCredential =
        Option.isSome(stored) && stored.value._tag === "DpopConnectionCredential"
          ? stored.value
          : undefined;
      // An expiring token renews with the host itself, which must be verified first.
      const cachedSocketUrl =
        input.fastPath === true &&
        input.bypassFastPath !== true &&
        !useDirectHeaders &&
        storedCredential !== undefined &&
        storedCredential.expiresAtEpochMs - DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS >
          (yield* Clock.currentTimeMillis)
          ? yield* lookupCachedDpopSocketUrl({
              environmentId: input.expectedEnvironmentId,
              httpBaseUrl: input.httpBaseUrl,
              wsBaseUrl: input.wsBaseUrl,
              credentialHash: dpopCredentialHash(storedCredential.accessToken, thumbprint),
              connectionMethod: "direct",
            })
          : Option.none<string>();
      const { descriptor, usedCachedDescriptor } = yield* verifyDirectEndpoint({
        expectedEnvironmentId: input.expectedEnvironmentId,
        httpBaseUrl: input.httpBaseUrl,
        connectionMethod: "direct",
        ...(input.verifiedDescriptor === undefined
          ? {}
          : { verifiedDescriptor: input.verifiedDescriptor }),
        fastPath: Option.isSome(cachedSocketUrl),
        ...(input.bypassFastPath === undefined ? {} : { bypassFastPath: input.bypassFastPath }),
        ...(storedCredential === undefined
          ? {}
          : { credentialHash: hashTelemetryId(storedCredential.accessToken) }),
        credentialKind: "dpop",
      });
      if (Option.isSome(cachedSocketUrl) && storedCredential !== undefined) {
        input.onFastPath?.({
          usedCachedDescriptor,
          usedCachedTicket: true,
          usedDirectHeaders: false,
        });
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          httpBaseUrl: input.httpBaseUrl,
          socketUrl: cachedSocketUrl.value,
          descriptor,
          httpAuthorization: directHttpAuthorization(connection, storedCredential),
        };
      }
      let credential = yield* directDpopToken(connection);
      writeVerifiedHttpsDescriptor(
        input.expectedEnvironmentId,
        input.httpBaseUrl,
        descriptor,
        hashTelemetryId(credential.accessToken),
        "dpop",
      );
      if (useDirectHeaders) {
        const socket = yield* resolveDirectDpopWebSocketConnection({
          wsBaseUrl: input.wsBaseUrl,
          accessToken: credential.accessToken,
          createProof: createProofForSocket,
          clientMetadata: presentation.metadata,
          connectionMethod: "direct",
        });
        input.onFastPath?.({
          usedCachedDescriptor,
          usedCachedTicket: false,
          usedDirectHeaders: true,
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
      const openSocket = (activeCredential: DpopConnectionCredential) =>
        mintDpopSocketUrlFor({
          environmentId: input.expectedEnvironmentId,
          httpBaseUrl: input.httpBaseUrl,
          wsBaseUrl: input.wsBaseUrl,
          accessToken: activeCredential.accessToken,
          credentialHash: dpopCredentialHash(activeCredential.accessToken, thumbprint),
          connectionMethod: "direct",
        }).pipe(Effect.result);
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
      input.onFastPath?.({
        usedCachedDescriptor,
        usedCachedTicket: false,
        usedDirectHeaders: false,
      });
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
    const cachedToken =
      endpoint !== undefined && endpoint.httpBaseUrl.startsWith("https:")
        ? yield* tokenStore.get(input.expectedEnvironmentId)
        : Option.none<TokenStore.RemoteDpopAccessToken>();
    const cachedTokenHash = Option.map(cachedToken, (token) =>
      dpopCredentialHash(token.accessToken, token.dpopThumbprint),
    );
    const hasCachedTicket =
      endpoint !== undefined &&
      input.fastPath === true &&
      options.directWebSocketHeaders !== true &&
      Option.isSome(cachedTokenHash) &&
      readCachedWsTicket(
        wsTicketCacheKey(
          input.expectedEnvironmentId,
          endpoint.httpBaseUrl,
          cachedTokenHash.value,
          "rpc",
        ),
        yield* Clock.currentTimeMillis,
      ) !== undefined;
    const directVerify =
      endpoint === undefined
        ? undefined
        : yield* verifyDirectEndpoint({
            expectedEnvironmentId: input.expectedEnvironmentId,
            httpBaseUrl: endpoint.httpBaseUrl,
            connectionMethod: "direct",
            ...(input.verifiedDescriptor === undefined
              ? {}
              : { verifiedDescriptor: input.verifiedDescriptor }),
            fastPath: hasCachedTicket,
            ...(input.bypassFastPath === undefined ? {} : { bypassFastPath: input.bypassFastPath }),
            ...(Option.isSome(cachedTokenHash) ? { credentialHash: cachedTokenHash.value } : {}),
            credentialKind: "dpop",
          });
    const directDescriptor = directVerify?.descriptor;
    const usedCachedDirectDescriptor = directVerify?.usedCachedDescriptor ?? false;
    const authorized = (
      token: TokenStore.RemoteDpopAccessToken,
      socket: {
        readonly socketUrl: string;
        readonly socketHeaders?: Readonly<Record<string, string>>;
      },
      descriptor: ExecutionEnvironmentDescriptor,
    ): AuthorizedRemoteEnvironment => ({
      ...httpAuthorization(token, endpoint?.httpBaseUrl),
      ...socket,
      descriptor,
    });
    // A cached token comes without a descriptor. That read needs no ticket, so
    // it runs beside the ticket request, and a failed ticket abandons it.
    type OpenSocketResult = Result.Result<
      AuthorizedRemoteEnvironment,
      RemoteEnvironmentAuthError | ConnectionAttemptError
    >;
    let staleRelayDescriptor = false;
    const openSocket = Effect.fnUntraced(function* (
      issued: IssuedDpopToken,
      timeoutMs?: number,
    ): Effect.fn.Return<OpenSocketResult, ConnectionAttemptError> {
      staleRelayDescriptor = false;
      const targetEndpoint = endpoint ?? issued.token.endpoint;
      const credHash = dpopCredentialHash(issued.token.accessToken, issued.token.dpopThumbprint);
      if (issued.descriptor !== undefined) {
        writeVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          targetEndpoint.httpBaseUrl,
          issued.descriptor,
          credHash,
          "dpop",
        );
      } else if (directDescriptor !== undefined) {
        writeVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          targetEndpoint.httpBaseUrl,
          directDescriptor,
          credHash,
          "dpop",
        );
      }
      const cachedHttpsDescriptor =
        issued.descriptor === undefined &&
        directDescriptor === undefined &&
        input.fastPath === true &&
        input.bypassFastPath !== true
          ? readVerifiedHttpsDescriptor(
              input.expectedEnvironmentId,
              targetEndpoint.httpBaseUrl,
              credHash,
            )
          : undefined;
      let known = issued.descriptor ?? directDescriptor ?? cachedHttpsDescriptor;
      let usedCachedDescriptor =
        issued.descriptor === undefined &&
        (directDescriptor !== undefined
          ? usedCachedDirectDescriptor
          : cachedHttpsDescriptor !== undefined);

      if (options.directWebSocketHeaders === true && input.bypassFastPath !== true) {
        let descriptor = known;
        if (descriptor === undefined) {
          const fetched = yield* fetchDescriptor(
            targetEndpoint.httpBaseUrl,
            "relay",
            timeoutMs,
          ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.result);
          if (Result.isFailure(fetched)) {
            return Result.fail(fetched.failure);
          }
          if (fetched.success.environmentId !== input.expectedEnvironmentId) {
            staleRelayDescriptor = true;
            return Result.fail(
              environmentMismatchError({
                expected: input.expectedEnvironmentId,
                actual: fetched.success.environmentId,
              }),
            );
          }
          descriptor = fetched.success;
          writeVerifiedHttpsDescriptor(
            input.expectedEnvironmentId,
            targetEndpoint.httpBaseUrl,
            descriptor,
            credHash,
            "dpop",
          );
        }
        const directSocket = yield* resolveDirectDpopWebSocketConnection({
          wsBaseUrl: targetEndpoint.wsBaseUrl,
          accessToken: issued.token.accessToken,
          createProof: createProofForSocket,
          clientMetadata: presentation.metadata,
          connectionMethod,
        }).pipe(Effect.result);
        if (Result.isFailure(directSocket)) {
          return Result.fail(directSocket.failure);
        }
        input.onFastPath?.({
          usedCachedDescriptor,
          usedCachedTicket: false,
          usedDirectHeaders: true,
        });
        return Result.succeed(authorized(issued.token, directSocket.success, descriptor));
      }

      if (input.fastPath === true && input.bypassFastPath !== true && known !== undefined) {
        const cachedSocketUrl = yield* lookupCachedDpopSocketUrl({
          environmentId: input.expectedEnvironmentId,
          httpBaseUrl: targetEndpoint.httpBaseUrl,
          wsBaseUrl: targetEndpoint.wsBaseUrl,
          credentialHash: credHash,
          connectionMethod,
        }).pipe(Effect.result);
        if (Result.isFailure(cachedSocketUrl)) {
          return Result.fail(cachedSocketUrl.failure);
        }
        if (Option.isSome(cachedSocketUrl.success)) {
          input.onFastPath?.({
            usedCachedDescriptor,
            usedCachedTicket: true,
            usedDirectHeaders: false,
          });
          return Result.succeed(
            authorized(issued.token, { socketUrl: cachedSocketUrl.success.value }, known),
          );
        }
      }

      // The cached ticket ran out or the token changed since the check, so the token itself goes out.
      if (endpoint !== undefined && usedCachedDirectDescriptor) {
        known = (yield* verifyDirectEndpoint({
          expectedEnvironmentId: input.expectedEnvironmentId,
          httpBaseUrl: endpoint.httpBaseUrl,
          connectionMethod: "direct",
          credentialHash: credHash,
          credentialKind: "dpop",
        })).descriptor;
        usedCachedDescriptor = false;
      }
      const socket = mintDpopSocketUrl(
        input.expectedEnvironmentId,
        issued.token,
        timeoutMs,
        endpoint,
      ).pipe(Effect.result);
      if (known !== undefined) {
        const opened = yield* socket;
        if (Result.isSuccess(opened)) {
          input.onFastPath?.({
            usedCachedDescriptor,
            usedCachedTicket: false,
            usedDirectHeaders: false,
          });
        }
        return Result.map(opened, (socketUrl) => authorized(issued.token, { socketUrl }, known));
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
      writeVerifiedHttpsDescriptor(
        input.expectedEnvironmentId,
        targetEndpoint.httpBaseUrl,
        descriptor,
        credHash,
        "dpop",
      );
      input.onFastPath?.({
        usedCachedDescriptor: false,
        usedCachedTicket: false,
        usedDirectHeaders: false,
      });
      return Result.succeed(authorized(issued.token, { socketUrl: opened.success }, descriptor));
    });
    const request = {
      expectedEnvironmentId: input.expectedEnvironmentId,
      ...(endpoint === undefined ? {} : { directHttpBaseUrl: endpoint.httpBaseUrl }),
    };
    let selected = yield* getDpopToken(request);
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
      selected = yield* getDpopToken({
        ...request,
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
      return yield* mapDpopSocketError(socket.failure, connectionMethod);
    }
    yield* assertSession(selected.identity);
    return socket.success;
  });

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    // Untraced: it runs on every route and host check.
    rememberCheckedDescriptor: Effect.fnUntraced(function* (httpBaseUrl, descriptor, keepsItsHost) {
      const normalizedUrl = normalizeBaseUrl(httpBaseUrl);
      if (Option.isNone(descriptor)) {
        checkedDescriptors.delete(normalizedUrl);
        evictVerifiedHttpsDescriptors({ httpBaseUrl });
        return;
      }
      if (httpBaseUrl.startsWith("https:")) {
        for (const [key, entry] of verifiedHttpsDescriptors) {
          if (
            entry.httpBaseUrl === normalizedUrl &&
            (entry.environmentId !== descriptor.value.environmentId ||
              orchestrationProtocolCompatibilityError(descriptor.value) !== null)
          ) {
            verifiedHttpsDescriptors.delete(key);
          }
        }
      }
      if (!keepsItsHost) {
        checkedDescriptors.delete(normalizedUrl);
        return;
      }
      checkedDescriptors.set(normalizedUrl, {
        descriptor: descriptor.value,
        at: yield* Clock.monotonicTimeNanos,
      });
    }),
    evictConnectionCaches: Effect.fnUntraced(function* (input) {
      yield* Effect.sync(() => {
        if (input === undefined) {
          cachedWsTickets.clear();
          verifiedHttpsDescriptors.clear();
          checkedDescriptors.clear();
          return;
        }
        if (
          input.kind === "dpop" &&
          input.environmentId === undefined &&
          input.httpBaseUrl === undefined
        ) {
          clearDpopCaches();
          return;
        }
        evictWsTickets(input);
        evictVerifiedHttpsDescriptors(input);
        evictCheckedDescriptors(input);
      });
    }),
    lookupVerifiedHttpsDescriptor: Effect.fnUntraced(function* (input) {
      return yield* Effect.sync(() =>
        Option.fromUndefinedOr(
          readVerifiedHttpsDescriptor(
            input.expectedEnvironmentId,
            input.httpBaseUrl,
            input.credentialHash,
            input.allowSameOriginCookiePrimary === true,
          ),
        ),
      );
    }),
    rememberVerifiedHttpsDescriptor: Effect.fnUntraced(function* (input) {
      yield* Effect.sync(() => {
        writeVerifiedHttpsDescriptor(
          input.expectedEnvironmentId,
          input.httpBaseUrl,
          input.descriptor,
          input.credentialHash,
          "none",
          input.allowSameOriginCookiePrimary === true,
        );
      });
    }),
    refreshVerifiedHttpsDescriptor: Effect.fnUntraced(function* (input) {
      yield* Effect.sync(() => {
        if (
          !input.httpBaseUrl.startsWith("https:") &&
          input.allowSameOriginCookiePrimary !== true
        ) {
          return;
        }
        const key = verifiedHttpsKey(input.expectedEnvironmentId, input.httpBaseUrl);
        const existing = verifiedHttpsDescriptors.get(key);
        if (existing === undefined) return;
        if (
          input.descriptor.environmentId !== input.expectedEnvironmentId ||
          orchestrationProtocolCompatibilityError(input.descriptor) !== null
        ) {
          verifiedHttpsDescriptors.delete(key);
          return;
        }
        verifiedHttpsDescriptors.set(key, { ...existing, descriptor: input.descriptor });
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
