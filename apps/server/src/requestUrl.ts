import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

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
 * `requestUrl` as a client behind the Team Relay tunnel signed it. The tunnel serves this server
 * under a path the listener never sees; it goes back on for signature checks only.
 */
export const signedRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
): Option.Option<URL> =>
  Option.map(requestUrl(request), (url) => {
    const prefix = request.headers["x-forwarded-prefix"]?.replace(/\/+$/, "");
    if (!prefix) return url;
    const signed = new URL(url);
    signed.pathname = `${prefix}${url.pathname}`;
    return signed;
  });
