import { describe, expect, it } from "@effect/vitest";

import type { ControlPlaneFetch } from "./controlPlane.ts";
import {
  type ControlPlaneSession,
  createControlPlaneSignIns,
  tokenExpiry,
} from "./controlPlaneSignIn.ts";

const jwt = (claims: object) =>
  `e30.${btoa(JSON.stringify(claims)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.sig`;

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A control plane, its issuer, and what each was asked. */
const world = (tokenAnswers: Array<() => Response>) => {
  const asked: Array<{ url: string; body: string; headers: Headers }> = [];
  const fetch: ControlPlaneFetch = async (url, init) => {
    asked.push({ url, body: String(init.body ?? ""), headers: new Headers(init.headers) });
    if (url === "https://sbx.example.com/v1") {
      return json({
        name: "sbxctl",
        profiles: ["team"],
        signIn: {
          kind: "oidc",
          issuer: "https://auth.example.com",
          clientId: "cli",
          scopes: ["openid", "email", "offline_access"],
        },
      });
    }
    if (url === "https://auth.example.com/.well-known/openid-configuration") {
      return json({
        device_authorization_endpoint: "https://auth.example.com/device",
        token_endpoint: "https://auth.example.com/token",
      });
    }
    if (url === "https://auth.example.com/device") {
      return json({
        device_code: "dev",
        user_code: "ABCD-1234",
        verification_uri: "https://auth.example.com/activate",
        verification_uri_complete: "https://auth.example.com/activate?code=ABCD-1234",
        interval: 1,
        expires_in: 600,
      });
    }
    if (url === "https://auth.example.com/token") return tokenAnswers.shift()!();
    if (url === "https://sbx.example.com/v1/me") {
      return json({ person: "ada", email: "ada@example.com", admin: false, signedIn: true });
    }
    return json({ error: "nothing here" }, 404);
  };
  return { asked, fetch };
};

const memoryStore = () => {
  const kept = new Map<string, ControlPlaneSession>();
  return {
    kept,
    store: {
      read: async (url: string) => kept.get(url) ?? null,
      write: async (url: string, session: ControlPlaneSession | null) => {
        if (session) kept.set(url, session);
        else kept.delete(url);
      },
    },
  };
};

describe("control plane sign-in", () => {
  it("signs in with a device code at the issuer the control plane names", async () => {
    let now = 1_000_000_000_000;
    const idToken = jwt({ exp: now / 1000 + 3600 });
    const { asked, fetch } = world([
      () => json({ error: "authorization_pending" }, 400),
      () => json({ id_token: idToken, access_token: "access", refresh_token: "refresh" }),
    ]);
    const { kept, store } = memoryStore();
    const signIns = createControlPlaneSignIns({
      store,
      fetch,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const pending = await signIns.start("https://sbx.example.com/");
    expect(pending.userCode).toBe("ABCD-1234");
    expect(pending.verificationUri).toBe("https://auth.example.com/activate?code=ABCD-1234");
    expect(asked.find((one) => one.url.endsWith("/device"))?.body).toBe(
      "client_id=cli&scope=openid%20email%20offline_access",
    );

    const state = await signIns.finish(pending, undefined);
    expect(state).toEqual({
      url: "https://sbx.example.com",
      signedIn: true,
      email: "ada@example.com",
      person: "ada",
      admin: false,
    });
    expect(kept.get("https://sbx.example.com")?.refreshToken).toBe("refresh");
    expect(await signIns.controlPlane("https://sbx.example.com")).toEqual({
      url: "https://sbx.example.com",
      token: idToken,
      accessToken: "access",
    });
    const me = asked.find((one) => one.url.endsWith("/v1/me"))!;
    expect(me.headers.get("authorization")).toBe(`Bearer ${idToken}`);
    expect(me.headers.get("x-sbx-access-token")).toBe("access");
  });

  it("renews a sign-in about to end, and forgets one the issuer no longer takes", async () => {
    const now = 2_000_000_000_000;
    const fresh = jwt({ exp: now / 1000 + 3600 });
    const { fetch } = world([
      () => json({ id_token: fresh, access_token: "access-2" }),
      () => json({ error: "invalid_grant" }, 400),
    ]);
    const { kept, store } = memoryStore();
    const ending: ControlPlaneSession = {
      url: "https://sbx.example.com",
      issuer: "https://auth.example.com",
      clientId: "cli",
      token: jwt({ exp: now / 1000 + 30 }),
      refreshToken: "refresh",
      expiresAt: now / 1000 + 30,
      email: "ada@example.com",
    };
    kept.set(ending.url, ending);
    const signIns = createControlPlaneSignIns({ store, fetch, now: () => now });
    const renewed = await signIns.session(ending.url);
    expect(renewed?.token).toBe(fresh);
    // Kept: the refresh token it had, and who it is.
    expect(renewed?.refreshToken).toBe("refresh");
    expect(renewed?.email).toBe("ada@example.com");

    kept.set(ending.url, ending);
    expect(await signIns.session(ending.url)).toBeNull();
    expect(kept.has(ending.url)).toBe(false);
  });

  it("keeps a sign-in it could not renew because the issuer was not reachable", async () => {
    const now = 2_000_000_000_000;
    const { fetch } = world([() => json({ error: "unavailable" }, 503)]);
    const { kept, store } = memoryStore();
    const ending: ControlPlaneSession = {
      url: "https://sbx.example.com",
      issuer: "https://auth.example.com",
      clientId: "cli",
      token: jwt({ exp: now / 1000 + 30 }),
      refreshToken: "refresh",
      expiresAt: now / 1000 + 30,
    };
    kept.set(ending.url, ending);
    const signIns = createControlPlaneSignIns({ store, fetch, now: () => now });
    expect(await signIns.session(ending.url)).toEqual(ending);
    expect(kept.get(ending.url)).toEqual(ending);
  });

  it("reads a token's expiry", () => {
    expect(tokenExpiry(jwt({ exp: 42 }))).toBe(42);
    expect(tokenExpiry("opaque")).toBeUndefined();
  });
});
