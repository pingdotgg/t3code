import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthEnvironmentScope,
  type AuthSessionId,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  EnvironmentId,
  PEER_FORWARD_ROUTE_PREFIX,
  type PeerLinkForwardPairingInput,
  PeerLinkError,
  type PeerLinkForwardPairingResult,
  peerForwardBasePath,
} from "@t3tools/contracts";
import { resolveEnvironmentUrl } from "@t3tools/shared/advertisedEndpoint";
import { parseOAuthScope } from "@t3tools/shared/oauthScope";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { isWebSocketUpgrade, proxyWebSocket } from "../device/DeviceHubProxy.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PeerLinks from "./PeerLinks.ts";

const PeerApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.auth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** How long a linked environment's address is used before the link is resolved again. */
const ADDRESS_TTL = Duration.minutes(5);
/** A session this close to its end is replaced before it is used. */
const SESSION_RENEWAL_MARGIN = Duration.minutes(5);
/** Long enough for the client to redeem it at the forward, and no longer. */
const CLIENT_PAIRING_TTL = Duration.minutes(3);
/** How long the linked environment may take to start answering a forwarded request. */
const RESPONSE_HEADERS_TIMEOUT = Duration.seconds(60);
const CLIENT_LABEL_MAX_LENGTH = 80;

const DESCRIPTOR_PATH = "/.well-known/t3/environment";
const ASSET_PATH_PREFIX = "/api/assets/";
const NO_STORE = { "cache-control": "no-store" };

/** Why a linked environment cannot be forwarded now. */
export class PeerForwardUnavailable extends Schema.TaggedError<PeerForwardUnavailable>()(
  "PeerForwardUnavailable",
  {
    reason: Schema.Literals([
      "disabled",
      "unknown_link",
      "expired",
      "needs_code",
      "code_refused",
      "unreachable",
      "storage",
    ]),
    message: Schema.String,
  },
) {}

/** Where a linked environment answers, and this environment's own client session there. */
export interface PeerForwardTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly url: string;
  readonly token: string;
  /** What the session there may do; a client here must hold all of it to be forwarded. */
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

const StoredSession = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    scopes: Schema.Array(AuthEnvironmentScope),
    expiresAtEpochMs: Schema.Number,
  }),
);
type StoredSession = typeof StoredSession.Type;
const decodeStoredSession = Schema.decodeUnknownOption(StoredSession);
const encodeStoredSession = Schema.encodeSync(StoredSession);
const isEnvironmentScope = Schema.is(AuthEnvironmentScope);

/**
 * Forwards linked environments under `/peers/<environmentId>/` to clients holding a session here.
 * Upstream it uses a session redeemed from a pairing code the linked environment's owner minted
 * with the scopes they allow; the link only names and finds that environment.
 */
export class PeerEnvironmentForward extends Context.Service<
  PeerEnvironmentForward,
  {
    readonly target: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<PeerForwardTarget, PeerForwardUnavailable>;
    /** Forgets a session the linked environment refused, so the next request gets a new one. */
    readonly invalidate: (environmentId: EnvironmentId, token: string) => Effect.Effect<void>;
    /** Forgets where the linked environment answered, so the next request resolves it again. */
    readonly forgetAddress: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * A one-time pairing of this environment for a client, redeemed at the forward's path. A
     * pairing code in `input` first replaces the session this environment forwards with.
     */
    readonly pairClient: (
      input: PeerLinkForwardPairingInput,
      client: {
        readonly sessionId: AuthSessionId;
        readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      },
    ) => Effect.Effect<PeerLinkForwardPairingResult, PeerLinkError>;
  }
>()("t3/peer/PeerEnvironmentForward") {}

const unavailableFromLink = (error: PeerLinkError): PeerForwardUnavailable => {
  const reason = ((): PeerForwardUnavailable["reason"] => {
    switch (error.reason) {
      case "disabled":
      case "unknown_link":
      case "expired":
      case "unreachable":
      case "storage":
        return error.reason;
      default:
        return "unreachable";
    }
  })();
  return new PeerForwardUnavailable({ reason, message: error.message });
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const crypto = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  // The session's token goes only to the address that answered as the linked environment.
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

  const resolved = new Map<EnvironmentId, { readonly target: PeerForwardTarget; until: number }>();
  const locks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const lockFor = (environmentId: EnvironmentId) => {
    let lock = locks.get(environmentId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(environmentId, lock);
    }
    return lock;
  };

  const secretName = (environmentId: EnvironmentId) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(environmentId)).pipe(
      Effect.map((digest) => `peer-forward-${Hex.encode(digest).slice(0, 32)}`),
      Effect.orDie,
    );

  const storage = (cause: unknown) =>
    new PeerForwardUnavailable({
      reason: "storage",
      message: `Could not read or keep the forwarding session: ${String(cause)}`,
    });

  const readStored = Effect.fn("PeerEnvironmentForward.readStored")(function* (name: string) {
    const stored = yield* secrets.get(name).pipe(Effect.mapError(storage));
    return Option.flatMap(stored, (bytes) => decodeStoredSession(new TextDecoder().decode(bytes)));
  });

  /** The linked environment's address, which a pairing code and the session's token go to only. */
  const resolveAddress = Effect.fn("PeerEnvironmentForward.resolveAddress")(function* (
    environmentId: EnvironmentId,
    name: string,
  ) {
    return yield* links.resolve(environmentId).pipe(
      Effect.mapError(unavailableFromLink),
      // A link that is gone leaves no session behind here.
      Effect.tapError((error) =>
        error.reason === "unknown_link" ? secrets.remove(name).pipe(Effect.ignore) : Effect.void,
      ),
    );
  });

  /** Redeems a pairing code minted on the linked environment for the session to forward with. */
  const redeem = Effect.fn("PeerEnvironmentForward.redeem")(function* (
    environmentId: EnvironmentId,
    pairingCode: string,
  ) {
    const name = yield* secretName(environmentId);
    const peer = yield* resolveAddress(environmentId, name);
    const api = yield* HttpApiClient.make(PeerApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );
    // No cause is kept: a response this version cannot read may hold the credential.
    const exchanged = yield* api.auth
      .token({
        headers: {},
        payload: {
          grant_type: AuthTokenExchangeGrantType,
          subject_token: pairingCode,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        },
      })
      .pipe(
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.mapError(
          (error) =>
            new PeerForwardUnavailable({
              reason:
                HttpClientError.isHttpClientError(error) || Cause.isTimeoutError(error)
                  ? "unreachable"
                  : "code_refused",
              message: `${peer.link.label} did not take the pairing code.`,
            }),
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    const session: StoredSession = {
      token: exchanged.access_token,
      scopes: (parseOAuthScope(exchanged.scope) ?? []).filter(isEnvironmentScope),
      expiresAtEpochMs: now + exchanged.expires_in * 1_000,
    };
    yield* secrets
      .set(name, new TextEncoder().encode(encodeStoredSession(session)))
      .pipe(Effect.mapError(storage));
    resolved.delete(environmentId);
  });

  const refresh = Effect.fn("PeerEnvironmentForward.refresh")(function* (
    environmentId: EnvironmentId,
  ) {
    const name = yield* secretName(environmentId);
    const peer = yield* resolveAddress(environmentId, name);
    const now = yield* Clock.currentTimeMillis;
    const stored = yield* readStored(name);
    if (
      Option.isNone(stored) ||
      stored.value.expiresAtEpochMs - Duration.toMillis(SESSION_RENEWAL_MARGIN) <= now
    ) {
      return yield* new PeerForwardUnavailable({
        reason: "needs_code",
        message: `Forwarding ${peer.link.label} needs a pairing code from it.`,
      });
    }
    const session = stored.value;
    const target: PeerForwardTarget = {
      environmentId,
      label: peer.link.label,
      url: peer.url,
      token: session.token,
      scopes: session.scopes,
    };
    resolved.set(environmentId, { target, until: now + Duration.toMillis(ADDRESS_TTL) });
    return target;
  });

  const cachedTarget = (environmentId: EnvironmentId) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const entry = resolved.get(environmentId);
        return entry !== undefined && entry.until > now ? entry.target : undefined;
      }),
    );

  const target: PeerEnvironmentForward["Service"]["target"] = Effect.fn(
    "PeerEnvironmentForward.target",
  )(function* (environmentId) {
    const cached = yield* cachedTarget(environmentId);
    if (cached !== undefined) return cached;
    return yield* lockFor(environmentId).withPermit(
      Effect.gen(function* () {
        // Requests that waited for the lock take what the first one resolved.
        const again = yield* cachedTarget(environmentId);
        return again ?? (yield* refresh(environmentId));
      }),
    );
  });

  const forgetAddress: PeerEnvironmentForward["Service"]["forgetAddress"] = (environmentId) =>
    Effect.sync(() => {
      resolved.delete(environmentId);
    });

  const invalidate: PeerEnvironmentForward["Service"]["invalidate"] = Effect.fn(
    "PeerEnvironmentForward.invalidate",
  )(
    function* (environmentId, token) {
      if (resolved.get(environmentId)?.target.token === token) resolved.delete(environmentId);
      const name = yield* secretName(environmentId);
      const stored = yield* readStored(name);
      if (Option.isSome(stored) && stored.value.token === token) {
        yield* secrets.remove(name).pipe(Effect.mapError(storage));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  /** What this environment's Connections calls the client that asked. */
  const clientLabelOf = (sessionId: AuthSessionId) =>
    auth.listClientSessions(sessionId).pipe(
      Effect.map((sessions) =>
        EnvironmentAuth.clientSessionLabel(
          sessions.find((session) => session.sessionId === sessionId)?.client,
        ),
      ),
      Effect.orElseSucceed(() => "T3 Code client"),
    );

  const pairClient: PeerEnvironmentForward["Service"]["pairClient"] = Effect.fn(
    "PeerEnvironmentForward.pairClient",
  )(function* (input, client) {
    if (!(yield* links.enabled)) {
      return yield* new PeerLinkError({
        reason: "disabled",
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const stored = yield* links.get(input.environmentId);
    if (Option.isNone(stored)) {
      return yield* new PeerLinkError({
        reason: "unknown_link",
        message: "This environment is no longer linked to that one.",
      });
    }
    const { environmentId, label } = stored.value;
    const unsupported = (
      reason: Extract<PeerLinkForwardPairingResult, { type: "unsupported" }>["reason"],
      name = label,
    ): PeerLinkForwardPairingResult => ({
      type: "unsupported",
      environmentId,
      label: name,
      reason,
    });
    if (input.pairingCode !== undefined) {
      const redeemed = yield* redeem(environmentId, input.pairingCode).pipe(Effect.result);
      if (Result.isFailure(redeemed)) {
        const error = redeemed.failure;
        if (error.reason === "code_refused" || error.reason === "unreachable") {
          return unsupported(error.reason);
        }
        return yield* new PeerLinkError({
          reason: error.reason === "needs_code" ? "storage" : error.reason,
          message: error.message,
        });
      }
    }
    const forwarded = yield* target(environmentId).pipe(Effect.result);
    if (Result.isFailure(forwarded)) {
      const error = forwarded.failure;
      switch (error.reason) {
        case "disabled":
        case "unknown_link":
        case "expired":
        case "storage":
          return yield* new PeerLinkError({ reason: error.reason, message: error.message });
        default:
          return unsupported(error.reason);
      }
    }
    const peer = forwarded.success;
    // The forward carries the session there; a client holding less here would gain the rest.
    if (!peer.scopes.every((scope) => client.scopes.includes(scope))) {
      return unsupported("client_access", peer.label);
    }
    const clientLabel = Array.from(yield* clientLabelOf(client.sessionId))
      .slice(0, CLIENT_LABEL_MAX_LENGTH)
      .join("");
    const issued = yield* auth
      .createPairingLink({
        // Exactly what the forward may do there, so the client's permissions show the same.
        scopes: peer.scopes,
        ttl: CLIENT_PAIRING_TTL,
        label: `${clientLabel} · ${peer.label}`,
      })
      .pipe(Effect.result);
    if (Result.isFailure(issued)) {
      if (issued.failure._tag === "ManagedPolicyRefusedError") {
        return unsupported("refused", peer.label);
      }
      return yield* new PeerLinkError({ reason: "storage", message: issued.failure.message });
    }
    return {
      type: "credential",
      environmentId,
      label: peer.label,
      path: peerForwardBasePath(environmentId),
      credential: issued.success.credential,
      expiresAt: issued.success.expiresAt,
      scopes: peer.scopes,
    } satisfies PeerLinkForwardPairingResult;
  });

  return PeerEnvironmentForward.of({ target, invalidate, forgetAddress, pairClient });
});

export const layer = Layer.effect(PeerEnvironmentForward, make);

// Hop-by-hop headers, the client's credentials here, and what would make the linked environment
// read the request as another one: its session is the only credential that goes on.
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "transfer-encoding",
  "proxy-authorization",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "origin",
  "referer",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  // The linked environment's cookies and site data would land on this origin.
  "set-cookie",
  "clear-site-data",
]);

const forwardHeaders = (request: HttpServerRequest.HttpServerRequest) => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  return headers;
};

const refusal = (status: number, error: string, message?: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, ...(message === undefined ? {} : { message }) },
    { status, headers: NO_STORE },
  );

const unavailableResponse = (error: PeerForwardUnavailable) => {
  switch (error.reason) {
    case "disabled":
    case "unknown_link":
    case "expired":
      return refusal(404, error.reason, error.message);
    case "unreachable":
      return refusal(503, error.reason, error.message);
    case "storage":
      return refusal(500, error.reason, error.message);
    default:
      return refusal(502, error.reason, error.message);
  }
};

/** The client's session here: the same credentials every other route of this environment takes. */
const authenticateClient = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  use: "rpc" | "media",
) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* serverAuth.authenticateWebSocketUpgrade(request, use).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
});

const proxyHttp = Effect.fn("PeerEnvironmentForward.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  environmentId: EnvironmentId,
  target: PeerForwardTarget | undefined,
  upstreamUrl: string,
  invalidated: Effect.Effect<void>,
) {
  const forward = yield* PeerEnvironmentForward;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient).pipe(
    HttpClient.transform((response) =>
      Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) return refusal(405, "method_not_allowed");
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders({
      ...forwardHeaders(request),
      ...(target === undefined ? {} : { authorization: `Bearer ${target.token}` }),
    }),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );
  const response = yield* httpClient
    .execute(upstreamRequest)
    .pipe(Effect.timeout(RESPONSE_HEADERS_TIMEOUT), Effect.result);
  if (Result.isFailure(response)) {
    yield* forward.forgetAddress(environmentId);
    return refusal(502, "unreachable", "The linked environment did not answer.");
  }
  const upstream = response.success;
  // Its session there ended: the next request gets a new one. The client's own session here is
  // fine, so this is not answered as a sign-in failure.
  if (upstream.status === 401 && target !== undefined) {
    yield* forward.invalidate(environmentId, target.token);
    return refusal(502, "forward_session_refused", "The linked environment refused the forward.");
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (DROPPED_RESPONSE_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  if (upstream.headers["content-encoding"] !== undefined) delete headers["content-length"];
  // A body of unknown length may arrive slowly; compression here would hold it back.
  if (headers["content-length"] === undefined) {
    headers["cache-control"] = headers["cache-control"]
      ? `${headers["cache-control"]}, no-transform`
      : "no-transform";
  }
  return HttpServerResponse.stream(upstream.stream.pipe(Stream.interruptWhen(invalidated)), {
    status: upstream.status,
    headers,
    ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
  });
});

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const FORWARD_PATH = new RegExp(`^${PEER_FORWARD_ROUTE_PREFIX}/([^/]+)(/.*)?$`);

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return refusal(400, "bad_request");
  const match = FORWARD_PATH.exec(url.value.pathname);
  const environmentId = Option.flatMap(Option.fromNullishOr(match?.[1]), (segment) => {
    try {
      return decodeEnvironmentId(decodeURIComponent(segment));
    } catch {
      return Option.none();
    }
  });
  if (Option.isNone(environmentId)) return refusal(404, "not_found");
  const path = match?.[2] ?? "/";
  const upgrade = isWebSocketUpgrade(request);
  const reads = request.method === "GET" || request.method === "HEAD";
  // Public on every environment: the descriptor, which a client reads before it holds a session,
  // and signed asset URLs, which are their own credential and load where no header can be set.
  const publicPath =
    !upgrade && reads && (path === DESCRIPTOR_PATH || path.startsWith(ASSET_PATH_PREFIX));
  let session: EnvironmentAuth.AuthenticatedSession | undefined;
  if (!publicPath) session = yield* authenticateClient(request, path === "/ws" ? "rpc" : "media");
  const forward = yield* PeerEnvironmentForward;
  const resolved = yield* forward.target(environmentId.value).pipe(Effect.result);
  if (Result.isFailure(resolved)) return unavailableResponse(resolved.failure);
  const target = resolved.success;
  const held = session?.scopes ?? [];
  if (session !== undefined && !target.scopes.every((scope) => held.includes(scope))) {
    return refusal(403, "client_access", "This session holds less access than the forward.");
  }
  const search = new URLSearchParams(url.value.search);
  // This environment's own ticket and proof were spent here.
  search.delete("wsTicket");
  search.delete("dpop");
  const query = search.size > 0 ? `?${search.toString()}` : "";
  const upstreamUrl = resolveEnvironmentUrl(target.url, `${path}${query}`).toString();
  const sessions = yield* SessionStore.SessionStore;
  const invalidated =
    session === undefined
      ? Effect.never
      : sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore);
  const sent = session === undefined ? undefined : target;
  if (upgrade) {
    const protocols = (request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((protocol) => protocol.trim())
      .filter((protocol) => protocol.length > 0);
    return yield* Effect.raceFirst(
      proxyWebSocket(request, upstreamUrl.replace(/^http/, "ws"), protocols, {
        ...forwardHeaders(request),
        ...(sent === undefined ? {} : { authorization: `Bearer ${sent.token}` }),
      }),
      invalidated.pipe(Effect.as(HttpServerResponse.empty())),
    );
  }
  return yield* proxyHttp(request, environmentId.value, sent, upstreamUrl, invalidated);
});

/**
 * Every method and path under `/peers/<environmentId>/`, HTTP and WebSocket alike. The service is
 * taken when the route is added, since route handlers otherwise read the server's own context.
 */
export const layerRoute = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const forward = yield* PeerEnvironmentForward;
    yield* router.add(
      "*",
      `${PEER_FORWARD_ROUTE_PREFIX}/*`,
      handler.pipe(Effect.provideService(PeerEnvironmentForward, forward)),
    );
  }),
);
