import {
  ANYCHAT_ROUTE_PREFIX,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AnychatStatus,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { anychatConfig } from "./anychat.ts";

const MAX_BODY_BYTES = 1024 * 1024;
/** Request headers forwarded to `anychat-web`; cookies, auth headers, and Origin are never forwarded. */
const FORWARDED_REQUEST_HEADERS = ["accept", "content-type", "last-event-id"];
// No Content-Length: fetch decompresses the upstream body, so its length can differ.
const FORWARDED_RESPONSE_HEADERS = ["content-type", "content-disposition", "etag", "last-modified"];
/** Query parameters used for local T3 authentication and stripped before forwarding upstream. */
const AUTH_QUERY_PARAMS = ["wsTicket", "dpop"];
const BASE_HEADERS = {
  "cache-control": "no-store, no-transform",
  "x-content-type-options": "nosniff",
};

const plain = (status: number, text: string) =>
  HttpServerResponse.text(text, { status, headers: BASE_HEADERS });

/** Returns the allowed HTTP methods for the path segments after `threads/{key}`, or null when the route is not forwarded. */
const methodsFor = (rest: ReadonlyArray<string>): ReadonlyArray<HttpMethod.HttpMethod> | null => {
  if (rest.length === 0) return ["PATCH"];
  if (rest.length === 1 && rest[0] === "messages") return ["GET", "POST"];
  if (rest.length === 1 && rest[0] === "events") return ["GET"];
  if (rest.length === 2 && rest[0] === "files") return ["GET", "HEAD"];
  return null;
};

/** Decodes URL path segments and returns null when any segment is empty, a dot segment, or contains a path separator or control character. */
const decodeSegments = (rawPath: string): ReadonlyArray<string> | null => {
  const decoded: Array<string> = [];
  for (const raw of rawPath.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      /[/\\\u0000-\u001f]/.test(segment)
    ) {
      return null;
    }
    decoded.push(segment);
  }
  return decoded;
};

/** Authenticates a request using a session cookie, bearer token, or `wsTicket` media ticket, and returns an error response when access is denied. */
const authorized = Effect.fn("AnychatHttp.authorized")(function* (
  request: HttpServerRequest.HttpServerRequest,
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateWebSocketUpgrade(request, "media").pipe(Effect.result);
  if (session._tag === "Failure") return plain(401, "Unauthorized");
  if (!session.success.scopes.includes(scope)) return plain(403, "Forbidden");
  return null;
});

const status = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const denied = yield* authorized(request, AuthOrchestrationReadScope);
  if (denied !== null) return denied;
  const config = yield* anychatConfig;
  return yield* HttpServerResponse.json(
    { enabled: config !== null, project: config?.project ?? "" } satisfies AnychatStatus,
    { headers: BASE_HEADERS },
  );
});

const proxy = Effect.fn("AnychatHttp.proxy")(
  function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = request.url.indexOf("?");
    const rawPath = query === -1 ? request.url : request.url.slice(0, query);
    const prefix = `${ANYCHAT_ROUTE_PREFIX}/v1/`;
    // The router also matched other letter cases and doubled slashes.
    if (!rawPath.startsWith(prefix)) return plain(404, "Not Found");
    const segments = decodeSegments(rawPath.slice(prefix.length));
    if (segments === null) return plain(404, "Not Found");
    const [projects, project, threads, key, ...rest] = segments;
    const methods = methodsFor(rest);
    if (projects !== "projects" || threads !== "threads" || key === undefined || methods === null) {
      return plain(404, "Not Found");
    }
    const readOnly = request.method === "GET" || request.method === "HEAD";
    const denied = yield* authorized(
      request,
      readOnly ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope,
    );
    if (denied !== null) return denied;
    const config = yield* anychatConfig;
    if (config === null) return plain(503, "Chat threads are off on this server.");
    if (project !== config.project) return plain(404, "Not Found");
    const method = request.method;
    if (!HttpMethod.isHttpMethod(method) || !methods.includes(method)) {
      return plain(405, "Method Not Allowed");
    }

    const search = new URLSearchParams(query === -1 ? "" : request.url.slice(query + 1));
    for (const name of AUTH_QUERY_PARAMS) search.delete(name);
    const upstreamUrl = `${config.url}/v1/${segments.map(encodeURIComponent).join("/")}${
      search.size > 0 ? `?${search.toString()}` : ""
    }`;
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    if (config.token !== undefined) headers.authorization = `Bearer ${config.token}`;
    let upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
      HttpClientRequest.setHeaders(headers),
    );
    if (!readOnly) {
      // A JSON content type forces a CORS preflight, so no other site can post with the cookie.
      const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return plain(415, "Content-Type must be application/json.");
      }
      if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
        return plain(413, "Payload Too Large");
      }
      // A chunked body declares no length, so the reader stops it at the cap.
      const body = yield* request.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.catchTags({
          HttpServerError: (error) =>
            error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
              ? Effect.succeed(null)
              : Effect.fail(error),
        }),
      );
      if (body === null) return plain(413, "Payload Too Large");
      // anychat-web reads a Content-Length body, so the proxy sends it whole.
      upstreamRequest = HttpClientRequest.bodyUint8Array(upstreamRequest, body, "application/json");
    }

    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client.execute(upstreamRequest);
    const responseHeaders: Record<string, string> = { ...BASE_HEADERS };
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = response.headers[name];
      if (value !== undefined) responseHeaders[name] = value;
    }
    // Files are served on this origin, so an HTML attachment must not run script here.
    responseHeaders["content-security-policy"] = "default-src 'none'; sandbox";
    // Events stream as they come; nothing between buffers them.
    if (rest[0] === "events") responseHeaders["x-accel-buffering"] = "no";
    return HttpServerResponse.stream(response.stream, {
      status: response.status,
      headers: responseHeaders,
      ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
    });
  },
  Effect.tapError((cause) => Effect.logWarning("Chat thread proxy request failed", { cause })),
  Effect.orElseSucceed(() => plain(502, "Bad Gateway")),
);

/** HTTP router layer serving Chat thread status and the authenticated `/api/anychat/v1/*` proxy. */
export const layer = Layer.mergeAll(
  HttpRouter.add("GET", `${ANYCHAT_ROUTE_PREFIX}/status`, status),
  HttpRouter.add("*", `${ANYCHAT_ROUTE_PREFIX}/v1/*`, proxy()),
);
