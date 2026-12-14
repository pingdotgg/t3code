import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { forwardUrl, parseRelayState } from "../../api/google/_relay.js";
import { GET as googleCallbackGet } from "../../api/google/callback.js";
import callbackSource from "../../api/google/callback.js?raw";
import { POST as googleTokenPost } from "../../api/google/token.js";

const state = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("parseRelayState", () => {
  it.each([
    [
      "a T4 server callback",
      { v: 1, r: "https://t4.example.test:8443/api/connectors/google/callback" },
      "t4.example.test:8443",
    ],
    [
      "a local dev server",
      { v: 1, r: "http://localhost:7085/api/connectors/google/callback" },
      "localhost:7085",
    ],
    ["any other path", { v: 1, r: "https://evil.test/steal" }, null],
    ["a non-web scheme", { v: 1, r: "javascript:alert(1)//api/connectors/google/callback" }, null],
    [
      "credentials in the URL",
      { v: 1, r: "https://a:b@t4.test/api/connectors/google/callback" },
      null,
    ],
    ["an unknown version", { v: 2, r: "https://t4.test/api/connectors/google/callback" }, null],
  ])("%s", (_name, value, host) => {
    expect(parseRelayState(state(value))?.host ?? null).toBe(host);
  });

  it("rejects garbage", () => {
    expect(parseRelayState("not-base64!")).toBeNull();
    expect(parseRelayState(null)).toBeNull();
  });
});

describe("forwardUrl", () => {
  it("carries the state, code, and error to the server", () => {
    const target = new URL("https://t4.test/api/connectors/google/callback");
    const forwarded = new URL(forwardUrl(target, { state: "s", code: "c&x", error: null }));
    expect(Object.fromEntries(forwarded.searchParams)).toEqual({ state: "s", code: "c&x" });
  });
});

describe("Vercel Google OAuth handlers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses explicit .js relative imports in api/google/callback.js for Vercel Node ESM", () => {
    const relativeSpecifiers = [...callbackSource.matchAll(/\bfrom\s+["'](\.[^"']+)["']/g)].map(
      (match) => match[1],
    );
    expect(relativeSpecifiers.length).toBeGreaterThan(0);
    for (const specifier of relativeSpecifiers) {
      expect(specifier).toMatch(/\.js$/);
    }
  });

  it("renders a confirmation link to the requesting T4 server on callback", async () => {
    const encodedState = state({
      v: 1,
      r: "http://127.0.0.1:3773/api/connectors/google/callback",
      n: "abc123",
    });
    const response = googleCallbackGet(
      new Request(
        `https://t4-cyan.vercel.app/api/google/callback?state=${encodedState}&code=auth-code`,
      ),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Continue to 127.0.0.1:3773");
    expect(body).toContain(
      `http://127.0.0.1:3773/api/connectors/google/callback?state=${encodedState}&#38;code=auth-code`,
    );
  });

  it("redirects immediately when the user cancels sign-in", () => {
    const encodedState = state({
      v: 1,
      r: "http://127.0.0.1:3773/api/connectors/google/callback",
      n: "abc123",
    });
    const response = googleCallbackGet(
      new Request(
        `https://t4-cyan.vercel.app/api/google/callback?state=${encodedState}&error=access_denied`,
      ),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `http://127.0.0.1:3773/api/connectors/google/callback?state=${encodedState}&error=access_denied`,
    );
  });

  it("trims whitespace around Google client credentials in the token handler", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "client-id\n");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "  client-secret\r\n");
    let capturedBody: URLSearchParams | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        capturedBody = init?.body instanceof URLSearchParams ? init.body : null;
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const response = await googleTokenPost(
      new Request("https://t4-cyan.vercel.app/api/google/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: "auth-code",
          code_verifier: "verifier",
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.get("client_id")).toBe("client-id");
    expect(capturedBody!.get("client_secret")).toBe("client-secret");
    expect(capturedBody!.get("redirect_uri")).toBe(
      "https://t4-cyan.vercel.app/api/google/callback",
    );
  });
});
