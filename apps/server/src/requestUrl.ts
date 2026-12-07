import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https`. Effect 4.1
 * stopped reading it, but TLS-terminating proxies in front of the server
 * (Tailscale Serve, tunnels) rely on it for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );

/**
 * `requestUrl` for the path the client sent. A route a prefixed router serves sees the path with
 * its prefix taken off, while a client signs the whole one in a DPoP proof.
 */
export const sentRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<URL> => {
  // Requests built in place of a server's (tests, adapters) may carry no original URL.
  const sent: string | undefined = request.originalUrl;
  if (sent === undefined) return requestUrl(request);
  let path = sent;
  if (!sent.startsWith("/")) {
    try {
      const url = new URL(sent);
      path = `${url.pathname}${url.search}`;
    } catch {
      return Option.none();
    }
  }
  return requestUrl(path === request.url ? request : request.modify({ url: path }));
};
