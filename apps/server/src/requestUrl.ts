import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https` and
 * `X-Forwarded-Host`. Effect 4.1 reads neither, but proxies in front of the
 * server (Tailscale Serve, tunnels, Host-rewriting HTTPS proxies) rely on them
 * for OAuth, DPoP and pairing URLs.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> => {
  const url = HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );
  const forwardedHost = request.headers["x-forwarded-host"]?.split(",")[0]?.trim();
  if (!forwardedHost || Option.isNone(url)) return url;
  const forwarded = URL.parse(`${url.value.protocol}//${forwardedHost}`);
  if (forwarded) {
    url.value.hostname = forwarded.hostname;
    url.value.port = forwarded.port;
  }
  return url;
};
