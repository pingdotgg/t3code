import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { describe, expect, it } from "@effect/vitest";

import { buildPairingUrl } from "./auth/utils.ts";
import { buildPublicUrl, publicBaseUrl, publicRequestUrl, requestUrl } from "./requestUrl.ts";
import { proxyHeaders, testProxySecret } from "./requestUrl.testkit.ts";

const origin = "https://code.example.com";
const base = `${origin}/e/${"a".repeat(32)}`;
const lan = "http://192.168.1.4:3773";
const target = "/api/auth/session?foo=%2f&foo=1";
const signed = proxyHeaders(base, target);
const request = (headers: Record<string, string> = {}, method = "GET") =>
  HttpServerRequest.fromWeb(
    new Request(`${lan}${target}`, { headers: { host: "192.168.1.4:3773", ...headers }, method }),
  );

describe("public request URL", () => {
  it("adds a verified base without changing the internal target", () => {
    const incoming = request(signed);
    expect(Option.getOrThrow(requestUrl(incoming)).href).toBe(`${lan}${target}`);
    expect(Option.getOrThrow(publicBaseUrl(incoming, testProxySecret))).toBe(base);
    expect(Option.getOrThrow(publicRequestUrl(incoming, testProxySecret)).href).toBe(
      `${base}${target}`,
    );
    expect(buildPublicUrl(base, "/connect-agent")).toBe(`${base}/connect-agent`);
    expect(buildPairingUrl(base, "pairing-code")).toBe(`${base}/pair#token=pairing-code`);
  });

  it.each([
    { headers: signed, secret: undefined, name: "missing secret" },
    { headers: signed, secret: "", name: "empty secret" },
    { headers: signed, secret: "wrong", name: "wrong secret" },
    { headers: { ...signed, "x-y3-connect-proxy-sig": "a".repeat(64) }, name: "forged signature" },
    { headers: { ...signed, "x-y3-connect-proxy-sig": "aa" }, name: "short signature" },
    { headers: { ...signed, "x-y3-connect-proxy-sig": "" }, name: "missing signature" },
    { headers: signed, method: "POST", name: "wrong method" },
    { headers: proxyHeaders(base, "/api/auth/other?foo=%2f&foo=1"), name: "wrong path" },
    { headers: proxyHeaders(base, "/api/auth/session?foo=%2F&foo=1"), name: "wrong query bytes" },
    { headers: proxyHeaders(`${base}/`, target), name: "noncanonical base" },
    { headers: proxyHeaders(`${base}/subpath`, target), name: "invalid base path" },
    { headers: { "x-forwarded-prefix": `/e/${"a".repeat(32)}` }, name: "unsigned prefix" },
  ])("falls back to LAN for $name", (input) => {
    const secret = "secret" in input ? input.secret : testProxySecret;
    const incoming = request(input.headers, input.method);
    expect(Option.getOrThrow(publicBaseUrl(incoming, secret))).toBe(lan);
    expect(Option.getOrThrow(publicRequestUrl(incoming, secret)).href).toBe(`${lan}${target}`);
  });

  it("retains root URL resolution for legacy proxies and signed root requests", () => {
    const legacy = request({ host: "box.example.ts.net", "x-forwarded-proto": "https" });
    expect(Option.getOrThrow(publicRequestUrl(legacy, testProxySecret)).href).toBe(
      `https://box.example.ts.net${target}`,
    );
    expect(
      Option.getOrThrow(publicRequestUrl(request(proxyHeaders(origin, target)), testProxySecret))
        .href,
    ).toBe(`${origin}${target}`);
  });
});
