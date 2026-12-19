import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";

import { sha256Base64Url, sha256Hex, signEd25519Jwt } from "./crypto.ts";
import {
  EnvironmentEdgeCore,
  EnvironmentEdgeDO,
  type EdgeStateLike,
} from "./do/EnvironmentEdgeDO.ts";
import {
  UserVaultDO,
  UserVaultStore,
  type VaultSqlStorage,
  type VaultStateLike,
} from "./do/UserVaultDO.ts";
import { AuthCore } from "./identity/AuthCore.ts";
import type { OpenConnectEnv } from "./types.ts";
import { createOpenConnectFetchHandler } from "./worker.ts";

const TEST_NOW_ISO = "2026-11-29T12:00:00.000Z";
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);
const TEST_NOW_SEC = Math.floor(TEST_NOW_MS / 1_000);

function toPem(label: string, der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  const b64 = globalThis.btoa(bin);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function makeEd25519Pair() {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    publicKeyPem: toPem("PUBLIC KEY", await crypto.subtle.exportKey("spki", kp.publicKey)),
    privateKeyPem: toPem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", kp.privateKey)),
  };
}

async function makeDpopKeyPair() {
  return (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

async function makeDpopThumbprint(kp: CryptoKeyPair): Promise<string> {
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const canonical = JSON.stringify({ crv: "P-256", kty: "EC", x: jwk.x!, y: jwk.y! });
  return sha256Base64Url(canonical);
}

async function makeDpopHeader(
  kp: CryptoKeyPair,
  method: string,
  url: string,
  accessToken?: string,
) {
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const pub = { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! };
  const parsedUrl = new URL(url);
  const htu = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const header = Base64Url.encode(
    new TextEncoder().encode(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: pub })),
  );
  const payload = Base64Url.encode(
    new TextEncoder().encode(
      JSON.stringify({
        htm: method,
        htu,
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(16))),
        iat: TEST_NOW_SEC,
        ...(accessToken ? { ath: await sha256Base64Url(accessToken) } : {}),
      }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      kp.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  );
  return `${header}.${payload}.${Base64Url.encode(sig)}`;
}

class MemorySqliteStorage implements VaultSqlStorage {
  private readonly db = new NodeSqlite.DatabaseSync(":memory:");
  exec(query: string, ...bindings: unknown[]) {
    const trimmed = query.trim();
    if (trimmed.includes(";") && bindings.length === 0) {
      this.db.exec(trimmed);
      return { toArray: () => [] };
    }
    const stmt = this.db.prepare(trimmed);
    const upper = trimmed.toUpperCase();
    if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA")) {
      const rows = stmt.all(...(bindings as never[])) as ReadonlyArray<Record<string, unknown>>;
      return { toArray: () => rows };
    }
    stmt.run(...(bindings as never[]));
    return { toArray: () => [] };
  }
}

class MemoryD1 {
  private readonly db = new NodeSqlite.DatabaseSync(":memory:");
  constructor(migrationSql: string) {
    this.db.exec(migrationSql);
  }
  withSession() {
    return this;
  }
  prepare(query: string) {
    const db = this.db;
    let params: Array<unknown> = [];
    const prepared = {
      bind(...args: unknown[]) {
        params = args;
        return prepared;
      },
      async first<T>() {
        const row = db.prepare(query).get(...(params as never[])) as T | undefined;
        return row ?? null;
      },
      async run() {
        const info = db.prepare(query).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      async all<T>() {
        const results = db.prepare(query).all(...(params as never[])) as T[];
        return { results, success: true };
      },
    };
    return prepared;
  }
  async batch(stmts: Array<{ run(): Promise<unknown> }>) {
    const out = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  }
}

class FakeWebSocket {
  readyState = 1;
  attachment: unknown = null;
  closed = false;
  closeCode: number | null = null;
  serializeAttachment(v: unknown) {
    this.attachment = v;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send() {}
  close(code?: number) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code ?? 1000;
  }
}

async function createPropertyHarness() {
  const keys = await makeEd25519Pair();
  const migrationSql = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "../migrations/d1/0001_global_index.sql"),
    "utf8",
  );
  const revisionsSql = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "../migrations/d1/0002_environment_link_revisions.sql"),
    "utf8",
  );
  const indexDb = new MemoryD1(migrationSql + revisionsSql);
  const vaults = new Map<string, { doInstance: UserVaultDO; store: UserVaultStore }>();
  const edges = new Map<
    string,
    {
      doInstance: EnvironmentEdgeDO;
      core: EnvironmentEdgeCore;
      edgeCalls: Array<string>;
      sql: MemorySqliteStorage;
    }
  >();

  const env: OpenConnectEnv = {
    INDEX_DB: indexDb as unknown as OpenConnectEnv["INDEX_DB"],
    USER_VAULT: {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get: (id: DurableObjectId) => {
        const key = id.toString();
        let entry = vaults.get(key);
        if (!entry) {
          let alarm: number | null = null;
          const state: VaultStateLike = {
            storage: {
              sql: new MemorySqliteStorage(),
              getAlarm: async () => alarm,
              setAlarm: async (t: number) => {
                alarm = t;
              },
              deleteAlarm: async () => {
                alarm = null;
              },
            },
          };
          const doInstance = new UserVaultDO(state as unknown as DurableObjectState, env);
          const store = (doInstance as unknown as { store: UserVaultStore }).store;
          entry = { doInstance, store };
          vaults.set(key, entry);
        }
        return {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            return entry!.doInstance.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    ENV_EDGE: {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get: (id: DurableObjectId) => {
        const key = id.toString();
        let entry = edges.get(key);
        if (!entry) {
          let alarm: number | null = null;
          const sockets = new Map<string, FakeWebSocket[]>();
          const sql = new MemorySqliteStorage();
          const edgeState: EdgeStateLike = {
            storage: {
              sql,
              getAlarm: async () => alarm,
              setAlarm: async (t: number) => {
                alarm = t;
              },
              deleteAlarm: async () => {
                alarm = null;
              },
            },
            acceptWebSocket(ws, tags = []) {
              for (const tag of tags) {
                const list = sockets.get(tag) ?? [];
                list.push(ws as unknown as FakeWebSocket);
                sockets.set(tag, list);
              }
            },
            getWebSockets(tag?: string) {
              if (!tag) return [...new Set([...sockets.values()].flat())] as unknown as WebSocket[];
              return (sockets.get(tag) ?? []).filter((w) => !w.closed) as unknown as WebSocket[];
            },
          };
          const doInstance = new EnvironmentEdgeDO(edgeState as unknown as DurableObjectState, env);
          const core = (doInstance as unknown as { core: EnvironmentEdgeCore }).core;
          entry = { doInstance, core, edgeCalls: [], sql };
          edges.set(key, entry);
        }
        return {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            entry!.edgeCalls.push(new URL(req.url).pathname);
            return entry!.doInstance.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    OPENCONNECT_RELAY_ORIGIN: "https://relay.example.com",
    OPENCONNECT_ENV_DOMAIN: "env.example.com",
    OPENCONNECT_APP_ORIGINS: "https://app.example.com,https://relay.example.com",
    OPENCONNECT_RP_ID: "example.com",
    OPENCONNECT_SIGNUP_MODE: "open",
    OPENCONNECT_SIGNING_PRIVATE_KEY_PEM: keys.privateKeyPem,
    OPENCONNECT_SIGNING_PUBLIC_KEY_PEM: keys.publicKeyPem,
  };

  return {
    env,
    auth: new AuthCore(env),
    handler: createOpenConnectFetchHandler(),
    edges,
    vaults,
    indexDb,
  };
}

describe("OpenConnect Security & Property Invariants (OC-01..05, AASA)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TEST_NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("OC-01: enforces registered public clients, scope intersection on /v1/client/dpop-token, narrow token boundaries, and OAuth scope bounds", async () => {
    const { env, auth, handler, vaults } = await createPropertyHarness();
    const userId = "usr_oc01";
    const vault = env.USER_VAULT.get(env.USER_VAULT.idFromName(userId));
    await vault.fetch("https://vault.internal/internal/profile/ensure", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId,
        email: "oc01@example.com",
        displayName: "OC01",
        avatarUrl: null,
      }),
    });
    expect(vaults.has(userId)).toBe(true);

    const webSession = await auth.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid", "profile", "email", "environment:connect", "environment:status"],
    });
    const mobileSession = await auth.issueSessionBundle({
      userId,
      clientId: "mncode-mobile",
      scopes: [
        "openid",
        "profile",
        "email",
        "environment:connect",
        "environment:status",
        "mobile:registration",
      ],
    });

    const kp = await makeDpopKeyPair();
    const dpopUrl = "https://relay.example.com/v1/client/dpop-token";

    // Unregistered client_id fails 400
    const badClientRes = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: webSession.body.access_token,
          client_id: "untrusted-client",
          scope: "environment:status",
        }).toString(),
      }),
      env,
    );
    expect(badClientRes.status).toBe(400);

    // Non-mobile clients cannot exchange for mobile:registration even if requested
    for (const nonMobile of [
      "t3-web",
      "t3code-desktop",
      "t3-cli",
      "mncode-web",
      "mncode-desktop",
      "mncode-cli",
    ]) {
      const res = await handler(
        new Request(dpopUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: await makeDpopHeader(kp, "POST", dpopUrl),
          },
          body: new URLSearchParams({
            subject_token: mobileSession.body.access_token,
            client_id: nonMobile,
            scope: "mobile:registration",
          }).toString(),
        }),
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_scope" });
    }

    // Empty or ungranted scope fails 403 invalid_scope
    for (const badScope of [
      "",
      "   ",
      "mobile:registration",
      "openid",
      "environment:status admin",
    ]) {
      const res = await handler(
        new Request(dpopUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: await makeDpopHeader(kp, "POST", dpopUrl),
          },
          body: new URLSearchParams({
            subject_token: webSession.body.access_token,
            client_id: "t3-web",
            scope: badScope,
          }).toString(),
        }),
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_scope" });
    }

    // Mobile client exchanging mobile bearer succeeds for mobile:registration
    const mobileDpopRes = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: mobileSession.body.access_token,
          client_id: "mncode-mobile",
          scope: "mobile:registration",
        }).toString(),
      }),
      env,
    );
    expect(mobileDpopRes.status).toBe(200);
    const mobileDpop = (await mobileDpopRes.json()) as { access_token: string; scope: string };
    expect(mobileDpop.scope).toBe("mobile:registration");

    // Status-only narrow DPoP token
    const statusDpopRes = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: webSession.body.access_token,
          client_id: "mncode-web",
          scope: "environment:status",
        }).toString(),
      }),
      env,
    );
    expect(statusDpopRes.status).toBe(200);
    const statusDpop = (await statusDpopRes.json()) as { access_token: string };

    // Narrow DPoP token lacking openid is rejected (403) on all account/client management routes
    const managementRequests: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: "/v1/environments" },
      { method: "POST", path: "/v1/client/environment-link-challenges", body: "{}" },
      { method: "POST", path: "/v1/client/environment-links", body: "{}" },
      { method: "DELETE", path: "/v1/client/environment-links/env-1" },
      { method: "GET", path: "/v2/client/devices" },
      { method: "GET", path: "/v1/client/devices" },
      { method: "GET", path: "/v1/auth/passkeys" },
      { method: "POST", path: "/v1/auth/passkeys/register/options", body: "{}" },
      { method: "POST", path: "/v1/auth/passkeys/register/verify", body: "{}" },
      { method: "DELETE", path: "/v1/auth/passkeys/cred-1" },
      { method: "DELETE", path: "/v1/auth/account" },
      {
        method: "POST",
        path: "/v1/auth/device/approve",
        body: JSON.stringify({ userCode: "AAAA-BBBB" }),
      },
    ];
    for (const reqSpec of managementRequests) {
      const targetUrl = `https://relay.example.com${reqSpec.path}`;
      const res = await handler(
        new Request(targetUrl, {
          method: reqSpec.method,
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${statusDpop.access_token}`,
            dpop: await makeDpopHeader(kp, reqSpec.method, targetUrl, statusDpop.access_token),
          },
          ...(reqSpec.body !== undefined ? { body: reqSpec.body } : {}),
        }),
        env,
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_scope" });
    }

    // Status-only token cannot hit /v1/mobile/* or /v1/environments/:id/connect
    const mobilePutUrl = "https://relay.example.com/v1/mobile/devices/dev-1";
    const mobileDenied = await handler(
      new Request(mobilePutUrl, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${statusDpop.access_token}`,
          dpop: await makeDpopHeader(kp, "PUT", mobilePutUrl, statusDpop.access_token),
        },
        body: JSON.stringify({ label: "Phone", platform: "ios" }),
      }),
      env,
    );
    expect(mobileDenied.status).toBe(403);

    // Seed a managed link for userId so connect/status checks reach scope + thumbprint gates
    const envKeys = await makeEd25519Pair();
    await vault.fetch("https://vault.internal/internal/links/upsert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        environmentId: "env-scope",
        label: "ScopeEnv",
        environmentPublicKey: envKeys.publicKeyPem,
        endpointKey: "0011223344556677",
        endpointHttpBaseUrl: "https://0011223344556677.env.example.com/",
        endpointWsBaseUrl: "wss://0011223344556677.env.example.com/ws",
        endpointProviderKind: "t3_relay",
        e2eeSupported: true,
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: true,
        holdWebhooksWhileOffline: false,
        lanHints: [],
      }),
    });

    const connectUrl = "https://relay.example.com/v1/environments/env-scope/connect";
    const connectDeniedByScope = await handler(
      new Request(connectUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${statusDpop.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", connectUrl, statusDpop.access_token),
        },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(connectDeniedByScope.status).toBe(403);

    // mobile:registration token cannot call /status
    const statusUrl = "https://relay.example.com/v1/environments/env-scope/status";
    const statusDeniedByScope = await handler(
      new Request(statusUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${mobileDpop.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", statusUrl, mobileDpop.access_token),
        },
      }),
      env,
    );
    expect(statusDeniedByScope.status).toBe(403);

    // Mismatched clientProofKeyThumbprint / clientKeyThumbprint on /connect returns 401
    const connectDpop = (await (
      await handler(
        new Request(dpopUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: await makeDpopHeader(kp, "POST", dpopUrl),
          },
          body: new URLSearchParams({
            subject_token: webSession.body.access_token,
            client_id: "t3-web",
            scope: "environment:connect",
          }).toString(),
        }),
        env,
      )
    ).json()) as { access_token: string };
    const otherKp = await makeDpopKeyPair();
    const otherThumbprint = await makeDpopThumbprint(otherKp);
    for (const badBody of [
      { clientProofKeyThumbprint: otherThumbprint },
      { clientKeyThumbprint: otherThumbprint },
    ]) {
      const mismatchRes = await handler(
        new Request(connectUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${connectDpop.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", connectUrl, connectDpop.access_token),
          },
          body: JSON.stringify(badBody),
        }),
        env,
      );
      expect(mismatchRes.status).toBe(401);
    }

    // /oauth/authorize and /oauth/device_authorization bound scopes against scopes_supported & client policy
    const validChallenge = Base64Url.encode(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v".repeat(48))),
      ),
    );
    for (const badAuthScope of ["admin", "mobile:registration", ""]) {
      const authzRes = await handler(
        new Request(
          `https://relay.example.com/oauth/authorize?response_type=code&client_id=t3-web&redirect_uri=${encodeURIComponent("https://app.example.com/auth/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256&scope=${encodeURIComponent(badAuthScope)}`,
        ),
        env,
      );
      expect(authzRes.status).toBe(400);
      expect(await authzRes.json()).toEqual({ error: "invalid_scope" });
    }
    const devBadScope = await handler(
      new Request("https://relay.example.com/oauth/device_authorization", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "t3-cli",
          scope: "openid mobile:registration",
        }).toString(),
      }),
      env,
    );
    expect(devBadScope.status).toBe(400);
    expect(await devBadScope.json()).toEqual({ error: "invalid_scope" });
  });

  it("OC-02: isolates manual links from managed EnvironmentEdgeDO presence/unlink/deletion across two accounts", async () => {
    const { env, auth, handler, edges, indexDb } = await createPropertyHarness();
    const userA = "usr_managed_a";
    const userB = "usr_manual_b";
    for (const userId of [userA, userB]) {
      await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
        "https://vault.internal/internal/profile/ensure",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            userId,
            email: `${userId}@example.com`,
            displayName: userId,
            avatarUrl: null,
          }),
        },
      );
    }

    const kpA = await makeDpopKeyPair();
    const kpB = await makeDpopKeyPair();
    const sessA = await auth.issueSessionBundle({
      userId: userA,
      clientId: "t3-web",
      scopes: ["openid", "environment:connect", "environment:status"],
      dpopThumbprint: await makeDpopThumbprint(kpA),
    });
    const sessB = await auth.issueSessionBundle({
      userId: userB,
      clientId: "t3-web",
      scopes: ["openid", "environment:connect", "environment:status"],
      dpopThumbprint: await makeDpopThumbprint(kpB),
    });

    const envKeysA = await makeEd25519Pair();
    const envKeysB = await makeEd25519Pair();

    // User A links env-shared as managed (t3_relay)
    const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
    const chalA = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sessA.body.access_token}`,
            dpop: await makeDpopHeader(kpA, "POST", chalUrl, sessA.body.access_token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          }),
        }),
        env,
      )
    ).json()) as { challenge: string };
    const proofA = await signEd25519Jwt({
      privateKeyPem: envKeysA.privateKeyPem,
      typ: "t3-env-link+jwt",
      payload: {
        iss: "t3-env:env-shared",
        aud: "https://relay.example.com",
        sub: "env-shared",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge: chalA.challenge,
        environmentId: "env-shared",
        environmentPublicKey: envKeysA.publicKeyPem,
        descriptor: { environmentId: "env-shared", label: "ManagedShared" },
        scopes: ["agent_activity_notifications", "managed_tunnels"],
      },
    });
    const linkUrl = "https://relay.example.com/v1/client/environment-links";
    const linkResA = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${sessA.body.access_token}`,
          dpop: await makeDpopHeader(kpA, "POST", linkUrl, sessA.body.access_token),
        },
        body: JSON.stringify({
          proof: proofA,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
          holdWebhooksWhileOffline: true,
        }),
      }),
      env,
    );
    expect(linkResA.status).toBe(200);
    const linkJsonA = (await linkResA.json()) as {
      endpoint: { httpBaseUrl: string };
      endpointRuntime: { connectorToken: string };
    };
    const endpointKeyA = new URL(linkJsonA.endpoint.httpBaseUrl).hostname.split(".")[0]!;

    const edge = edges.get("env-shared")!;
    const uplink = new FakeWebSocket();
    edge.core.attachUplink(uplink as unknown as WebSocket);
    await edge.core.holdWebhook({
      id: "hook-held-1",
      endpointKey: endpointKeyA,
      method: "POST",
      pathWithSearch: "/api/hooks/h1/tok",
      headers: {},
      bodyBase64: "e30=",
      nowMs: TEST_NOW_MS,
    });

    // User B links the SAME environmentId as manual
    const chalB = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sessB.body.access_token}`,
            dpop: await makeDpopHeader(kpB, "POST", chalUrl, sessB.body.access_token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: false,
          }),
        }),
        env,
      )
    ).json()) as { challenge: string };
    const proofB = await signEd25519Jwt({
      privateKeyPem: envKeysB.privateKeyPem,
      typ: "t3-env-link+jwt",
      payload: {
        iss: "t3-env:env-shared",
        aud: "https://relay.example.com",
        sub: "env-shared",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge: chalB.challenge,
        environmentId: "env-shared",
        environmentPublicKey: envKeysB.publicKeyPem,
        descriptor: { environmentId: "env-shared", label: "ManualShared" },
        scopes: ["agent_activity_notifications"],
        endpoint: {
          httpBaseUrl: "https://manual-b.tailnet.ts.net/",
          wsBaseUrl: "wss://manual-b.tailnet.ts.net/ws",
        },
      },
    });
    const linkResB = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${sessB.body.access_token}`,
          dpop: await makeDpopHeader(kpB, "POST", linkUrl, sessB.body.access_token),
        },
        body: JSON.stringify({
          proof: proofB,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: false,
        }),
      }),
      env,
    );
    expect(linkResB.status).toBe(200);

    // Clear recorded DO calls before testing User B operations
    edge.edgeCalls.length = 0;

    // 1. User B GET /v1/environments?includeStatus=1 must NOT touch EnvironmentEdgeDO
    const listBUrl = "https://relay.example.com/v1/environments?includeStatus=1";
    const listBRes = await handler(
      new Request(listBUrl, {
        headers: {
          authorization: `DPoP ${sessB.body.access_token}`,
          dpop: await makeDpopHeader(kpB, "GET", listBUrl, sessB.body.access_token),
        },
      }),
      env,
    );
    expect(listBRes.status).toBe(200);
    const listBJson = (await listBRes.json()) as {
      environments: Array<{ environmentId: string; liveStatus?: unknown }>;
    };
    expect(listBJson.environments[0]?.liveStatus).toBeUndefined();
    expect(edge.edgeCalls).toEqual([]);

    // 2. User B POST /v1/environments/env-shared/status returns 400 and never calls EnvironmentEdgeDO
    const statusBUrl = "https://relay.example.com/v1/environments/env-shared/status";
    const statusBRes = await handler(
      new Request(statusBUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${sessB.body.access_token}`,
          dpop: await makeDpopHeader(kpB, "POST", statusBUrl, sessB.body.access_token),
        },
      }),
      env,
    );
    expect(statusBRes.status).toBe(400);
    expect(edge.edgeCalls).toEqual([]);

    // 3. Direct EnvironmentEdgeCore.unlinkAccount for non-active (userB, envKeysA) must be a no-op
    const spuriousUnlink = edge.core.unlinkAccount({
      userId: userB,
      environmentPublicKey: envKeysA.publicKeyPem,
      nowIso: TEST_NOW_ISO,
    });
    expect(spuriousUnlink.revokedCredential).toBe(false);
    expect(spuriousUnlink.remainingActiveLinks).toBe(1);
    expect(uplink.closed).toBe(false);
    expect(Number(edge.sql.exec(`SELECT COUNT(*) AS cnt FROM held_hooks`).toArray()[0]?.cnt)).toBe(
      1,
    );

    // 4. User B unlinks and deletes account -> User A's uplink, credential, held_hooks, and endpoints_by_key stay intact!
    const delLinkBUrl = "https://relay.example.com/v1/client/environment-links/env-shared";
    expect(
      (
        await handler(
          new Request(delLinkBUrl, {
            method: "DELETE",
            headers: {
              authorization: `DPoP ${sessB.body.access_token}`,
              dpop: await makeDpopHeader(kpB, "DELETE", delLinkBUrl, sessB.body.access_token),
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(edge.edgeCalls).toEqual([]);
    expect(uplink.closed).toBe(false);
    expect(
      (await edge.core.verifyEnvironmentCredential(linkJsonA.endpointRuntime.connectorToken))
        ?.environmentId,
    ).toBe("env-shared");
    const d1RowAfterB = await indexDb
      .prepare(`SELECT environment_id FROM endpoints_by_key WHERE endpoint_key = ?`)
      .bind(endpointKeyA)
      .first<{ environment_id: string }>();
    expect(d1RowAfterB?.environment_id).toBe("env-shared");

    // 5. When User A unlinks, last active link transitions to 0 -> uplink closed and held_hooks cleared
    const delLinkAUrl = "https://relay.example.com/v1/client/environment-links/env-shared";
    expect(
      (
        await handler(
          new Request(delLinkAUrl, {
            method: "DELETE",
            headers: {
              authorization: `DPoP ${sessA.body.access_token}`,
              dpop: await makeDpopHeader(kpA, "DELETE", delLinkAUrl, sessA.body.access_token),
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(edge.edgeCalls).toContain("/internal/unlink-account");
    expect(uplink.closed).toBe(true);
    expect(uplink.closeCode).toBe(4403);
    expect(Number(edge.sql.exec(`SELECT COUNT(*) AS cnt FROM held_hooks`).toArray()[0]?.cnt)).toBe(
      0,
    );
  });

  it("OC-03: enforces exact Web OAuth redirect_uri allowlist and rejects issuer /v1/hooks/* before issuing codes", async () => {
    const { env, auth, handler, indexDb } = await createPropertyHarness();
    const userId = "usr_oc03";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "oc03@example.com",
          displayName: "OC03",
          avatarUrl: null,
        }),
      },
    );
    const session = await auth.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid", "profile"],
    });
    const sessionCookie = session.setCookie.split(";")[0]!;
    const validChallenge = Base64Url.encode(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v".repeat(48))),
      ),
    );

    const rejectedRedirects = [
      "https://relay.example.com/v1/hooks/0123456789abcdef/hook-1/tok-1",
      "https://relay.example.com/auth/callback",
      "https://app.example.com/v1/hooks/abc",
      "https://app.example.com/cb",
      "https://app.example.com/",
      "https://app.example.com/auth/callback?next=https://evil.test",
      "https://app.example.com/auth/callback#frag",
      "https://user:pass@app.example.com/auth/callback",
    ];
    for (const clientId of ["t3-web", "mncode-web"]) {
      for (const badRedirect of rejectedRedirects) {
        const res = await handler(
          new Request(
            `https://relay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(badRedirect)}&code_challenge=${validChallenge}&code_challenge_method=S256`,
            { headers: { cookie: sessionCookie } },
          ),
          env,
        );
        expect(res.status).toBe(400);
      }
    }

    // Confirm zero auth codes were issued for any rejected redirect_uri
    const codeCount = await indexDb
      .prepare(`SELECT COUNT(*) AS cnt FROM oauth_auth_codes`)
      .first<{ cnt: number }>();
    expect(Number(codeCount?.cnt ?? 0)).toBe(0);

    // Positive exact callback succeeds
    for (const clientId of ["t3-web", "mncode-web"]) {
      const okRes = await handler(
        new Request(
          `https://relay.example.com/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("https://app.example.com/auth/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256&state=s1`,
          { headers: { cookie: sessionCookie } },
        ),
        env,
      );
      expect(okRes.status).toBe(302);
      const loc = new URL(okRes.headers.get("location")!);
      expect(loc.origin + loc.pathname).toBe("https://app.example.com/auth/callback");
      expect(loc.searchParams.get("code")).toBeTruthy();
      expect(loc.searchParams.get("state")).toBe("s1");
    }

    // Explicit OPENCONNECT_WEB_REDIRECT_URIS allowlist overrides default path
    const customEnv = {
      ...env,
      OPENCONNECT_WEB_REDIRECT_URIS: "https://app.example.com/custom-cb",
    };
    const customOk = await handler(
      new Request(
        `https://relay.example.com/oauth/authorize?response_type=code&client_id=mncode-web&redirect_uri=${encodeURIComponent("https://app.example.com/custom-cb")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
        { headers: { cookie: sessionCookie } },
      ),
      customEnv,
    );
    expect(customOk.status).toBe(302);
    const defaultRejected = await handler(
      new Request(
        `https://relay.example.com/oauth/authorize?response_type=code&client_id=mncode-web&redirect_uri=${encodeURIComponent("https://app.example.com/auth/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
        { headers: { cookie: sessionCookie } },
      ),
      customEnv,
    );
    expect(defaultRejected.status).toBe(400);
  });

  it("OC-05: rejects publish-only proofs for managed tunnels and enforces challenge/proof capability claims", async () => {
    const { env, auth, handler } = await createPropertyHarness();
    const userId = "usr_oc05";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "oc05@example.com",
          displayName: "OC05",
          avatarUrl: null,
        }),
      },
    );
    const kp = await makeDpopKeyPair();
    const sess = await auth.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid", "environment:connect", "environment:status"],
      dpopThumbprint: await makeDpopThumbprint(kp),
    });

    const envKeys = await makeEd25519Pair();
    const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
    const linkUrl = "https://relay.example.com/v1/client/environment-links";

    const getChallenge = async (flags: {
      notificationsEnabled: boolean;
      liveActivitiesEnabled: boolean;
      managedTunnelsEnabled: boolean;
    }) => {
      const res = await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sess.body.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, sess.body.access_token),
          },
          body: JSON.stringify(flags),
        }),
        env,
      );
      return ((await res.json()) as { challenge: string }).challenge;
    };

    const managedChallenge = await getChallenge({
      notificationsEnabled: true,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: true,
    });
    const manualChallenge = await getChallenge({
      notificationsEnabled: true,
      liveActivitiesEnabled: false,
      managedTunnelsEnabled: false,
    });

    const cases: Array<{
      label: string;
      challenge: string;
      sub: string;
      scopes: unknown;
      req: {
        notificationsEnabled: boolean;
        liveActivitiesEnabled: boolean;
        managedTunnelsEnabled: boolean;
      };
    }> = [
      {
        label: "publish-only proof used for managed tunnel",
        challenge: managedChallenge,
        sub: "env-oc05",
        scopes: ["agent_activity_notifications"],
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
      },
      {
        label: "manual challenge used for managed tunnel despite managed_tunnels scope",
        challenge: manualChallenge,
        sub: "env-oc05",
        scopes: ["agent_activity_notifications", "managed_tunnels"],
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
      },
      {
        label: "missing agent_activity_notifications scope when notifications requested",
        challenge: managedChallenge,
        sub: "env-oc05",
        scopes: ["managed_tunnels"],
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
      },
      {
        label: "liveActivities requested when challenge disabled liveActivities",
        challenge: managedChallenge,
        sub: "env-oc05",
        scopes: ["agent_activity_notifications", "managed_tunnels"],
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled: true,
        },
      },
      {
        label: "proof sub mismatch",
        challenge: managedChallenge,
        sub: "other-env",
        scopes: ["agent_activity_notifications", "managed_tunnels"],
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
      },
      {
        label: "missing scopes array",
        challenge: managedChallenge,
        sub: "env-oc05",
        scopes: undefined,
        req: {
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
      },
    ];

    for (const c of cases) {
      const proof = await signEd25519Jwt({
        privateKeyPem: envKeys.privateKeyPem,
        typ: "t3-env-link+jwt",
        payload: {
          iss: "t3-env:env-oc05",
          aud: "https://relay.example.com",
          sub: c.sub,
          jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
          iat: TEST_NOW_SEC,
          exp: TEST_NOW_SEC + 300,
          challenge: c.challenge,
          environmentId: "env-oc05",
          environmentPublicKey: envKeys.publicKeyPem,
          descriptor: { environmentId: "env-oc05", label: c.label },
          ...(c.scopes !== undefined ? { scopes: c.scopes } : {}),
        },
      });
      const res = await handler(
        new Request(linkUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sess.body.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", linkUrl, sess.body.access_token),
          },
          body: JSON.stringify({ proof, ...c.req }),
        }),
        env,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "environment_link_proof_invalid" });
    }
  });

  it("AASA & dead route removal: serves unauthenticated apple-app-site-association and removes /v1/client/t3chat-link", async () => {
    const { env, auth, handler } = await createPropertyHarness();

    const defaultAasa = await handler(
      new Request("https://relay.example.com/.well-known/apple-app-site-association"),
      env,
    );
    expect(defaultAasa.status).toBe(200);
    expect(defaultAasa.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await defaultAasa.json()).toEqual({
      webcredentials: { apps: [] },
    });

    const singleOverrideAasa = await handler(
      new Request("https://relay.example.com/.well-known/apple-app-site-association"),
      {
        ...env,
        OPENCONNECT_APPLE_APP_IDS: "TEAMID1234.com.example.mncode",
      },
    );
    expect(singleOverrideAasa.status).toBe(200);
    expect(await singleOverrideAasa.json()).toEqual({
      webcredentials: { apps: ["TEAMID1234.com.example.mncode"] },
    });

    const overrideAasa = await handler(
      new Request("https://relay.example.com/.well-known/apple-app-site-association"),
      {
        ...env,
        OPENCONNECT_APPLE_APP_IDS: "TEAMID1234.com.example.mncode, TEAMID5678.com.example.beta",
      },
    );
    expect(overrideAasa.status).toBe(200);
    expect(await overrideAasa.json()).toEqual({
      webcredentials: { apps: ["TEAMID1234.com.example.mncode", "TEAMID5678.com.example.beta"] },
    });

    const userId = "usr_aasa";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "aasa@example.com",
          displayName: "AASA",
          avatarUrl: null,
        }),
      },
    );
    const kp = await makeDpopKeyPair();
    const sess = await auth.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid"],
      dpopThumbprint: await makeDpopThumbprint(kp),
    });
    const stubUrl = "https://relay.example.com/v1/client/t3chat-link";
    const stubRes = await handler(
      new Request(stubUrl, {
        headers: {
          authorization: `DPoP ${sess.body.access_token}`,
          dpop: await makeDpopHeader(kp, "GET", stubUrl, sess.body.access_token),
        },
      }),
      env,
    );
    expect(stubRes.status).toBe(404);
  });

  it("exchanges openid-only desktop bearer sessions for environment:connect environment:status while keeping narrow status-only and mobile:registration bounds", async () => {
    const { env, auth, handler } = await createPropertyHarness();
    const userId = "usr_desktop_compat";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "desktop@example.com",
          displayName: "Desktop",
          avatarUrl: null,
        }),
      },
    );

    const desktopBearer = await auth.issueSessionBundle({
      userId,
      clientId: "t3code-desktop",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
    const kp = await makeDpopKeyPair();
    const dpopUrl = "https://relay.example.com/v1/client/dpop-token";

    // Interactive desktop openid bearer exchanges for environment:connect environment:status
    const exchangeRes = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: desktopBearer.body.access_token,
          client_id: "t3code-desktop",
          scope: "environment:connect environment:status",
        }).toString(),
      }),
      env,
    );
    expect(exchangeRes.status).toBe(200);
    const exchanged = (await exchangeRes.json()) as { access_token: string; scope: string };
    expect(exchanged.scope).toBe("environment:connect environment:status");

    // Desktop openid bearer still cannot request mobile:registration
    const mobileScopeDenied = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: desktopBearer.body.access_token,
          client_id: "t3code-desktop",
          scope: "mobile:registration",
        }).toString(),
      }),
      env,
    );
    expect(mobileScopeDenied.status).toBe(403);
    expect(await mobileScopeDenied.json()).toEqual({ error: "invalid_scope" });

    // Even a mobile client with openid-only bearer (no mobile:registration) cannot mint mobile:registration
    const mobileOpenIdOnly = await auth.issueSessionBundle({
      userId,
      clientId: "mncode-mobile",
      scopes: ["openid", "profile"],
    });
    const mobileMissingScope = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: mobileOpenIdOnly.body.access_token,
          client_id: "mncode-mobile",
          scope: "mobile:registration",
        }).toString(),
      }),
      env,
    );
    expect(mobileMissingScope.status).toBe(403);
    expect(await mobileMissingScope.json()).toEqual({ error: "invalid_scope" });

    // Narrow status-only bearer (lacking openid) cannot escalate to environment:connect
    const statusOnlyBearer = await auth.mintAccessToken({
      userId,
      clientId: "t3-web",
      scopes: ["environment:status"],
    });
    const bearerEscalateDenied = await handler(
      new Request(dpopUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(kp, "POST", dpopUrl),
        },
        body: new URLSearchParams({
          subject_token: statusOnlyBearer.token,
          client_id: "t3-web",
          scope: "environment:connect",
        }).toString(),
      }),
      env,
    );
    expect(bearerEscalateDenied.status).toBe(403);
    expect(await bearerEscalateDenied.json()).toEqual({ error: "invalid_scope" });

    // Narrow status-only DPoP token still fails 403 on management routes
    const statusOnlyDpop = await auth.mintAccessToken({
      userId,
      clientId: "t3code-desktop",
      scopes: ["environment:status"],
      dpopThumbprint: await makeDpopThumbprint(kp),
    });
    const envListUrl = "https://relay.example.com/v1/environments";
    const statusOnlyDenied = await handler(
      new Request(envListUrl, {
        headers: {
          authorization: `DPoP ${statusOnlyDpop.token}`,
          dpop: await makeDpopHeader(kp, "GET", envListUrl, statusOnlyDpop.token),
        },
      }),
      env,
    );
    expect(statusOnlyDenied.status).toBe(403);
    expect(await statusOnlyDenied.json()).toEqual({ error: "invalid_scope" });
  });

  it("rejects invalid clientId on signup and recovery with 400 invalid_client without consuming invite tokens or recovery codes", async () => {
    const { env, indexDb } = await createPropertyHarness();
    const inviteEnv: OpenConnectEnv = {
      ...env,
      OPENCONNECT_SIGNUP_MODE: "invite_only",
    };
    const handler = createOpenConnectFetchHandler({
      webAuthn: {
        verifyRegistration: async () => ({
          credentialId: "cred_client_check_1",
          publicKeyJson: JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y" }),
          counter: 0,
          transports: ["internal"],
          aaguid: null,
        }),
        verifyAssertion: async () => ({ ok: true, newCounter: 1 }),
      },
    });

    const inviteCode = "inv-secret-code-123";
    const inviteHash = await sha256Hex(inviteCode);
    await indexDb
      .prepare(
        `INSERT INTO bootstrap_tokens (token_hash, kind, used_by_user_id, used_at, expires_at, created_at)
         VALUES (?, 'invite', NULL, NULL, ?, ?)`,
      )
      .bind(inviteHash, TEST_NOW_SEC + 3600, TEST_NOW_ISO)
      .run();

    const optRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({
          email: "invitee@example.com",
          displayName: "Invitee",
          inviteCode,
        }),
      }),
      inviteEnv,
    );
    expect(optRes.status).toBe(200);
    const { signupTicket } = (await optRes.json()) as { signupTicket: string };

    // Invalid clientId must fail 400 without consuming the invite token or signup challenge
    const badSignupRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/signup/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({
          signupTicket,
          credential: { id: "cred_client_check_1", response: {} },
          clientId: "untrusted-client",
        }),
      }),
      inviteEnv,
    );
    expect(badSignupRes.status).toBe(400);
    expect(await badSignupRes.json()).toEqual({ error: "invalid_client" });

    const tokenAfterBadSignup = await indexDb
      .prepare(`SELECT used_at FROM bootstrap_tokens WHERE token_hash = ?`)
      .bind(inviteHash)
      .first<{ used_at: string | null }>();
    expect(tokenAfterBadSignup?.used_at).toBeNull();

    // Retry with valid clientId succeeds using the exact same signupTicket and invite token
    const goodSignupRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/signup/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({
          signupTicket,
          credential: { id: "cred_client_check_1", response: {} },
          clientId: "t3code-desktop",
        }),
      }),
      inviteEnv,
    );
    expect(goodSignupRes.status).toBe(201);
    const signedUp = (await goodSignupRes.json()) as { recovery_codes: string[] };
    expect(signedUp.recovery_codes.length).toBeGreaterThan(0);

    const tokenAfterGoodSignup = await indexDb
      .prepare(`SELECT used_at FROM bootstrap_tokens WHERE token_hash = ?`)
      .bind(inviteHash)
      .first<{ used_at: string | null }>();
    expect(tokenAfterGoodSignup?.used_at).toBeTruthy();

    // Invalid clientId on recovery/verify must fail 400 without consuming the recovery code
    const recoveryCode = signedUp.recovery_codes[0]!;
    const badRecoveryRes = await handler(
      new Request("https://relay.example.com/v1/auth/recovery/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "invitee@example.com",
          recoveryCode,
          clientId: "untrusted-client",
        }),
      }),
      inviteEnv,
    );
    expect(badRecoveryRes.status).toBe(400);
    expect(await badRecoveryRes.json()).toEqual({ error: "invalid_client" });

    // Retry with valid clientId succeeds using the same recovery code
    const goodRecoveryRes = await handler(
      new Request("https://relay.example.com/v1/auth/recovery/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "invitee@example.com",
          recoveryCode,
          clientId: "t3-web",
        }),
      }),
      inviteEnv,
    );
    expect(goodRecoveryRes.status).toBe(200);
  });

  it("revokes old edge uplink registration and deletes endpoints_by_key when replacing a managed link with publish-only", async () => {
    const { env, auth, handler, edges, indexDb } = await createPropertyHarness();
    const userId = "usr_downgrade";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "downgrade@example.com",
          displayName: "Downgrade",
          avatarUrl: null,
        }),
      },
    );
    const kp = await makeDpopKeyPair();
    const sess = await auth.issueSessionBundle({
      userId,
      clientId: "t3-web",
      scopes: ["openid", "environment:connect", "environment:status"],
      dpopThumbprint: await makeDpopThumbprint(kp),
    });
    const envKeys = await makeEd25519Pair();
    const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
    const linkUrl = "https://relay.example.com/v1/client/environment-links";

    const managedChal = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sess.body.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, sess.body.access_token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          }),
        }),
        env,
      )
    ).json()) as { challenge: string };
    const managedProof = await signEd25519Jwt({
      privateKeyPem: envKeys.privateKeyPem,
      typ: "t3-env-link+jwt",
      payload: {
        iss: "t3-env:env-downgrade",
        aud: "https://relay.example.com",
        sub: "env-downgrade",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge: managedChal.challenge,
        environmentId: "env-downgrade",
        environmentPublicKey: envKeys.publicKeyPem,
        descriptor: { environmentId: "env-downgrade", label: "DowngradeBox" },
        scopes: ["agent_activity_notifications", "managed_tunnels"],
      },
    });
    const managedRes = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${sess.body.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", linkUrl, sess.body.access_token),
        },
        body: JSON.stringify({
          proof: managedProof,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
          holdWebhooksWhileOffline: true,
        }),
      }),
      env,
    );
    expect(managedRes.status).toBe(200);
    const managedJson = (await managedRes.json()) as {
      endpoint: { httpBaseUrl: string };
      endpointRuntime: { connectorToken: string };
    };
    const endpointKey = new URL(managedJson.endpoint.httpBaseUrl).hostname.split(".")[0]!;
    const edge = edges.get("env-downgrade")!;
    const uplink = new FakeWebSocket();
    edge.core.attachUplink(uplink as unknown as WebSocket);
    await edge.core.holdWebhook({
      id: "hook-before-downgrade",
      endpointKey,
      method: "POST",
      pathWithSearch: "/api/hooks/h1/tok",
      headers: {},
      bodyBase64: "e30=",
      nowMs: TEST_NOW_MS,
    });
    expect(
      (await edge.core.verifyEnvironmentCredential(managedJson.endpointRuntime.connectorToken))
        ?.environmentId,
    ).toBe("env-downgrade");
    edge.edgeCalls.length = 0;

    // Replace managed link with publish-only link
    const manualChal = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${sess.body.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, sess.body.access_token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: false,
          }),
        }),
        env,
      )
    ).json()) as { challenge: string };
    const manualProof = await signEd25519Jwt({
      privateKeyPem: envKeys.privateKeyPem,
      typ: "t3-env-link+jwt",
      payload: {
        iss: "t3-env:env-downgrade",
        aud: "https://relay.example.com",
        sub: "env-downgrade",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge: manualChal.challenge,
        environmentId: "env-downgrade",
        environmentPublicKey: envKeys.publicKeyPem,
        descriptor: { environmentId: "env-downgrade", label: "DowngradeBox" },
        scopes: ["agent_activity_notifications"],
        endpoint: {
          httpBaseUrl: "https://downgrade.tailnet.ts.net/",
          wsBaseUrl: "wss://downgrade.tailnet.ts.net/ws",
        },
      },
    });
    const manualRes = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${sess.body.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", linkUrl, sess.body.access_token),
        },
        body: JSON.stringify({
          proof: manualProof,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: false,
        }),
      }),
      env,
    );
    expect(manualRes.status).toBe(200);
    const manualJson = (await manualRes.json()) as {
      endpoint: { providerKind: string };
      endpointRuntime: unknown;
    };
    expect(manualJson.endpoint.providerKind).toBe("manual");
    expect(manualJson.endpointRuntime).toBeNull();

    // Old edge registration is revoked, uplink closed, held hooks cleared, and endpoints_by_key deleted
    expect(edge.edgeCalls).toContain("/internal/unlink-account");
    expect(uplink.closed).toBe(true);
    expect(uplink.closeCode).toBe(4403);
    expect(
      await edge.core.verifyEnvironmentCredential(managedJson.endpointRuntime.connectorToken),
    ).toBeNull();
    expect(Number(edge.sql.exec(`SELECT COUNT(*) AS cnt FROM held_hooks`).toArray()[0]?.cnt)).toBe(
      0,
    );
    const d1RowAfter = await indexDb
      .prepare(`SELECT environment_id FROM endpoints_by_key WHERE endpoint_key = ?`)
      .bind(endpointKey)
      .first<{ environment_id: string }>();
    expect(d1RowAfter).toBeNull();
  });

  it("OC-01-R1: rejects non-DPoP Bearer tokens lacking openid on account-management routes and device approval", async () => {
    const { env, auth, handler } = await createPropertyHarness();
    const userId = "usr_narrow_bearer";
    await env.USER_VAULT.get(env.USER_VAULT.idFromName(userId)).fetch(
      "https://vault.internal/internal/profile/ensure",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId,
          email: "narrow@example.com",
          displayName: "Narrow",
          avatarUrl: null,
        }),
      },
    );
    const narrowBearer = await auth.issueSessionBundle({
      userId,
      clientId: "t3-cli",
      scopes: ["environment:status"],
    });
    const authHeader = { authorization: `Bearer ${narrowBearer.body.access_token}` };

    const envsRes = await handler(
      new Request("https://relay.example.com/v1/environments", { headers: authHeader }),
      env,
    );
    expect(envsRes.status).toBe(403);
    expect(await envsRes.json()).toEqual({ error: "invalid_scope" });

    const passkeysRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkeys", { headers: authHeader }),
      env,
    );
    expect(passkeysRes.status).toBe(403);
    expect(await passkeysRes.json()).toEqual({ error: "invalid_scope" });

    const deleteAccountRes = await handler(
      new Request("https://relay.example.com/v1/auth/account", {
        method: "DELETE",
        headers: authHeader,
      }),
      env,
    );
    expect(deleteAccountRes.status).toBe(403);
    expect(await deleteAccountRes.json()).toEqual({ error: "invalid_scope" });

    const approveDeviceRes = await handler(
      new Request("https://relay.example.com/v1/auth/device/approve", {
        method: "POST",
        headers: { ...authHeader, "content-type": "application/json" },
        body: JSON.stringify({ userCode: "ABCD-EFGH" }),
      }),
      env,
    );
    expect(approveDeviceRes.status).toBe(403);
    expect(await approveDeviceRes.json()).toEqual({ error: "invalid_scope" });
  });
});
