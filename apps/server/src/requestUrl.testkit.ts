// @effect-diagnostics-next-line nodeBuiltinImport:off -- Signs requests as the connector does.
import * as NodeCrypto from "node:crypto";

export const testProxySecret = "scoped-gateway-test-secret";

export const proxyHeaders = (baseUrl: string, target: string, method = "GET") => ({
  "x-y3-connect-public-base-url": baseUrl,
  "x-y3-connect-proxy-sig": NodeCrypto.createHmac("sha256", testProxySecret)
    .update(`${method.toUpperCase()}\n${target}\n${baseUrl}`)
    .digest("hex"),
});

export function viaProxy(request: Request, baseUrl: string): Request {
  const { pathname, search } = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const [key, value] of Object.entries(
    proxyHeaders(baseUrl, pathname + search, request.method),
  )) {
    headers.set(key, value);
  }
  return new Request(request, { headers });
}
