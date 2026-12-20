import {
  AuthOrchestrationReadScope,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  SSH_BRIDGE_ASSET_SEGMENT,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_AUTH_STATUS_HEADER,
  SSH_BRIDGE_MARKER_HEADER,
  SSH_BRIDGE_ROUTE_PREFIX,
  SSH_BRIDGE_TICKET_QUERY_PARAM,
  SshBridgeId,
} from "@t3tools/contracts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Socket from "effect/socket/Socket";

import { noiseHttpSession } from "../auth/noiseHttp.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import { isPeerRequest, PeerTrust } from "../peer/noiseTrust.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSshEnvironmentManager from "./ServerSshEnvironmentManager.ts";
import * as SshBridgeTickets from "./SshBridgeTickets.ts";

const decodeBridgeId = Schema.decodeUnknownOption(SshBridgeId);

const ALLOWED_WS_INNER_PATHS: ReadonlyArray<RegExp> = [
  /^\/ws$/,
  /^\/ws\/voice$/,
  /^\/api\/preview\/tunnel$/,
  /^\/api\/preview-stream\/ws$/,
  /^\/api\/device-hub\/.+$/,
];

const QUERY_TICKET_HTTP_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/device-hub(?:\/|$)/,
  /^\/api\/preview-stream\/upload$/,
  /^\/api\/preview-stream\/download$/,
];

const unauthorizedBridge = () =>
  HttpServerResponse.text("Unauthorized", {
    status: 401,
    headers: { [SSH_BRIDGE_AUTH_STATUS_HEADER]: "invalid" },
  });

const PEER_LINK_GET_PATHS = new Set<string>([
  "/.well-known/t3/environment",
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
]);

const PEER_LINK_POST_PATHS = new Set<string>([
  "/oauth/mcp/register",
  "/oauth/mcp/decision",
  "/oauth/mcp/token",
  "/oauth/mcp/revoke",
  "/mcp",
  "/api/peer-link/client-pairing",
]);

function isBridgePeerLinkInnerRoute(method: string, innerPath: string): boolean {
  if (method === "GET") return PEER_LINK_GET_PATHS.has(innerPath);
  if (method === "POST") {
    return (
      PEER_LINK_POST_PATHS.has(innerPath) || /^\/api\/attachments\/upload\/[^/]+$/.test(innerPath)
    );
  }
  return false;
}

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "content-length",
  "accept-encoding",
  SSH_BRIDGE_AUTH_HEADER,
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "set-cookie",
  "clear-site-data",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const extractBearerHeader = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(value.trim());
  return match?.[1]?.trim() || null;
};

interface ParsedBridgePath {
  readonly bridgeId: SshBridgeId;
  readonly assetTicket: string | null;
  readonly innerPath: string;
}

function parseBridgeRequestPath(rawRequestUrl: string): ParsedBridgePath | null {
  const rawPathname = rawRequestUrl.split("?", 1)[0] ?? "";
  if (!rawPathname.startsWith(`${SSH_BRIDGE_ROUTE_PREFIX}/`)) return null;
  if (rawPathname.includes("//") || rawPathname.includes("\\")) return null;
  // Reject encoded path separators or dots in directory segments before normalization.
  const directoryPortion = rawPathname.slice(0, rawPathname.lastIndexOf("/") + 1);
  if (/[%](?:2f|5c|2e|25)/iu.test(directoryPortion) || /%(?:2f|5c)/iu.test(rawPathname)) {
    return null;
  }
  const rest = rawPathname.slice(`${SSH_BRIDGE_ROUTE_PREFIX}/`.length);
  const rawSegments = rest.split("/");
  if (
    rawSegments.some(
      (segment) => segment === "." || segment === ".." || /^(?:\.|%2e)+$/iu.test(segment),
    )
  ) {
    return null;
  }

  const firstSlash = rest.indexOf("/");
  const rawBridgeId = firstSlash === -1 ? rest : rest.slice(0, firstSlash);
  const bridgeId = decodeBridgeId(rawBridgeId);
  if (Option.isNone(bridgeId)) return null;

  const afterId = firstSlash === -1 ? "/" : rest.slice(firstSlash);

  // Asset path-segment ticket form: /api/ssh-bridge/:bridgeId/a/:assetTicket/api/assets/...
  if (afterId.startsWith(`/${SSH_BRIDGE_ASSET_SEGMENT}/`)) {
    const assetRest = afterId.slice(`/${SSH_BRIDGE_ASSET_SEGMENT}/`.length);
    const ticketSlash = assetRest.indexOf("/");
    if (ticketSlash <= 0) return null;
    const assetTicket = assetRest.slice(0, ticketSlash);
    const innerPath = assetRest.slice(ticketSlash);
    if (!innerPath.startsWith("/api/assets/")) return null;
    return { bridgeId: bridgeId.value, assetTicket, innerPath };
  }

  // Forbid nested bridge chaining (`C -> A -> A2 -> B`).
  if (afterId === SSH_BRIDGE_ROUTE_PREFIX || afterId.startsWith(`${SSH_BRIDGE_ROUTE_PREFIX}/`)) {
    return null;
  }

  return { bridgeId: bridgeId.value, assetTicket: null, innerPath: afterId || "/" };
}

const pumpReader =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Reader, sink: Socket.Writer) {
    while (true) {
      yield* sink.writeAll(yield* source.pull);
    }
  });

const buildForwardedHeaders = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly outerUrl: URL;
  readonly upstreamOrigin: string;
  readonly noiseClient: boolean;
  readonly noisePeerOrigin: string | undefined;
}): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.request.headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  // Mark every proxied request so Host B never treats SSH loopback traffic as a local/direct client.
  headers[SSH_BRIDGE_MARKER_HEADER] = "1";
  headers.forwarded = headers.forwarded
    ? `${headers.forwarded}, for=_t3sshbridge`
    : "for=_t3sshbridge";
  if (input.noisePeerOrigin !== undefined) {
    const parsedOrigin = URL.parse(input.noisePeerOrigin);
    if (parsedOrigin !== null) {
      headers.host = parsedOrigin.host;
      headers["x-forwarded-proto"] = parsedOrigin.protocol === "https:" ? "https" : "http";
      return headers;
    }
  }
  if (input.noiseClient) {
    const rawHost = input.request.headers.host;
    headers.host =
      rawHost && !rawHost.endsWith(".invalid") ? rawHost : new URL(input.upstreamOrigin).host;
    headers["x-forwarded-proto"] = "https";
    return headers;
  }
  if (input.request.headers.host) {
    headers.host = input.request.headers.host;
  }
  headers["x-forwarded-proto"] =
    input.outerUrl.protocol === "https:"
      ? "https"
      : input.request.headers["x-forwarded-proto"] === "https"
        ? "https"
        : "http";
  return headers;
};

const proxyWebSocket = Effect.fn("SshBridgeProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  headers: Readonly<Record<string, string>>,
  invalidated: Effect.Effect<void>,
  bridgeId: SshBridgeId,
) {
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const protocols = (request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    ...(protocols.length > 0 ? { protocols } : {}),
    headers: { ...headers },
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* manager.trackActiveConnection(bridgeId);
      // Acquire upstream.reader before upgrading the client: Socket.makeWebSocket dials and waits
      // for open on reader acquisition, so handshake failures surface as HTTP 502 before upgrade.
      const upstreamReader = yield* upstream.reader.pipe(
        Effect.tapError(() => manager.invalidateTunnel(bridgeId)),
      );
      const writeToUpstream = yield* upstream.writer;
      const client = yield* request.upgrade;
      const clientReader = yield* client.reader;
      const writeToClient = yield* client.writer;
      yield* Effect.raceFirst(
        Effect.raceFirst(
          pumpReader(upstreamReader, writeToClient),
          pumpReader(clientReader, writeToUpstream),
        ),
        invalidated,
      ).pipe(Effect.ensuring(Effect.sync(() => transport.destroy())), Effect.ignoreCause);
      return HttpServerResponse.empty();
    }),
  ).pipe(
    Effect.orElseSucceed(() =>
      HttpServerResponse.jsonUnsafe(
        {
          error: "ssh_bridge_upstream_unavailable",
          message: "Could not open bridged WebSocket to the remote SSH environment.",
        },
        { status: 502 },
      ),
    ),
  );
});

const invalidationResponse = (
  manager: ServerSshEnvironmentManager.ServerSshEnvironmentManager["Service"],
  bridgeId: SshBridgeId,
) =>
  manager
    .isBridgeEnabled(bridgeId)
    .pipe(
      Effect.map((enabled) =>
        enabled ? unauthorizedBridge() : HttpServerResponse.text("Not Found", { status: 404 }),
      ),
    );

const proxyHttp = Effect.fn("SshBridgeProxy.proxyHttp")(function* (
  httpClient: HttpClient.HttpClient,
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  headers: Readonly<Record<string, string>>,
  invalidated: Effect.Effect<void>,
  bridgeId: SshBridgeId,
) {
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  if (method === "POST" || method === "PUT") {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    if (incoming?.socket !== undefined) {
      allowLongUpload(incoming);
    }
  }
  const scopedClient = HttpClient.withScope(httpClient);
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(headers),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );
  // Node's native http.request preserves the forwarded Host header (which Fetch/Undici overwrites)
  // and never follows upstream redirects.
  const response = yield* Effect.raceFirst(
    scopedClient.execute(upstreamRequest).pipe(
      Effect.tapError((error) =>
        error.reason._tag === "TransportError" ? manager.invalidateTunnel(bridgeId) : Effect.void,
      ),
      Effect.orElseSucceed(() =>
        HttpServerResponse.jsonUnsafe(
          {
            error: "ssh_bridge_upstream_unavailable",
            message: "The bridged SSH environment did not answer.",
          },
          { status: 502 },
        ),
      ),
    ),
    invalidated.pipe(Effect.andThen(invalidationResponse(manager, bridgeId))),
  );
  if (HttpServerResponse.isHttpServerResponse(response)) {
    return response;
  }
  const responseHeaders: Record<string, string> = {};
  const hasContentEncoding = response.headers["content-encoding"] !== undefined;
  for (const [name, value] of Object.entries(response.headers)) {
    const lower = name.toLowerCase();
    if (
      DROPPED_RESPONSE_HEADERS.has(lower) ||
      lower.startsWith("access-control-") ||
      (lower === "content-length" && hasContentEncoding) ||
      value === undefined
    ) {
      continue;
    }
    responseHeaders[lower] = value;
  }
  const trackedBody = Stream.unwrap(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* manager.trackActiveConnection(bridgeId).pipe(Scope.provide(scope));
      return response.stream.pipe(
        Stream.interruptWhen(invalidated),
        Stream.ensuring(Scope.close(scope, Exit.void)),
      );
    }),
  );
  return HttpServerResponse.stream(trackedBody, {
    status: response.status,
    headers: responseHeaders,
    ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
  });
});

const makeHandler = Effect.fn("SshBridgeProxy.handle")(function* (
  nodeHttpClient: HttpClient.HttpClient,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsed = parseBridgeRequestPath(request.url);
  if (parsed === null) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  if (request.method === "CONNECT") {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const upgrade = isWebSocketUpgrade(request);
  if (parsed.assetTicket !== null) {
    if (upgrade || (request.method !== "GET" && request.method !== "HEAD")) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
  } else if (upgrade && !ALLOWED_WS_INNER_PATHS.some((pattern) => pattern.test(parsed.innerPath))) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  // Gate 1: Verify the target exists and explicitly enables bridging BEFORE touching SSH.
  const manager = yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager;
  const enabled = yield* manager.isBridgeEnabled(parsed.bridgeId);
  if (!enabled) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  // Gate 2: Authenticate outer caller BEFORE waking the SSH tunnel.
  const sessions = yield* SessionStore.SessionStore;
  const tickets = yield* SshBridgeTickets.SshBridgeTickets;
  const peerTrust = yield* PeerTrust;
  const noiseSession = noiseHttpSession(request);
  const fromNoisePeer = isPeerRequest(request);

  let invalidated: Effect.Effect<void>;
  if (parsed.assetTicket !== null) {
    const verified = yield* tickets.verify(parsed.assetTicket, {
      bridgeId: parsed.bridgeId,
      kind: "asset",
    });
    if (Option.isNone(verified)) {
      return unauthorizedBridge();
    }
    const active = yield* sessions
      .isSessionActive(verified.value.sessionId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!active) {
      return unauthorizedBridge();
    }
    invalidated = Effect.raceFirst(
      sessions.awaitInvalidation(verified.value.sessionId).pipe(Effect.ignore),
      manager.awaitBridgeInvalidation(parsed.bridgeId),
    );
  } else if (noiseSession !== undefined) {
    if (!noiseSession.scopes.includes(AuthOrchestrationReadScope)) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const active = yield* sessions
      .isSessionActive(noiseSession.sessionId)
      .pipe(Effect.orElseSucceed(() => false));
    if (!active) {
      return unauthorizedBridge();
    }
    invalidated = Effect.raceFirst(
      sessions
        .awaitInvalidation(noiseSession.sessionId, noiseSession.proofKeyThumbprint)
        .pipe(Effect.ignore),
      manager.awaitBridgeInvalidation(parsed.bridgeId),
    );
  } else {
    const headerSecret = extractBearerHeader(request.headers[SSH_BRIDGE_AUTH_HEADER]);
    const allowQueryTicket =
      upgrade || QUERY_TICKET_HTTP_PATHS.some((pattern) => pattern.test(parsed.innerPath));
    const querySecret = allowQueryTicket
      ? (url.value.searchParams.get(SSH_BRIDGE_TICKET_QUERY_PARAM)?.trim() ?? null)
      : null;
    if (headerSecret === null && querySecret === null) {
      return unauthorizedBridge();
    }
    if (headerSecret !== null && headerSecret.startsWith("t3br_")) {
      if (upgrade) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      const verifiedPeer = yield* manager.verifyBridgePeerToken(headerSecret, parsed.bridgeId);
      if (Option.isNone(verifiedPeer)) {
        return unauthorizedBridge();
      }
      if (!isBridgePeerLinkInnerRoute(request.method, parsed.innerPath)) {
        return HttpServerResponse.text("Forbidden", { status: 403 });
      }
      invalidated = manager.awaitBridgeInvalidation(parsed.bridgeId, verifiedPeer.value.tokenId);
    } else {
      const ticketSecret = headerSecret ?? querySecret;
      if (ticketSecret === null) {
        return unauthorizedBridge();
      }
      const verified = yield* tickets.verify(ticketSecret, {
        bridgeId: parsed.bridgeId,
        kind: "api",
      });
      if (Option.isNone(verified)) {
        return unauthorizedBridge();
      }
      const active = yield* sessions
        .isSessionActive(verified.value.sessionId)
        .pipe(Effect.orElseSucceed(() => false));
      if (!active) {
        return unauthorizedBridge();
      }
      invalidated = Effect.raceFirst(
        sessions.awaitInvalidation(verified.value.sessionId).pipe(Effect.ignore),
        manager.awaitBridgeInvalidation(parsed.bridgeId),
      );
    }
  }

  // Gate 3: Resolve or wake the managed loopback SSH tunnel for this target.
  // Race against revocation/disable so a caller revoked during a cold wakeup never reaches Host B.
  const upstream = yield* Effect.raceFirst(
    manager.ensureBridgeUpstream(parsed.bridgeId).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            {
              error: "ssh_bridge_upstream_unavailable",
              message: error.message,
            },
            {
              status:
                error.reason === "bridge_disabled" || error.reason === "not_found" ? 404 : 502,
            },
          ),
        ),
      ),
    ),
    invalidated.pipe(Effect.andThen(invalidationResponse(manager, parsed.bridgeId))),
  );
  if (HttpServerResponse.isHttpServerResponse(upstream)) {
    return upstream;
  }

  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete(SSH_BRIDGE_TICKET_QUERY_PARAM);
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const forwardedHeaders = buildForwardedHeaders({
    request,
    outerUrl: url.value,
    upstreamOrigin: upstream.httpBaseUrl,
    noiseClient: noiseSession !== undefined,
    noisePeerOrigin: fromNoisePeer ? peerTrust?.origin : undefined,
  });

  if (upgrade) {
    const wsUrl = `${upstream.wsBaseUrl.replace(/\/+$/u, "")}${parsed.innerPath}${search}`;
    return yield* proxyWebSocket(request, wsUrl, forwardedHeaders, invalidated, parsed.bridgeId);
  }
  const httpUrl = `${upstream.httpBaseUrl.replace(/\/+$/u, "")}${parsed.innerPath}${search}`;
  return yield* proxyHttp(
    nodeHttpClient,
    request,
    httpUrl,
    forwardedHeaders,
    invalidated,
    parsed.bridgeId,
  );
});

export const layer = Layer.unwrap(
  Effect.map(HttpClient.HttpClient, (nodeHttpClient) =>
    HttpRouter.add("*", `${SSH_BRIDGE_ROUTE_PREFIX}/*`, makeHandler(nodeHttpClient), {
      redactedParams: ["*"],
    }),
  ),
).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
