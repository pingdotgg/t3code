// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests exercise the real native loopback listener against local sockets.
import * as NodeHttp from "node:http";
import { setLocale } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import { parseMcpLoopbackAuthorizationRequest } from "@t3tools/shared/oauthCallback";
import { cancelMcpAuthCallback, receiveMcpAuthCallback } from "./McpAuthCallback.ts";

async function freePort() {
  const server = NodeHttp.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("address");
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function authorizationRequest(
  port: number,
  options: {
    readonly host?: "127.0.0.1" | "localhost";
    readonly state?: string;
    readonly path?: string;
  } = {},
) {
  const url = new URL("https://accounts.example.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "test-client",
    redirect_uri: `http://${options.host ?? "127.0.0.1"}:${port}${options.path ?? "/callback"}`,
    state: options.state ?? "state-token-1234",
    code_challenge: "challenge-token",
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

describe("desktop MCP OAuth callback helper", () => {
  it("parses valid loopback authorization URLs and rejects unsafe or non-loopback targets", () => {
    const valid = parseMcpLoopbackAuthorizationRequest(authorizationRequest(41_234));
    expect(valid).toMatchObject({
      redirectUri: "http://127.0.0.1:41234/callback",
      host: "127.0.0.1:41234",
      hostname: "127.0.0.1",
      port: 41_234,
      state: "state-token-1234",
    });

    // Rejects non-loopback redirect_uri, privileged ports, missing state, and remote plain HTTP auth URLs.
    expect(
      parseMcpLoopbackAuthorizationRequest(
        "https://accounts.example.com/auth?response_type=code&state=s&redirect_uri=https://evil.example/callback",
      ),
    ).toBeUndefined();
    expect(
      parseMcpLoopbackAuthorizationRequest(
        "https://accounts.example.com/auth?response_type=code&state=s&redirect_uri=http://127.0.0.1:80/callback",
      ),
    ).toBeUndefined();
    expect(
      parseMcpLoopbackAuthorizationRequest(
        "https://accounts.example.com/auth?response_type=code&redirect_uri=http://127.0.0.1:41234/callback",
      ),
    ).toBeUndefined();
    expect(
      parseMcpLoopbackAuthorizationRequest(
        "http://accounts.example.com/auth?response_type=code&state=s&redirect_uri=http://127.0.0.1:41234/callback",
      ),
    ).toBeUndefined();
  });

  it("ignores foreign requests and resolves the validated callback URL without leaking the code", async () => {
    const port = await freePort();
    const authorizationUrl = authorizationRequest(port, { state: "mcp-state-valid" });
    const listening = Promise.withResolvers<void>();
    const pending = receiveMcpAuthCallback(authorizationUrl, undefined, {
      onListening: () => listening.resolve(),
    });
    await listening.promise;

    const wrongState = await fetch(
      `http://127.0.0.1:${port}/callback?code=secret-code&state=wrong-state`,
    );
    expect(wrongState.status).toBe(400);

    const wrongPath = await fetch(
      `http://127.0.0.1:${port}/favicon.ico?code=secret-code&state=mcp-state-valid`,
    );
    expect(wrongPath.status).toBe(400);

    const wrongMethod = await fetch(
      `http://127.0.0.1:${port}/callback?code=secret-code&state=mcp-state-valid`,
      { method: "POST" },
    );
    expect(wrongMethod.status).toBe(400);

    const expected = `http://127.0.0.1:${port}/callback?code=secret-code&state=mcp-state-valid&scope=openid`;
    const response = await fetch(expected);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toContain("Return to T3 Code");
    expect(html).not.toContain("secret-code");
    expect(html).not.toContain("mcp-state-valid");

    expect(await pending).toEqual({ status: "received", callbackUrl: expected });
  });

  it("accepts localhost redirects and OAuth error callbacks", async ({ onTestFinished }) => {
    onTestFinished(async () => {
      await setLocale("en");
    });
    await setLocale("de");

    const port = await freePort();
    const authorizationUrl = authorizationRequest(port, {
      host: "localhost",
      state: "mcp-state-localhost",
    });
    const listening = Promise.withResolvers<void>();
    const pending = receiveMcpAuthCallback(authorizationUrl, undefined, {
      onListening: () => listening.resolve(),
    });
    await listening.promise;

    const expected = `http://localhost:${port}/callback?error=access_denied&state=mcp-state-localhost`;
    const response = await fetch(expected);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<html lang="de">');
    expect(html).toContain("Zurück zu T3 Code");
    expect(await pending).toEqual({ status: "received", callbackUrl: expected });
  });

  it("returns unavailable when the callback port is already occupied", async ({
    onTestFinished,
  }) => {
    const blocker = NodeHttp.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          blocker.closeAllConnections();
          blocker.close(() => resolve());
        }),
    );
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("address");

    const result = await receiveMcpAuthCallback(
      authorizationRequest(address.port, { state: "mcp-state-busy" }),
    );
    expect(result).toEqual({ status: "unavailable" });
  });

  it("cancels and releases its listener so the same port can be bound again", async () => {
    const port = await freePort();
    for (const viaSignal of [false, true]) {
      const authorizationUrl = authorizationRequest(port, {
        state: viaSignal ? "mcp-cancel-signal" : "mcp-cancel-fn",
      });
      const abort = new AbortController();
      const listening = Promise.withResolvers<void>();
      const pending = receiveMcpAuthCallback(authorizationUrl, abort.signal, {
        onListening: () => listening.resolve(),
      });
      await listening.promise;
      if (viaSignal) abort.abort();
      else cancelMcpAuthCallback(authorizationUrl);
      expect(await pending).toEqual({ status: "cancelled" });
    }

    const authorizationUrl = authorizationRequest(port, { state: "mcp-rebound" });
    const listening = Promise.withResolvers<void>();
    const pending = receiveMcpAuthCallback(authorizationUrl, undefined, {
      onListening: () => listening.resolve(),
    });
    await listening.promise;
    const expected = `http://127.0.0.1:${port}/callback?code=ok&state=mcp-rebound`;
    await fetch(expected);
    expect(await pending).toEqual({ status: "received", callbackUrl: expected });
  });
});
