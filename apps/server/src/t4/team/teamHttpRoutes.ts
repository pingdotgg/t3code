import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  TEAM_JOIN_PREVIEW_ROUTE,
  TEAM_JOIN_STATUS_ROUTE,
  TEAM_JOIN_SUBMIT_ROUTE,
  TEAM_MACHINE_ONBOARD_ROUTE,
  TEAM_MACHINE_PROXY_PREFIX,
  TEAM_MACHINE_TUNNEL_ROUTE,
  TEAM_PROXY_AUTH_HEADER,
  TEAM_PROXY_PREFIX_HEADER,
  TEAM_PROXY_TICKET_PARAM,
  TeamJoinPreviewRequest,
  TeamJoinStatusRequest,
  TeamJoinSubmitRequest,
  TeamMachineOnboardRequest,
  type TeamMeshError,
} from "@t3tools/contracts/teamMesh";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { upstreamWebSocketConstructor } from "../../device/DeviceHubProxy.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as MachineTunnelHub from "./MachineTunnelHub.ts";
import { parseMachineProxyPath } from "./teamAccessPolicy.ts";
import * as TeamMeshService from "./TeamMeshService.ts";

const MAX_PUBLIC_BODY_BYTES = 8 * 1024;

const PRIVATE_NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const decodeJoinPreview = Schema.decodeUnknownEffect(TeamJoinPreviewRequest);
const decodeJoinSubmit = Schema.decodeUnknownEffect(TeamJoinSubmitRequest);
const decodeJoinStatus = Schema.decodeUnknownEffect(TeamJoinStatusRequest);
const decodeMachineOnboard = Schema.decodeUnknownEffect(TeamMachineOnboardRequest);

const statusForMeshError = (error: TeamMeshError): number => {
  switch (error.reason) {
    case "invalid":
      return 400;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "expired":
    case "exhausted":
      return 410;
    case "unavailable":
      return 503;
    case "storage":
      return 500;
  }
};

const jsonResponse = (body: unknown, status = 200) =>
  HttpServerResponse.json(body, { status, headers: PRIVATE_NO_STORE_HEADERS }).pipe(
    Effect.orElseSucceed(() =>
      HttpServerResponse.text("Internal Server Error", {
        status: 500,
        headers: PRIVATE_NO_STORE_HEADERS,
      }),
    ),
  );

const jsonMeshError = (error: TeamMeshError) =>
  jsonResponse({ reason: error.reason, message: error.message }, statusForMeshError(error));

const DROPPED_PROXY_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "content-length",
  "accept-encoding",
  TEAM_PROXY_AUTH_HEADER,
]);

const DROPPED_PROXY_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "set-cookie",
  "clear-site-data",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const stripHubTicketParam = (search: string): string => {
  if (!search) return "";
  const params = new URLSearchParams(search);
  params.delete(TEAM_PROXY_TICKET_PARAM);
  const next = params.toString();
  return next.length > 0 ? `?${next}` : "";
};

const buildUpstreamHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  proxyPrefix: string,
  externalUrl: URL,
): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_PROXY_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  headers["x-forwarded-proto"] = externalUrl.protocol.replace(/:$/u, "");
  headers["x-forwarded-host"] = externalUrl.host;
  headers[TEAM_PROXY_PREFIX_HEADER] = proxyPrefix;
  return headers;
};

const headersWithoutTargetAuth = (raw: Headers.Headers): Headers.Headers =>
  Headers.remove(Headers.remove(raw, "authorization"), "dpop");

const readBodyBytes = (request: HttpServerRequest.HttpServerRequest) =>
  request.method === "GET" || request.method === "HEAD"
    ? Effect.undefined
    : Stream.runCollect(request.stream).pipe(
        Effect.map((chunks) => Buffer.concat(chunks)),
        Effect.orElseSucceed(() => undefined),
      );

const pumpFrames =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Socket, sink: Socket.Writer) {
    const { pull } = yield* source.reader;
    while (true) {
      yield* sink.writeAll(yield* pull);
    }
  });

const routes = Effect.gen(function* () {
  const teamMesh = yield* TeamMeshService.TeamMeshService;
  const tunnelHub = yield* MachineTunnelHub.MachineTunnelHub;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;

  const parseJsonBody = <A, E>(
    request: HttpServerRequest.HttpServerRequest,
    decode: (input: unknown) => Effect.Effect<A, E>,
  ) =>
    request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_PUBLIC_BODY_BYTES)),
      Effect.flatMap(decode),
      Effect.option,
    );

  const authenticateHubProxyCaller = Effect.fn("teamHttpRoutes.authenticateHubProxyCaller")(
    function* (request: HttpServerRequest.HttpServerRequest, parsedUrl: URL) {
      const headerTicket = request.headers[TEAM_PROXY_AUTH_HEADER];
      const bearerTicket =
        typeof headerTicket === "string" && /^Bearer /iu.test(headerTicket)
          ? headerTicket.slice("Bearer ".length).trim()
          : parsedUrl.searchParams.get(TEAM_PROXY_TICKET_PARAM);
      if (bearerTicket) {
        const verified = yield* teamMesh.verifyProxyTicket(bearerTicket);
        if (verified !== null) {
          const sessions = yield* serverAuth
            .listClientSessions(verified.sessionId)
            .pipe(Effect.orElseSucceed(() => []));
          const active = sessions.find((s) => s.sessionId === verified.sessionId);
          return {
            subject: active?.subject ?? verified.subject,
            scopes: active?.scopes ?? [],
          };
        }
      }
      const session = yield* serverAuth
        .authenticateHttpRequest(
          request.modify({ headers: headersWithoutTargetAuth(request.headers) }),
        )
        .pipe(Effect.option);
      if (Option.isSome(session)) {
        return {
          subject: session.value.subject,
          scopes: session.value.scopes,
        };
      }
      return null;
    },
  );

  const handleMachineProxy = Effect.fn("teamHttpRoutes.handleMachineProxy")(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsedUrl = requestUrl(request);
    if (Option.isNone(parsedUrl)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }
    const target = parseMachineProxyPath(parsedUrl.value.pathname);
    if (target === null) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const caller = yield* authenticateHubProxyCaller(request, parsedUrl.value);
    if (caller === null) {
      return yield* jsonResponse(
        { code: "hub_auth_required", message: "Sign in to the team hub first." },
        401,
      );
    }

    const allowed = yield* teamMesh.canProxyMachine(caller, target.environmentId);
    if (!allowed) {
      return yield* jsonResponse(
        { code: "machine_access_denied", message: "You do not have access to this machine." },
        403,
      );
    }

    const upstreamSearch = stripHubTicketParam(parsedUrl.value.search);
    const upstreamPathWithQuery = `${target.upstreamPath}${upstreamSearch}`;
    const forwardedHeaders = buildUpstreamHeaders(request, target.proxyPrefix, parsedUrl.value);

    const hasTunnel = yield* tunnelHub.isOnline(target.environmentId);
    if (hasTunnel) {
      if (isWebSocketUpgrade(request)) {
        const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
        const protocolsHeader = request.headers["sec-websocket-protocol"];
        const protocols =
          typeof protocolsHeader === "string"
            ? protocolsHeader
                .split(",")
                .map((p) => p.trim())
                .filter((p) => p.length > 0)
            : [];
        const untrack = yield* tunnelHub.trackClientSocket({
          subject: caller.subject,
          environmentId: target.environmentId,
          close: () => transport.destroy(),
        });
        return yield* Effect.gen(function* () {
          const tunneled = yield* tunnelHub.openProxiedWebSocket({
            environmentId: target.environmentId,
            path: upstreamPathWithQuery,
            headers: forwardedHeaders,
            protocols,
          });
          const client = yield* request.upgrade;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const clientWriter = yield* client.writer;
              const { pull } = yield* client.reader;
              const toClient = Effect.gen(function* () {
                while (true) {
                  const next = yield* Queue.take(tunneled.incoming);
                  if (Option.isNone(next)) return;
                  yield* clientWriter.write(next.value);
                }
              });
              const toUpstream = Effect.gen(function* () {
                const encoder = new TextEncoder();
                while (true) {
                  const chunks = yield* pull;
                  for (const chunk of chunks) {
                    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
                    yield* tunneled.send(bytes);
                  }
                }
              });
              return yield* Effect.raceFirst(toClient, toUpstream);
            }),
          ).pipe(
            Effect.ensuring(tunneled.close),
            Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
            Effect.ignoreCause,
          );
          return HttpServerResponse.empty();
        }).pipe(
          Effect.ensuring(untrack),
          Effect.orElseSucceed(() =>
            HttpServerResponse.text("Bad Gateway: machine tunnel unavailable", { status: 502 }),
          ),
        );
      }

      const body = yield* readBodyBytes(request);
      return yield* tunnelHub
        .proxyHttp({
          environmentId: target.environmentId,
          method: request.method,
          path: upstreamPathWithQuery,
          headers: forwardedHeaders,
          ...(body !== undefined ? { body } : {}),
        })
        .pipe(
          Effect.map((res) => {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (!DROPPED_PROXY_RESPONSE_HEADERS.has(k.toLowerCase())) {
                headers[k] = v;
              }
            }
            headers["x-content-type-options"] = "nosniff";
            return HttpServerResponse.uint8Array(res.body, { status: res.status, headers });
          }),
          Effect.orElseSucceed(() =>
            HttpServerResponse.text("Bad Gateway: machine tunnel error", { status: 502 }),
          ),
        );
    }

    const resolvedPeer = yield* peerLinks.resolve(target.environmentId).pipe(Effect.option);
    if (Option.isNone(resolvedPeer)) {
      return yield* jsonResponse(
        {
          code: "machine_unreachable",
          message: "This machine is offline or not linked to the team hub.",
        },
        502,
      );
    }

    const peerBase = resolvedPeer.value.url.replace(/\/+$/u, "");
    const upstreamHttpUrl = `${peerBase}${upstreamPathWithQuery}`;

    if (isWebSocketUpgrade(request)) {
      const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
      const upstreamWsUrl = upstreamHttpUrl.replace(/^http/u, "ws");
      const protocolsHeader = request.headers["sec-websocket-protocol"];
      const protocols =
        typeof protocolsHeader === "string"
          ? protocolsHeader
              .split(",")
              .map((p) => p.trim())
              .filter((p) => p.length > 0)
          : [];
      const untrack = yield* tunnelHub.trackClientSocket({
        subject: caller.subject,
        environmentId: target.environmentId,
        close: () => transport.destroy(),
      });
      return yield* Effect.gen(function* () {
        const client = yield* request.upgrade;
        const upstream = yield* Socket.makeWebSocket(upstreamWsUrl, {
          openTimeout: "10 seconds",
          ...(protocols.length > 0 ? { protocols } : {}),
          headers: forwardedHeaders,
        }).pipe(Effect.provide(upstreamWebSocketConstructor));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const writeToClient = yield* client.writer;
            const writeToUpstream = yield* upstream.writer;
            return yield* Effect.raceFirst(
              pumpFrames(upstream, writeToClient),
              pumpFrames(client, writeToUpstream),
            );
          }),
        ).pipe(
          Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
          Effect.ignoreCause,
        );
        return HttpServerResponse.empty();
      }).pipe(
        Effect.ensuring(untrack),
        Effect.orElseSucceed(() => HttpServerResponse.text("Bad Gateway", { status: 502 })),
      );
    }

    const method = request.method;
    if (!HttpMethod.isHttpMethod(method)) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
    const scopedClient = HttpClient.withScope(httpClient);
    const upstreamRequest = HttpClientRequest.make(method)(upstreamHttpUrl).pipe(
      HttpClientRequest.setHeaders(forwardedHeaders),
      method === "GET" || method === "HEAD"
        ? (self) => self
        : HttpClientRequest.bodyStream(request.stream, {
            contentType: request.headers["content-type"],
          }),
    );
    return yield* scopedClient.execute(upstreamRequest).pipe(
      Effect.map((response) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (DROPPED_PROXY_RESPONSE_HEADERS.has(name.toLowerCase()) || value === undefined) {
            continue;
          }
          headers[name] = value;
        }
        headers["x-content-type-options"] = "nosniff";
        return HttpServerResponse.stream(response.stream, {
          status: response.status,
          headers,
        });
      }),
      Effect.orElseSucceed(() => HttpServerResponse.text("Bad Gateway", { status: 502 })),
    );
  });

  return Layer.mergeAll(
    HttpRouter.add(
      "POST",
      TEAM_JOIN_PREVIEW_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsed = yield* parseJsonBody(request, decodeJoinPreview);
        if (Option.isNone(parsed)) {
          return yield* jsonResponse(
            { reason: "invalid", message: "Invalid join preview request." },
            400,
          );
        }
        return yield* teamMesh.previewJoinLink(parsed.value.token).pipe(
          Effect.flatMap((preview) => jsonResponse(preview)),
          Effect.catchTags({ TeamMeshError: jsonMeshError }),
        );
      }),
    ),
    HttpRouter.add(
      "POST",
      TEAM_JOIN_SUBMIT_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsed = yield* parseJsonBody(request, decodeJoinSubmit);
        if (Option.isNone(parsed)) {
          return yield* jsonResponse(
            { reason: "invalid", message: "Please provide your name and a valid invite token." },
            400,
          );
        }
        return yield* teamMesh.submitJoin(parsed.value).pipe(
          Effect.flatMap((result) => jsonResponse(result)),
          Effect.catchTags({ TeamMeshError: jsonMeshError }),
        );
      }),
    ),
    HttpRouter.add(
      "POST",
      TEAM_JOIN_STATUS_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsed = yield* parseJsonBody(request, decodeJoinStatus);
        if (Option.isNone(parsed)) {
          return yield* jsonResponse(
            { reason: "invalid", message: "Invalid join status request." },
            400,
          );
        }
        return yield* teamMesh
          .pollJoinStatus(parsed.value.requestId, parsed.value.claimSecret)
          .pipe(
            Effect.flatMap((result) => jsonResponse(result)),
            Effect.catchTags({ TeamMeshError: jsonMeshError }),
          );
      }),
    ),
    HttpRouter.add(
      "POST",
      TEAM_MACHINE_ONBOARD_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsed = yield* parseJsonBody(request, decodeMachineOnboard);
        if (Option.isNone(parsed)) {
          return yield* jsonResponse(
            { reason: "invalid", message: "Invalid machine onboarding payload." },
            400,
          );
        }
        return yield* teamMesh.onboardMachine(parsed.value).pipe(
          Effect.flatMap((result) => jsonResponse(result)),
          Effect.catchTags({ TeamMeshError: jsonMeshError }),
        );
      }),
    ),
    HttpRouter.add(
      "GET",
      TEAM_MACHINE_TUNNEL_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const parsedUrl = requestUrl(request);
        if (Option.isNone(parsedUrl) || !isWebSocketUpgrade(request)) {
          return HttpServerResponse.text("Upgrade Required", { status: 426 });
        }
        const envId = parsedUrl.value.searchParams.get("environmentId");
        const authHeader = request.headers.authorization;
        const token =
          typeof authHeader === "string" && /^Bearer /iu.test(authHeader)
            ? authHeader.slice("Bearer ".length).trim()
            : parsedUrl.value.searchParams.get("token");
        if (!envId || !token) {
          return HttpServerResponse.text("Unauthorized", { status: 401 });
        }
        const valid = yield* teamMesh.verifyTunnelToken(envId as EnvironmentId, token);
        if (!valid) {
          return HttpServerResponse.text("Forbidden", { status: 403 });
        }
        const socket = yield* request.upgrade;
        yield* tunnelHub.attachTunnel(envId as EnvironmentId, socket);
        return HttpServerResponse.empty();
      }),
    ),
    HttpRouter.add("*", `${TEAM_MACHINE_PROXY_PREFIX}/*`, handleMachineProxy()),
    HttpRouter.add("*", TEAM_MACHINE_PROXY_PREFIX, handleMachineProxy()),
  );
});

export const layer = Layer.unwrap(routes);
