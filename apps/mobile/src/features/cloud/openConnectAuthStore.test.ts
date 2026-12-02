import * as NodeCrypto from "node:crypto";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-constants", () => ({
  default: { expoConfig: { scheme: ["t3code-dev", "mncode-dev"], extra: {} } },
}));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (length: number) => new Uint8Array(NodeCrypto.randomBytes(length)),
  digest: async (_alg: string, data: Uint8Array) =>
    new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest()).buffer,
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(),
}));
vi.mock("../../lib/protectedData", () => ({
  whenProtectedDataAvailable: vi.fn(async () => undefined),
}));

import {
  createOpenConnectAuthClient,
  createPkceChallenge,
  type OpenConnectAuthStorage,
} from "./openConnectAuthStore";

function memoryStorage(initial: string | null = null): OpenConnectAuthStorage & {
  value: string | null;
} {
  const store = {
    value: initial,
    async getItem() {
      return store.value;
    },
    async setItem(next: string) {
      store.value = next;
    },
    async removeItem() {
      store.value = null;
    },
  };
  return store;
}

const nodeCrypto = {
  randomBytes: (length: number) => new Uint8Array(NodeCrypto.randomBytes(length)),
  sha256: async (data: Uint8Array) =>
    new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest()),
};

describe("openConnectAuthStore", () => {
  it("generates RFC 7636 S256 PKCE verifier and challenge", async () => {
    const { codeVerifier, codeChallenge } = await createPkceChallenge(nodeCrypto);
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    const expected = NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url");
    expect(codeChallenge).toBe(expected);
  });

  it("performs OAuth 2.1 PKCE signIn, fetches /v1/auth/me, and persists session", async () => {
    const storage = memoryStorage();
    let nowMs = 1_000_000;
    let capturedAuthUrl: URL | null = null;
    let capturedTokenParams: URLSearchParams | null = null;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://relay.example.test/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://relay.example.test",
          authorization_endpoint: "https://relay.example.test/oauth/authorize",
          token_endpoint: "https://relay.example.test/oauth/token",
          device_authorization_endpoint: "https://relay.example.test/oauth/device_authorization",
          jwks_uri: "https://relay.example.test/oauth/jwks.json",
          userinfo_endpoint: "https://relay.example.test/v1/auth/me",
          grant_types_supported: ["authorization_code", "refresh_token"],
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          dpop_signing_alg_values_supported: ["ES256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["openid", "profile", "email"],
          openconnect_version: "2",
          passkeys_enabled: true,
          signup_mode: "open",
          providers_enabled: ["apple", "github", "google"],
          rp_id: "relay.example.test",
        });
      }
      if (url === "https://relay.example.test/oauth/token") {
        capturedTokenParams = new URLSearchParams(String(init?.body ?? ""));
        return Response.json({
          access_token: "oc_at_1",
          token_type: "Bearer",
          expires_in: 1800,
          refresh_token: "oc_rt_1",
          scope: "openid profile email",
        });
      }
      if (url === "https://relay.example.test/v1/auth/me") {
        expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
          "Bearer oc_at_1",
        );
        return Response.json({
          user: {
            id: "usr_123",
            email: "marcus@example.com",
            displayName: "Marcus",
            avatarUrl: null,
            createdAt: "2026-11-29T00:00:00.000Z",
            passkeyCount: 1,
            linkedProviders: ["github"],
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = createOpenConnectAuthClient({
      relayUrl: "https://relay.example.test",
      redirectUri: () => "t3code-dev://auth/callback",
      storage,
      fetchImpl,
      crypto: nodeCrypto,
      now: () => nowMs,
      openAuthSession: async (url, redirectUri) => {
        expect(redirectUri).toBe("t3code-dev://auth/callback");
        capturedAuthUrl = new URL(url);
        const returnTo = capturedAuthUrl.searchParams.get("return_to");
        const authorizeUrl = new URL(returnTo!);
        const state = authorizeUrl.searchParams.get("state")!;
        return {
          type: "success",
          url: `t3code-dev://auth/callback?code=oc_code_abc&state=${encodeURIComponent(state)}`,
        };
      },
    });

    const discovery = await client.fetchDiscovery();
    expect(discovery.providers_enabled).toEqual(["apple", "github", "google"]);

    const res = await client.signIn({ provider: "github" });
    expect(res).toEqual({
      status: "signed_in",
      account: {
        accountId: "usr_123",
        email: "marcus@example.com",
        displayName: "Marcus",
        avatarUrl: null,
        linkedProviders: ["github"],
        passkeyCount: 1,
      },
    });

    expect(capturedAuthUrl!.pathname).toBe("/v1/auth/oidc/github/start");
    const innerAuthorize = new URL(capturedAuthUrl!.searchParams.get("return_to")!);
    expect(innerAuthorize.pathname).toBe("/oauth/authorize");
    expect(innerAuthorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(capturedTokenParams!.get("grant_type")).toBe("authorization_code");
    expect(capturedTokenParams!.get("code")).toBe("oc_code_abc");
    expect(capturedTokenParams!.get("redirect_uri")).toBe("t3code-dev://auth/callback");
    const expectedChallenge = NodeCrypto.createHash("sha256")
      .update(capturedTokenParams!.get("code_verifier")!)
      .digest("base64url");
    expect(innerAuthorize.searchParams.get("code_challenge")).toBe(expectedChallenge);

    expect(storage.value).toBeTruthy();
    expect(await client.getToken()).toBe("oc_at_1");
  });

  it("rotates refresh tokens with single-flight deduplication and clears on invalid_grant", async () => {
    const storage = memoryStorage(
      JSON.stringify({
        relayUrl: "https://relay.example.test",
        accessToken: "oc_at_expiring",
        refreshToken: "oc_rt_1",
        expiresAtMs: 1_030_000,
        account: {
          accountId: "usr_123",
          email: "marcus@example.com",
          displayName: "Marcus",
          avatarUrl: null,
          linkedProviders: [],
          passkeyCount: 1,
        },
      }),
    );
    let nowMs = 1_000_000;
    let refreshCount = 0;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://relay.example.test/oauth/token") {
        refreshCount += 1;
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("user_id")).toBe("usr_123");
        if (refreshCount === 1) {
          expect(body.get("refresh_token")).toBe("oc_rt_1");
          return Response.json({
            access_token: "oc_at_2",
            token_type: "Bearer",
            expires_in: 1800,
            refresh_token: "oc_rt_2",
            scope: "openid profile",
          });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = createOpenConnectAuthClient({
      relayUrl: "https://relay.example.test",
      storage,
      fetchImpl,
      crypto: nodeCrypto,
      now: () => nowMs,
    });

    const [tok1, tok2] = await Promise.all([client.getToken(), client.getToken()]);
    expect(tok1).toBe("oc_at_2");
    expect(tok2).toBe("oc_at_2");
    expect(refreshCount).toBe(1);

    // Advance past expiry; server rejects refresh token -> session is cleared cleanly.
    nowMs += 1_800_000;
    expect(await client.getToken()).toBeNull();
    expect(client.getState().isSignedIn).toBe(false);
    expect(storage.value).toBeNull();
  });

  it("calls POST /v1/auth/logout on signOut and DELETE /v1/auth/account on deleteAccount", async () => {
    const storage = memoryStorage(
      JSON.stringify({
        relayUrl: "https://relay.example.test",
        accessToken: "oc_at_live",
        refreshToken: "oc_rt_live",
        expiresAtMs: 999_999,
        account: {
          accountId: "usr_123",
          email: "marcus@example.com",
          displayName: "Marcus",
          avatarUrl: null,
          linkedProviders: [],
          passkeyCount: 1,
        },
      }),
    );
    const calls: Array<{ method: string; url: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ method: init?.method ?? "GET", url });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const client = createOpenConnectAuthClient({
      relayUrl: "https://relay.example.test",
      storage,
      fetchImpl,
      crypto: nodeCrypto,
      now: () => 1_000_000,
    });

    await client.signOut();
    expect(fetchImpl).toHaveBeenCalledWith("https://relay.example.test/v1/auth/logout", {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer oc_at_live",
        "content-type": "application/json",
      },
      body: JSON.stringify({ refresh_token: "oc_rt_live" }),
    });
    expect(calls).toContainEqual({
      method: "POST",
      url: "https://relay.example.test/v1/auth/logout",
    });
    expect(client.getState().isSignedIn).toBe(false);
    expect(storage.value).toBeNull();

    // Restore session and test deleteAccount
    storage.value = JSON.stringify({
      relayUrl: "https://relay.example.test",
      accessToken: "oc_at_live2",
      refreshToken: "oc_rt_live2",
      expiresAtMs: 5_000_000,
      account: {
        accountId: "usr_123",
        email: "marcus@example.com",
        displayName: "Marcus",
        avatarUrl: null,
        linkedProviders: [],
        passkeyCount: 1,
      },
    });
    const client2 = createOpenConnectAuthClient({
      relayUrl: "https://relay.example.test",
      storage,
      fetchImpl,
      crypto: nodeCrypto,
      now: () => 1_000_000,
    });
    await client2.deleteAccount();
    expect(calls).toContainEqual({
      method: "DELETE",
      url: "https://relay.example.test/v1/auth/account",
    });
    expect(client2.getState().isSignedIn).toBe(false);
    expect(storage.value).toBeNull();
  });

  it("discards an in-flight refresh_token response if signOut completes before it resolves", async () => {
    const storage = memoryStorage(
      JSON.stringify({
        relayUrl: "https://relay.example.test",
        accessToken: "oc_at_expiring",
        refreshToken: "oc_rt_1",
        expiresAtMs: 1_030_000,
        account: {
          accountId: "usr_123",
          email: "marcus@example.com",
          displayName: "Marcus",
          avatarUrl: null,
          linkedProviders: [],
          passkeyCount: 1,
        },
      }),
    );

    const refreshGate = Promise.withResolvers<Response>();
    const refreshStarted = Promise.withResolvers<void>();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://relay.example.test/oauth/token") {
        refreshStarted.resolve();
        return refreshGate.promise;
      }
      if (url === "https://relay.example.test/v1/auth/logout") {
        return Response.json({ ok: true });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = createOpenConnectAuthClient({
      relayUrl: "https://relay.example.test",
      storage,
      fetchImpl,
      crypto: nodeCrypto,
      now: () => 1_000_000,
    });

    const staleTokenPromise = client.getToken();
    await refreshStarted.promise;

    await client.signOut();
    expect(client.getState().isSignedIn).toBe(false);
    expect(storage.value).toBeNull();

    refreshGate.resolve(
      Response.json({
        access_token: "oc_at_stale_resurrection",
        token_type: "Bearer",
        expires_in: 1800,
        refresh_token: "oc_rt_stale",
        scope: "openid profile",
      }),
    );

    expect(await staleTokenPromise).toBeNull();
    expect(client.getState().isSignedIn).toBe(false);
    expect(client.getState().userId).toBeNull();
    expect(storage.value).toBeNull();
    expect(await client.getToken()).toBeNull();
  });
});
