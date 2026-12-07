import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import {
  AssetLinkedViewError,
  AssetSigningKeyLoadError,
  LINKED_VIEW_ROUTE_PREFIX,
} from "@t3tools/contracts";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";

// A view stays open for a working day; the client asks for a new URL when it opens the view again.
const LINKED_VIEW_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const SIGNATURE_CONTEXT = "linked-view:";

const LinkedViewClaims = Schema.Struct({ viewId: Schema.String, expiresAt: Schema.Number });
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(LinkedViewClaims));
const encodeClaims = (claims: typeof LinkedViewClaims.Type) => JSON.stringify(claims);

/**
 * A URL that serves the linked view through this server. The token in the path is the only
 * credential: the view runs in a sandboxed frame with an opaque origin, which sends no cookies,
 * and every relative URL the view uses keeps the token.
 */
export const issueLinkedViewUrl = Effect.fn("LinkedViews.issueUrl")(function* (viewId: string) {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(
      (cause) => new AssetLinkedViewError({ viewId, reason: "settings-unavailable", cause }),
    ),
  );
  if (!settings.linkedViews.some((view) => view.id === viewId)) {
    return yield* new AssetLinkedViewError({ viewId, reason: "not-found" });
  }
  const expiresAt = (yield* Clock.currentTimeMillis) + LINKED_VIEW_TOKEN_TTL_MS;
  const payload = base64UrlEncode(encodeClaims({ viewId, expiresAt }));
  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(`${SIGNATURE_CONTEXT}${payload}`)
    .pipe(
      Effect.mapError(
        (cause) =>
          new AssetSigningKeyLoadError({ resource: { _tag: "linked-view", viewId }, cause }),
      ),
    );
  return { relativeUrl: `${LINKED_VIEW_ROUTE_PREFIX}/${payload}.${signature}/`, expiresAt };
});

// T3's own credentials and hop-by-hop headers stay on this side.
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "origin",
  "referer",
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "set-cookie",
  "clear-site-data",
  "content-security-policy",
]);

/**
 * Keeps the view sandboxed even when its URL is opened as a page of its own, so the upstream's
 * scripts never run with this origin's storage and credentials.
 */
const VIEW_CONTENT_SECURITY_POLICY = "sandbox allow-scripts allow-forms allow-popups";

// Only the sandboxed view's own origin, which sends no credentials; the path token is the credential.
const VIEW_CORS_HEADERS = { "access-control-allow-origin": "null", vary: "origin" };

const notFound = HttpServerResponse.text("Not Found", { status: 404 });

const resolveView = Effect.fnUntraced(function* (token: string) {
  const [payload, signature] = token.split(".");
  if (payload === undefined || signature === undefined) return undefined;
  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(`${SIGNATURE_CONTEXT}${payload}`, signature).pipe(
    Effect.tapError((cause) => Effect.logError("Failed to load the asset signing key.", { cause })),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) return undefined;
  const claims = decodeClaims(base64UrlDecodeUtf8(payload));
  if (Option.isNone(claims) || claims.value.expiresAt <= (yield* Clock.currentTimeMillis)) {
    return undefined;
  }
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  return settings.linkedViews.find((view) => view.id === claims.value.viewId);
});

/** The upstream URL for a path below the view's token, or undefined when it would leave the upstream. */
export function upstreamUrl(upstream: string, path: string, search: string): string | undefined {
  const base = new URL(upstream.endsWith("/") ? upstream : `${upstream}/`);
  const target = new URL(path.replace(/^\/+/, ""), base);
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return undefined;
  target.search = search;
  return target.toString();
}

export const layerLinkedViewRoute = HttpRouter.add(
  "*",
  `${LINKED_VIEW_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
    const suffix = url.value.pathname.slice(`${LINKED_VIEW_ROUTE_PREFIX}/`.length);
    const separator = suffix.indexOf("/");
    if (separator <= 0) return notFound;
    const view = yield* resolveView(suffix.slice(0, separator));
    if (view === undefined) return notFound;
    const target = upstreamUrl(view.upstream, suffix.slice(separator), url.value.search);
    if (target === undefined) return notFound;
    // The view's frame has an opaque origin, so its own fetches arrive as cross-origin from "null".
    const fromView = request.headers.origin === "null";
    if (fromView && request.method === "OPTIONS") {
      return HttpServerResponse.empty({
        status: 204,
        headers: {
          ...VIEW_CORS_HEADERS,
          "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
          "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "",
          "access-control-max-age": "600",
        },
      });
    }
    const method = request.method;
    if (!HttpMethod.isHttpMethod(method)) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!DROPPED_REQUEST_HEADERS.has(name) && value !== undefined) headers[name] = value;
    }
    headers["x-forwarded-prefix"] = `${LINKED_VIEW_ROUTE_PREFIX}/${suffix.slice(0, separator)}`;
    const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* httpClient.execute(
      HttpClientRequest.make(method)(target).pipe(
        HttpClientRequest.setHeaders(headers),
        method === "GET" || method === "HEAD"
          ? (self) => self
          : HttpClientRequest.bodyStream(request.stream, {
              contentType: request.headers["content-type"],
            }),
      ),
    );
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (!DROPPED_RESPONSE_HEADERS.has(name) && value !== undefined) responseHeaders[name] = value;
    }
    responseHeaders["content-security-policy"] = VIEW_CONTENT_SECURITY_POLICY;
    responseHeaders["x-content-type-options"] = "nosniff";
    if (fromView) Object.assign(responseHeaders, VIEW_CORS_HEADERS);
    return HttpServerResponse.stream(response.stream, {
      status: response.status,
      headers: responseHeaders,
      ...(responseHeaders["content-type"] ? { contentType: responseHeaders["content-type"] } : {}),
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Linked view request failed.", { cause }).pipe(
        Effect.as(HttpServerResponse.text("Bad Gateway", { status: 502 })),
      ),
    ),
  ),
  // The token in the path is a bearer credential.
  { redactedParams: ["*"] },
);
