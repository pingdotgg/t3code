// @effect-diagnostics-next-line nodeBuiltinImport:off -- Forwarded URI verification is synchronous at the HTTP boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { parseY3ConnectPublicBaseUrl } from "@t3tools/contracts/y3Connect";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https`. Effect 4.1
 * stopped reading it, but TLS-terminating proxies in front of the server
 * (Tailscale Serve, tunnels) rely on it. The pathname stays internal for routing.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );

// The router can rewrite request.url. Verify the target as it arrived on the socket.
const requestTarget = (request: HttpServerRequest.HttpServerRequest) =>
  request.source instanceof Request
    ? request.url
    : (NodeHttpServerRequest.toIncomingMessage(request)?.url ?? "/");

export function verifiedPublicBase(
  request: HttpServerRequest.HttpServerRequest,
  proxySecret: string | undefined,
) {
  const baseUrl = request.headers["x-y3-connect-public-base-url"];
  const signature = request.headers["x-y3-connect-proxy-sig"];
  if (!proxySecret || !baseUrl || !signature || !/^[0-9a-f]{64}$/u.test(signature)) return null;
  const parsed = parseY3ConnectPublicBaseUrl(baseUrl);
  if (parsed?.baseUrl !== baseUrl) return null;
  const target = requestTarget(request);
  if (!target.startsWith("/")) return null;
  const expected = NodeCrypto.createHmac("sha256", proxySecret)
    .update(`${request.method.toUpperCase()}\n${target}\n${baseUrl}`)
    .digest();
  const presented = Buffer.from(signature, "hex");
  return presented.length === expected.length && NodeCrypto.timingSafeEqual(presented, expected)
    ? parsed
    : null;
}

export const publicBaseUrl = (
  request: HttpServerRequest.HttpServerRequest,
  proxySecret: string | undefined,
): Option.Option<string> => {
  const forwarded = verifiedPublicBase(request, proxySecret);
  return forwarded === null
    ? Option.map(requestUrl(request), (url) => url.origin)
    : Option.some(forwarded.baseUrl);
};

export const buildPublicUrl = (baseUrl: string, pathname: string) =>
  `${baseUrl.replace(/\/$/u, "")}${pathname.startsWith("/") ? "" : "/"}${pathname}`;

export const publicRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
  proxySecret: string | undefined,
): Option.Option<URL> => {
  const forwarded = verifiedPublicBase(request, proxySecret);
  return forwarded === null
    ? requestUrl(request)
    : Option.fromNullOr(URL.parse(buildPublicUrl(forwarded.baseUrl, requestTarget(request))));
};
