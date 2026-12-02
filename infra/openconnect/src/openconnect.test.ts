import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  EDGE_MUX_VERSION,
  EdgeE2eeSession,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  maybeCompressPayload,
} from "@t3tools/shared/edgeMux";
import * as NodeSqlite from "node:sqlite";
import * as Base64Url from "effect/encoding/Base64Url";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { createOpenConnectE2eeWebSocketConstructor } from "../../../packages/client-runtime/src/rpc/e2eeSocket.ts";
import {
  EdgeTunnelUplink,
  type EdgeUplinkWebSocketLike,
} from "../../../apps/server/src/cloud/EdgeTunnelUplink.ts";

const TEST_NOW_ISO = "2026-11-29T12:00:00.000Z";
const TEST_NOW_MS = Date.parse(TEST_NOW_ISO);
const TEST_NOW_SEC = Math.floor(TEST_NOW_MS / 1_000);

import { sha256Base64Url, signEd25519Jwt } from "./crypto.ts";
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
import { createOpenConnectFetchHandler, pruneExpiredD1Transactions } from "./worker.ts";
import type { OpenConnectEnv } from "./types.ts";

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
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  closeCode: number | null = null;
  peer: FakeWebSocket | null = null;
  onPeerMessage: ((data: string | ArrayBuffer) => void) | null = null;

  serializeAttachment(v: unknown) {
    this.attachment = v;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(data: string | ArrayBuffer | Uint8Array) {
    const copy =
      typeof data === "string"
        ? data
        : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
    this.sent.push(copy);
    if (this.onPeerMessage) {
      this.onPeerMessage(
        typeof copy === "string"
          ? copy
          : (copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) as ArrayBuffer),
      );
    }
  }
  close(code?: number) {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code ?? 1000;
  }
}

async function makeEcP256Pair() {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    kp,
    publicKeyPem: toPem("PUBLIC KEY", await crypto.subtle.exportKey("spki", kp.publicKey)),
    privateKeyPem: toPem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", kp.privateKey)),
  };
}

function p1363ToDer(p1363: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.subarray(start);
    const needsPad = (trimmed[0]! & 0x80) !== 0;
    const out = new Uint8Array(2 + trimmed.length + (needsPad ? 1 : 0));
    out[0] = 0x02;
    out[1] = trimmed.length + (needsPad ? 1 : 0);
    if (needsPad) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };
  const r = encodeInt(p1363.subarray(0, 32));
  const s = encodeInt(p1363.subarray(32, 64));
  const seq = new Uint8Array(2 + r.length + s.length);
  seq[0] = 0x30;
  seq[1] = r.length + s.length;
  seq.set(r, 2);
  seq.set(s, 2 + r.length);
  return seq;
}

async function createTestHarness() {
  const keys = await makeEd25519Pair();
  const appleSigning = await makeEcP256Pair();
  const migrationSql = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "../migrations/d1/0001_global_index.sql"),
    "utf8",
  );
  const revisionsSql = NodeFS.readFileSync(
    NodePath.resolve(import.meta.dirname, "../migrations/d1/0002_environment_link_revisions.sql"),
    "utf8",
  );
  const indexDb = new MemoryD1(migrationSql + revisionsSql);
  const vaults = new Map<
    string,
    {
      doInstance: UserVaultDO;
      store: UserVaultStore;
      state: VaultStateLike;
      getAlarm: () => number | null;
    }
  >();
  const edges = new Map<
    string,
    {
      doInstance: EnvironmentEdgeDO;
      core: EnvironmentEdgeCore;
      sockets: Map<string, FakeWebSocket[]>;
    }
  >();

  const env: OpenConnectEnv = {
    AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    TOKEN_RATE_LIMITER: { limit: async () => ({ success: true }) },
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
          entry = { doInstance, store, state, getAlarm: () => alarm };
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
          const edgeState: EdgeStateLike = {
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
          entry = { doInstance, core, sockets };
          edges.set(key, entry);
        }
        return {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            return entry!.doInstance.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
    OPENCONNECT_RELAY_ORIGIN: "https://relay.example.com",
    OPENCONNECT_ENV_DOMAIN: "env.example.com",
    OPENCONNECT_APP_ORIGINS: "https://app.example.com",
    OPENCONNECT_RP_ID: "example.com",
    OPENCONNECT_SIGNUP_MODE: "owner_bootstrap_token",
    OPENCONNECT_BOOTSTRAP_TOKEN: "bootstrap-secret-123",
    OPENCONNECT_SIGNING_PRIVATE_KEY_PEM: keys.privateKeyPem,
    OPENCONNECT_SIGNING_PUBLIC_KEY_PEM: keys.publicKeyPem,
    GITHUB_CLIENT_ID: "gh-id",
    GITHUB_CLIENT_SECRET: "gh-secret",
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
    APPLE_CLIENT_ID: "com.example.apple",
    APPLE_TEAM_ID: "TEAM12345",
    APPLE_KEY_ID: "KEY12345",
    APPLE_PRIVATE_KEY_PEM: appleSigning.privateKeyPem,
  };

  return { env, edges, vaults, keys, indexDb };
}

async function makePasskeyRegistrationPayload(
  challenge: string,
  origin: string,
  rpId = "example.com",
) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
  const credId = Base64Url.encode(crypto.getRandomValues(new Uint8Array(16)));
  const clientDataJSON = Base64Url.encode(
    new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin })),
  );
  const rpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)),
  );
  const authData = new Uint8Array(37);
  authData.set(rpHash, 0);
  authData[32] = 0x05; // UP | UV
  return {
    credId,
    kp,
    credential: {
      id: credId,
      response: {
        clientDataJSON,
        authenticatorData: Base64Url.encode(authData),
        publicKey: Base64Url.encode(new Uint8Array(spki)),
        publicKeyAlgorithm: -7,
        transports: ["internal"],
      },
    },
  };
}

async function makePasskeyAssertionPayload(
  credId: string,
  privateKey: CryptoKey,
  challenge: string,
  origin: string,
  rpId: string,
  counter: number,
  encodeDer = false,
) {
  const clientDataBytes = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin }),
  );
  const rpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)),
  );
  const authData = new Uint8Array(37);
  authData.set(rpHash, 0);
  authData[32] = 0x05; // UP | UV
  new DataView(authData.buffer).setUint32(33, counter, false);
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = new Uint8Array(authData.byteLength + clientHash.byteLength);
  signedData.set(authData, 0);
  signedData.set(clientHash, authData.byteLength);
  const rawSig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signedData),
  );
  const sig = encodeDer ? p1363ToDer(rawSig) : rawSig;
  return {
    id: credId,
    response: {
      clientDataJSON: Base64Url.encode(clientDataBytes),
      authenticatorData: Base64Url.encode(authData),
      signature: Base64Url.encode(sig),
    },
  };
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

describe("OpenConnect Cloudflare Relay (End-to-End)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TEST_NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects cross-origin account writes and bounds control bodies without Content-Length", async () => {
    const { env } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();
    const url = "https://relay.example.com/v1/auth/logout";
    const crossOrigin = await handler(
      new Request(url, {
        method: "POST",
        headers: { origin: "https://tenant.env.example.com" },
      }),
      env,
    );
    expect(crossOrigin.status).toBe(403);

    const largeRequest = new Request(url, { method: "POST", body: "x".repeat(256 * 1024 + 1) });
    expect(largeRequest.headers.has("content-length")).toBe(false);
    expect((await handler(largeRequest, env)).status).toBe(413);
  });

  it("rejects an unknown uplink without allocating an environment object", async () => {
    const { env, edges } = await createTestHarness();
    const response = await createOpenConnectFetchHandler()(
      new Request("https://relay.example.com/v2/uplink/unknown", {
        headers: { upgrade: "websocket", authorization: "Bearer oc_env_" + "x".repeat(43) },
      }),
      env,
    );
    expect(response.status).toBe(401);
    expect(edges.size).toBe(0);
  });

  it("enforces the Cloudflare identity limit before handling authentication", async () => {
    const { env } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();
    const limit = vi.fn(async () => ({ success: false }));
    const token = vi.fn(async () => ({ success: false }));
    const limitedEnv = {
      ...env,
      AUTH_RATE_LIMITER: { limit },
      TOKEN_RATE_LIMITER: { limit: token },
    };
    const headers = {
      "cf-connecting-ip": "192.0.2.20",
      "x-forwarded-for": "192.0.2.21",
    };
    const verifyRecovery = () =>
      new Request("https://relay.example.com/v1/auth/recovery/verify", {
        method: "POST",
        headers,
      });

    const request = new Request(verifyRecovery(), { method: "POST", body: "{}" });
    const recovery = await handler(request, limitedEnv);
    expect(request.bodyUsed).toBe(false);
    expect(recovery.status).toBe(429);
    expect(recovery.headers.get("retry-after")).toBe("60");
    expect(limit).toHaveBeenCalledWith({ key: "/v1/auth/recovery/verify:192.0.2.20" });
    expect(token).not.toHaveBeenCalled();

    const grant = await handler(
      new Request("https://relay.example.com/oauth/token", { method: "POST", headers }),
      limitedEnv,
    );
    expect(grant.status).toBe(429);
    expect(await grant.json()).toEqual({ error: "slow_down" });
    expect(token).toHaveBeenCalledWith({ key: "/oauth/token:192.0.2.20" });

    const { AUTH_RATE_LIMITER: _auth, ...withoutBinding } = env;
    expect((await handler(verifyRecovery(), withoutBinding as OpenConnectEnv)).status).toBe(503);
    limit.mockRejectedValueOnce(new Error("unavailable"));
    expect((await handler(verifyRecovery(), limitedEnv)).status).toBe(503);
  });

  it("supports empty-DB owner bootstrap, passkey login, explicit 404 Signal API, recovery codes, and targeted logout", async () => {
    const { env } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();

    // Missing bootstrap token is rejected (403)
    const badBoot = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@example.com", bootstrapToken: "wrong" }),
      }),
      env,
    );
    expect(badBoot.status).toBe(403);

    // Valid bootstrap signup creates first owner + passkey + 8 recovery codes + direct DPoP token
    const optRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({
          email: "owner@example.com",
          displayName: "Marcus",
          bootstrapToken: "bootstrap-secret-123",
        }),
      }),
      env,
    );
    expect(optRes.status).toBe(200);
    const { signupTicket, publicKey } = (await optRes.json()) as {
      signupTicket: string;
      publicKey: { challenge: string; rp: { id: string } };
    };
    const reg = await makePasskeyRegistrationPayload(
      publicKey.challenge,
      "https://app.example.com",
    );
    const dpopKp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const verifyUrl = "https://relay.example.com/v1/auth/passkey/signup/verify";
    const verifyRes = await handler(
      new Request(verifyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.example.com",
          dpop: await makeDpopHeader(dpopKp, "POST", verifyUrl),
        },
        body: JSON.stringify({ signupTicket, credential: reg.credential }),
      }),
      env,
    );
    expect(verifyRes.status).toBe(201);
    const signedUp = (await verifyRes.json()) as {
      access_token: string;
      token_type: string;
      recovery_codes: string[];
      user: { id: string; passkeyCount: number };
    };
    expect(signedUp.token_type).toBe("DPoP");
    expect(signedUp.recovery_codes).toHaveLength(8);
    expect(signedUp.user.passkeyCount).toBe(1);

    // Unknown passkey returns explicit HTTP 404 (WebAuthn Signal API trigger)
    const loginOptRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/login/options", { method: "POST" }),
      env,
    );
    const { loginTicket, publicKey: loginPk } = (await loginOptRes.json()) as {
      loginTicket: string;
      publicKey: { challenge: string; rpId: string };
    };
    const unknownRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/login/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({ loginTicket, credential: { id: "does-not-exist", response: {} } }),
      }),
      env,
    );
    expect(unknownRes.status).toBe(404);

    // Real DER-encoded ES256 passkey assertion succeeds
    const assertion = await makePasskeyAssertionPayload(
      reg.credId,
      reg.kp.privateKey,
      loginPk.challenge,
      "https://app.example.com",
      loginPk.rpId,
      1,
      true,
    );
    const loginRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/login/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({ loginTicket, credential: assertion }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);

    // Replaying the same loginTicket/challenge fails (one-time challenge consumption)
    const replayLoginRes = await handler(
      new Request("https://relay.example.com/v1/auth/passkey/login/verify", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://app.example.com" },
        body: JSON.stringify({ loginTicket, credential: assertion }),
      }),
      env,
    );
    expect(replayLoginRes.status).toBe(400);

    // Logout expires __Host-oc-session without sending Clear-Site-Data: "cookies"
    const logoutRes = await handler(
      new Request("https://relay.example.com/v1/auth/logout", { method: "POST" }),
      env,
    );
    expect(logoutRes.headers.get("clear-site-data")).toBeNull();
    expect(logoutRes.headers.get("set-cookie")).toContain("__Host-oc-session=;");
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("registers only one owner when valid bootstrap signups overlap", async () => {
    const { env, indexDb } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();
    const requests = await Promise.all(
      ["first@example.com", "second@example.com"].map(async (email) => {
        const options = await handler(
          new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, bootstrapToken: "bootstrap-secret-123" }),
          }),
          env,
        );
        expect(options.status).toBe(200);
        const { signupTicket, publicKey } = (await options.json()) as {
          signupTicket: string;
          publicKey: { challenge: string };
        };
        const registration = await makePasskeyRegistrationPayload(
          publicKey.challenge,
          "https://app.example.com",
        );
        return new Request("https://relay.example.com/v1/auth/passkey/signup/verify", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.com" },
          body: JSON.stringify({ signupTicket, credential: registration.credential }),
        });
      }),
    );
    const results = await Promise.all(requests.map((request) => handler(request, env)));
    expect(results.map((response) => response.status).sort()).toEqual([201, 409]);
    expect(await indexDb.prepare("SELECT COUNT(*) AS count FROM users_by_email").first()).toEqual({
      count: 1,
    });
  });

  it("supports RFC 8628 Device Flow, Apple POST form_post with JWKS, Google OIDC, and GitHub OAuth 2.0", async () => {
    const { env: baseEnv } = await createTestHarness();
    const env = { ...baseEnv, OPENCONNECT_SIGNUP_MODE: "open" as const };
    const appleIdKp = await makeEcP256Pair();
    const appleIdJwk = await crypto.subtle.exportKey("jwk", appleIdKp.kp.publicKey);
    let lastAppleNonce = "";

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_test" });
      }
      if (url.includes("api.github.com/user/emails")) {
        return Response.json([{ email: "dev@example.com", primary: true, verified: true }]);
      }
      if (url.includes("api.github.com/user")) {
        return Response.json({ id: 42, login: "marcus", name: "Marcus" });
      }
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "goog_tok" });
      }
      if (url.includes("openidconnect.googleapis.com/v1/userinfo")) {
        return Response.json({
          sub: "google-sub-1",
          email: "g@example.com",
          email_verified: true,
          name: "G User",
        });
      }
      if (url.includes("appleid.apple.com/auth/token")) {
        const bodyParams = new URLSearchParams(String(init?.body ?? ""));
        // Verify client_secret is a real ES256-signed JWT
        expect(bodyParams.get("client_secret")!.split(".")).toHaveLength(3);
        const header = Base64Url.encode(
          new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: "apple-k1" })),
        );
        const payload = Base64Url.encode(
          new TextEncoder().encode(
            JSON.stringify({
              iss: "https://appleid.apple.com",
              aud: "com.example.apple",
              sub: "apple-sub-1",
              email: "apple@example.com",
              ...(bodyParams.get("code") === "applecode" ? { nonce: lastAppleNonce } : {}),
              iat: TEST_NOW_SEC,
              exp: TEST_NOW_SEC + 300,
            }),
          ),
        );
        const sig = new Uint8Array(
          await crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            appleIdKp.kp.privateKey,
            new TextEncoder().encode(`${header}.${payload}`),
          ),
        );
        return Response.json({ id_token: `${header}.${payload}.${Base64Url.encode(sig)}` });
      }
      if (url.includes("appleid.apple.com/auth/keys")) {
        return Response.json({
          keys: [{ ...appleIdJwk, kid: "apple-k1", alg: "ES256", use: "sig" }],
        });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const handler = createOpenConnectFetchHandler({ fetchImpl: fakeFetch });

    // GitHub OAuth 2.0 start + GET callback (requires CSRF state cookie)
    const ghStart = await handler(
      new Request(
        "https://relay.example.com/v1/auth/oidc/github/start?return_to=https://app.example.com/",
      ),
      env,
    );
    expect(ghStart.status).toBe(302);
    const ghState = new URL(ghStart.headers.get("location")!).searchParams.get("state")!;
    const ghStateCookie = ghStart.headers.get("set-cookie")!.split(";")[0]!;

    // Missing CSRF cookie fails 400
    const ghMissingCookie = await handler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/github/callback?code=ghcode&state=${ghState}`,
      ),
      env,
    );
    expect(ghMissingCookie.status).toBe(400);

    const ghCb = await handler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/github/callback?code=ghcode&state=${ghState}`,
        { headers: { cookie: ghStateCookie } },
      ),
      env,
    );
    expect(ghCb.status).toBe(302);
    const ghCookie = ghCb.headers.get("set-cookie")!.split(",")[0]!.split(";")[0]!;

    // Google OIDC start + GET callback
    const googleStart = await handler(
      new Request(
        "https://relay.example.com/v1/auth/oidc/google/start?return_to=https://app.example.com/",
      ),
      env,
    );
    expect(googleStart.status).toBe(302);
    const googleState = new URL(googleStart.headers.get("location")!).searchParams.get("state")!;
    const googleStateCookie = googleStart.headers.get("set-cookie")!.split(";")[0]!;
    const googleCb = await handler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/google/callback?code=gcode&state=${googleState}`,
        { headers: { cookie: googleStateCookie } },
      ),
      env,
    );
    expect(googleCb.status).toBe(302);

    // Apple Sign-In POST form_post callback with ES256 client_secret + JWKS verification
    const appleStart = await handler(
      new Request(
        "https://relay.example.com/v1/auth/oidc/apple/start?return_to=https://app.example.com/",
      ),
      env,
    );
    const appleUrl = new URL(appleStart.headers.get("location")!);
    expect(appleUrl.searchParams.get("response_mode")).toBe("form_post");
    const appleState = appleUrl.searchParams.get("state")!;
    lastAppleNonce = appleUrl.searchParams.get("nonce")!;
    const appleStateCookie = appleStart.headers.get("set-cookie")!.split(";")[0]!;
    const appleCb = await handler(
      new Request("https://relay.example.com/v1/auth/oidc/apple/callback", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: appleStateCookie,
        },
        body: new URLSearchParams({ code: "applecode", state: appleState }).toString(),
      }),
      env,
    );
    expect(appleCb.status).toBe(302);

    const missingNonceStart = await handler(
      new Request("https://relay.example.com/v1/auth/oidc/apple/start"),
      env,
    );
    const missingNonceState = new URL(missingNonceStart.headers.get("location")!).searchParams.get(
      "state",
    )!;
    const missingNonce = await handler(
      new Request("https://relay.example.com/v1/auth/oidc/apple/callback", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: missingNonceStart.headers.get("set-cookie")!.split(";")[0]!,
        },
        body: new URLSearchParams({ code: "missing-nonce", state: missingNonceState }).toString(),
      }),
      env,
    );
    expect(missingNonce.status).toBe(502);

    // RFC 8628 Device Flow start -> pending -> approve -> token
    const devRes = await handler(
      new Request("https://relay.example.com/oauth/device_authorization", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: "t3-cli", scope: "openid profile" }).toString(),
      }),
      env,
    );
    const devData = (await devRes.json()) as { device_code: string; user_code: string };
    const pendingRes = await handler(
      new Request("https://relay.example.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: devData.device_code,
        }).toString(),
      }),
      env,
    );
    expect(pendingRes.status).toBe(400);
    expect((await pendingRes.json()) as { error: string }).toEqual({
      error: "authorization_pending",
    });

    const approveRes = await handler(
      new Request("https://relay.example.com/v1/auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ghCookie },
        body: JSON.stringify({ userCode: devData.user_code }),
      }),
      env,
    );
    expect(approveRes.status).toBe(200);

    const tokenRes = await handler(
      new Request("https://relay.example.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: devData.device_code,
        }).toString(),
      }),
      env,
    );
    expect(tokenRes.status).toBe(200);
    const issued = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    expect(issued.access_token).toBeTruthy();
    expect(issued.refresh_token).toBeTruthy();
  });

  it("isolates two environments on distinct wildcard subdomain origins, enforces blind E2EE, and preserves shared creds on account deletion", async () => {
    const { env, edges } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();

    // Sign up owner via bootstrap
    const opt = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.com" },
          body: JSON.stringify({ email: "a@example.com", bootstrapToken: "bootstrap-secret-123" }),
        }),
        env,
      )
    ).json()) as { signupTicket: string; publicKey: { challenge: string } };
    const reg = await makePasskeyRegistrationPayload(
      opt.publicKey.challenge,
      "https://app.example.com",
    );
    const dpopKp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const verifyUrl = "https://relay.example.com/v1/auth/passkey/signup/verify";
    const owner = (await (
      await handler(
        new Request(verifyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.com",
            dpop: await makeDpopHeader(dpopKp, "POST", verifyUrl),
          },
          body: JSON.stringify({ signupTicket: opt.signupTicket, credential: reg.credential }),
        }),
        env,
      )
    ).json()) as { access_token: string; user: { id: string } };

    // Link two distinct environments using proper DPoP binding
    const env1Keys = await makeEd25519Pair();
    const env2Keys = await makeEd25519Pair();
    const linkEnv = async (
      envId: string,
      label: string,
      envKeys: { publicKeyPem: string; privateKeyPem: string },
    ) => {
      const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
      const chalRes = await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${owner.access_token}`,
            dpop: await makeDpopHeader(dpopKp, "POST", chalUrl, owner.access_token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          }),
        }),
        env,
      );
      const { challenge } = (await chalRes.json()) as { challenge: string };
      const nowSec = TEST_NOW_SEC;
      const proof = await signEd25519Jwt({
        privateKeyPem: envKeys.privateKeyPem,
        typ: "t3-env-link+jwt",
        payload: {
          iss: `t3-env:${envId}`,
          aud: "https://relay.example.com",
          sub: envId,
          jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
          iat: nowSec,
          exp: nowSec + 300,
          challenge,
          environmentId: envId,
          environmentPublicKey: envKeys.publicKeyPem,
          descriptor: { environmentId: envId, label },
          scopes: ["agent_activity_notifications", "managed_tunnels"],
        },
      });
      const linkUrl = "https://relay.example.com/v1/client/environment-links";
      const res = await handler(
        new Request(linkUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${owner.access_token}`,
            dpop: await makeDpopHeader(dpopKp, "POST", linkUrl, owner.access_token),
          },
          body: JSON.stringify({
            proof,
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        endpoint: { httpBaseUrl: string; wsBaseUrl: string; providerKind: string };
        endpointRuntime: {
          connectorToken: string;
          uplinkUrl: string;
          e2eeSupported: boolean;
        };
      };
    };

    const link1 = await linkEnv("env-1", "MacBook", env1Keys);
    const link2 = await linkEnv("env-2", "LinuxBox", env2Keys);
    expect(link1.endpointRuntime.e2eeSupported).toBe(true);
    expect(link1.endpoint.httpBaseUrl).not.toBe(link2.endpoint.httpBaseUrl);
    expect(new URL(link1.endpoint.httpBaseUrl).hostname).toMatch(
      /^[0-9a-f]{16}\.env\.example\.com$/,
    );
    expect(new URL(link2.endpoint.httpBaseUrl).hostname).toMatch(
      /^[0-9a-f]{16}\.env\.example\.com$/,
    );

    // Attach uplink to env-1 and verify 1-RTT discovery reports online + Blind E2EE hides plaintext inside DO
    const edge1 = edges.get("env-1")!;
    const uplinkWs = new FakeWebSocket();
    edge1.core.attachUplink(uplinkWs as unknown as WebSocket);

    const listUrl = "https://relay.example.com/v1/environments?includeStatus=1";
    const listRes = await handler(
      new Request(listUrl, {
        headers: {
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(dpopKp, "GET", listUrl, owner.access_token),
        },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      environments: Array<{
        environmentId: string;
        environmentPublicKey: string;
        liveStatus: { status: string };
      }>;
    };
    expect(listData.environments.find((e) => e.environmentId === "env-1")?.liveStatus.status).toBe(
      "online",
    );
    expect(listData.environments.find((e) => e.environmentId === "env-2")?.liveStatus.status).toBe(
      "offline",
    );

    // Verify per-environment MCP metadata routes directly to env-1 without colliding with relay.<domain>
    uplinkWs.onPeerMessage = (raw) => {
      if (typeof raw === "string") return;
      const frame = decodeEdgeMuxFrame(new Uint8Array(raw));
      if (frame.type === EdgeMuxFrameType.HTTP_REQ_START) {
        const meta = decodeJsonPayload<{ pathWithSearch: string }>(frame.payload);
        if (meta.pathWithSearch === "/.well-known/oauth-authorization-server") {
          edge1.core.handleWebSocketMessage(
            uplinkWs as unknown as WebSocket,
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.HTTP_RES_START,
              flags: EdgeMuxFlags.NONE,
              channelId: frame.channelId,
              seq: 0,
              payload: encodeJsonPayload({
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            }).buffer as ArrayBuffer,
          );
          edge1.core.handleWebSocketMessage(
            uplinkWs as unknown as WebSocket,
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.HTTP_RES_CHUNK,
              flags: EdgeMuxFlags.NONE,
              channelId: frame.channelId,
              seq: 1,
              payload: encodeJsonPayload({
                issuer: new URL(link1.endpoint.httpBaseUrl).origin,
                resource: `${new URL(link1.endpoint.httpBaseUrl).origin}/mcp`,
              }),
            }).buffer as ArrayBuffer,
          );
          edge1.core.handleWebSocketMessage(
            uplinkWs as unknown as WebSocket,
            encodeEdgeMuxFrame({
              version: EDGE_MUX_VERSION,
              type: EdgeMuxFrameType.HTTP_RES_END,
              flags: EdgeMuxFlags.NONE,
              channelId: frame.channelId,
              seq: 2,
              payload: new Uint8Array(0),
            }).buffer as ArrayBuffer,
          );
        }
      }
    };

    const mcpMetaRes = await handler(
      new Request(`${link1.endpoint.httpBaseUrl}.well-known/oauth-authorization-server`),
      env,
    );
    expect(mcpMetaRes.status).toBe(200);
    const mcpMeta = (await mcpMetaRes.json()) as { issuer: string; resource: string };
    expect(mcpMeta.issuer).toBe(new URL(link1.endpoint.httpBaseUrl).origin);
    expect(mcpMeta.resource).toBe(`${new URL(link1.endpoint.httpBaseUrl).origin}/mcp`);

    // Blind E2EE packet inspection: DO sees ONLY ciphertext
    const clientWs = new FakeWebSocket();
    const channelId = edge1.core.attachClientSocket({
      serverWs: clientWs as unknown as WebSocket,
      role: "client_rpc",
      protocolVersion: "v2",
      initialPathWithSearch: "/ws",
      headers: {},
    });
    const clientHs = await EdgeE2eeSession.createClientHandshake({ environmentId: "env-1" });
    const { ack, session: hostSession } = await EdgeE2eeSession.acceptClientHandshake({
      init: clientHs.init,
      environmentId: "env-1",
      environmentPrivateKeyPem: env1Keys.privateKeyPem,
    });
    const clientSession = await clientHs.complete({
      ack,
      expectedEnvironmentPublicKeyPem: env1Keys.publicKeyPem,
    });
    const canary = "BLIND_DO_CANARY_SECRET_4242";
    const encFrame = await clientSession.encryptFrame(channelId, new TextEncoder().encode(canary));
    const wire = encodeEdgeMuxFrame(encFrame);
    uplinkWs.sent.length = 0;
    edge1.core.handleWebSocketMessage(clientWs as unknown as WebSocket, wire.buffer as ArrayBuffer);
    const forwardedToUplink = uplinkWs.sent[0] as Uint8Array;
    expect(new TextDecoder().decode(forwardedToUplink)).not.toContain(canary);
    const dec = await hostSession.decryptFrame(decodeEdgeMuxFrame(forwardedToUplink));
    expect(new TextDecoder().decode(dec)).toBe(canary);

    // Multi-account last-link check: add a 2nd account linked to env-1, delete owner -> env-1 credential MUST survive!
    await edge1.core.registerLinkAndCredential({
      userId: "usr_second_account",
      environmentId: "env-1",
      environmentPublicKey: env1Keys.publicKeyPem,
      endpointKey: "1234567890abcdef",
      rawCredential: link1.endpointRuntime.connectorToken,
      holdWebhooksWhileOffline: false,
      nowIso: TEST_NOW_ISO,
    });
    const delUrl = "https://relay.example.com/v1/auth/account";
    const delRes = await handler(
      new Request(delUrl, {
        method: "DELETE",
        headers: {
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(dpopKp, "DELETE", delUrl, owner.access_token),
        },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    // Shared credential still verifies because usr_second_account still links env-1!
    const stillValid = await edge1.core.verifyEnvironmentCredential(
      link1.endpointRuntime.connectorToken,
    );
    expect(stillValid?.environmentId).toBe("env-1");
  });

  it("blocks public access to /internal/* even with spoofed x-openconnect-internal header (P0-1)", async () => {
    const { env, edges } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();

    // Seed an environment directly in D1 + EdgeDO
    await env.INDEX_DB.prepare(
      `INSERT INTO endpoints_by_key (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at)
       VALUES (?, ?, ?, 't3_relay', ?, ?, ?)`,
    )
      .bind(
        "0123456789abcdef",
        "env-sec",
        "usr_a",
        "0123456789abcdef.env.example.com",
        "pk",
        TEST_NOW_ISO,
      )
      .run();

    const publicInternal = await handler(
      new Request("https://0123456789abcdef.env.example.com/internal/presence", {
        headers: { "x-openconnect-internal": "1" },
      }),
      env,
    );
    expect(publicInternal.status).toBe(404);

    // Direct EnvironmentEdgeDO.fetch rejects /internal/* without edge.internal + header
    const edgeStub = env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-sec"));
    expect(
      (
        await edgeStub.fetch("https://other.internal/internal/presence", {
          headers: { "x-openconnect-internal": "1" },
        })
      ).status,
    ).toBe(404);
    expect((await edgeStub.fetch("https://edge.internal/internal/presence")).status).toBe(404);
    expect(
      (
        await edgeStub.fetch("https://edge.internal/internal/presence", {
          headers: { "x-openconnect-internal": "1" },
        })
      ).status,
    ).toBe(200);
    expect(edges.has("env-sec")).toBe(true);
  });

  it("rejects unauthenticated TCP_OPEN, client binary control frame injection (1008), and unwraps v1 WS frames (P0-2, P0-12)", async () => {
    const { env, edges } = await createTestHarness();
    const edgeStub = env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-ws"));
    await edgeStub.fetch("https://edge.internal/internal/presence", {
      headers: { "x-openconnect-internal": "1" },
    });
    const edge = edges.get("env-ws")!;
    const uplink = new FakeWebSocket();
    edge.core.attachUplink(uplink as unknown as WebSocket);

    // Direct attachClientSocket refuses unauthenticated client_preview TCP_OPEN
    expect(() =>
      edge.core.attachClientSocket({
        serverWs: new FakeWebSocket() as unknown as WebSocket,
        role: "client_preview",
        protocolVersion: "v2",
        initialPathWithSearch: "/api/preview/tunnel?port=5432",
        headers: {},
      }),
    ).toThrow("unauthenticated_tcp_open_forbidden");

    // client_rpc: only RPC_DATA, E2EE_INIT, E2EE_ACK permitted; HTTP_REQ_START / TCP_OPEN / HELLO close 1008
    const rpcClient = new FakeWebSocket();
    const rpcChannel = edge.core.attachClientSocket({
      serverWs: rpcClient as unknown as WebSocket,
      role: "client_rpc",
      protocolVersion: "v2",
      initialPathWithSearch: "/ws",
      headers: {},
    });
    for (const forbiddenType of [
      EdgeMuxFrameType.HTTP_REQ_START,
      EdgeMuxFrameType.HTTP_RES_START,
      EdgeMuxFrameType.HELLO,
      EdgeMuxFrameType.TCP_OPEN,
    ]) {
      const attacker = new FakeWebSocket();
      edge.core.attachClientSocket({
        serverWs: attacker as unknown as WebSocket,
        role: "client_rpc",
        protocolVersion: "v2",
        initialPathWithSearch: "/ws",
        headers: {},
      });
      edge.core.handleWebSocketMessage(
        attacker as unknown as WebSocket,
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: forbiddenType,
          flags: EdgeMuxFlags.NONE,
          channelId: 999,
          seq: 0,
          payload: new Uint8Array(0),
        }).buffer as ArrayBuffer,
      );
      expect(attacker.closed).toBe(true);
      expect(attacker.closeCode).toBe(1008);
    }

    // client_guest: binary mux control/data frame closes 1008
    const guestWs = new FakeWebSocket();
    edge.core.attachClientSocket({
      serverWs: guestWs as unknown as WebSocket,
      role: "client_guest",
      protocolVersion: "v1",
      initialPathWithSearch: "/api/guest/ws",
      headers: {},
    });
    edge.core.handleWebSocketMessage(
      guestWs as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.NONE,
        channelId: 1,
        seq: 0,
        payload: new TextEncoder().encode("{}"),
      }).buffer as ArrayBuffer,
    );
    expect(guestWs.closed).toBe(true);
    expect(guestWs.closeCode).toBe(1008);

    // Legacy WS v1 unwraps uplink RPC_DATA to UTF-8 text instead of raw binary mux frames
    const v1Client = new FakeWebSocket();
    const v1Ch = edge.core.attachClientSocket({
      serverWs: v1Client as unknown as WebSocket,
      role: "client_rpc",
      protocolVersion: "v1",
      initialPathWithSearch: "/ws",
      headers: {},
    });
    edge.core.handleWebSocketMessage(
      uplink as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.NONE,
        channelId: v1Ch,
        seq: 1,
        payload: new TextEncoder().encode('{"jsonrpc":"2.0"}'),
      }).buffer as ArrayBuffer,
    );
    expect(v1Client.sent[0]).toBe('{"jsonrpc":"2.0"}');

    // v2 still receives raw binary mux frame
    edge.core.handleWebSocketMessage(
      uplink as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.NONE,
        channelId: rpcChannel,
        seq: 1,
        payload: new TextEncoder().encode('{"v":2}'),
      }).buffer as ArrayBuffer,
    );
    expect(rpcClient.sent[0]).toBeInstanceOf(Uint8Array);
  });

  it("prevents environment takeover by a second key (409) without dropping live uplink (P0-3)", async () => {
    const { env, edges } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();
    const kpA = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const kpB = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);

    // Bootstrap User A
    const optA = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.com" },
          body: JSON.stringify({ email: "a@example.com", bootstrapToken: "bootstrap-secret-123" }),
        }),
        env,
      )
    ).json()) as { signupTicket: string; publicKey: { challenge: string } };
    const regA = await makePasskeyRegistrationPayload(
      optA.publicKey.challenge,
      "https://app.example.com",
    );
    const verifyUrl = "https://relay.example.com/v1/auth/passkey/signup/verify";
    const userA = (await (
      await handler(
        new Request(verifyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.com",
            dpop: await makeDpopHeader(kpA, "POST", verifyUrl),
          },
          body: JSON.stringify({ signupTicket: optA.signupTicket, credential: regA.credential }),
        }),
        env,
      )
    ).json()) as { access_token: string; user: { id: string } };

    // Link env-shared with key 1
    const envKeys1 = await makeEd25519Pair();
    const envKeys2 = await makeEd25519Pair();
    const makeLinkProof = async (
      token: string,
      kp: CryptoKeyPair,
      envKeys: { publicKeyPem: string; privateKeyPem: string },
    ) => {
      const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
      const chalRes = await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, token),
          },
          body: JSON.stringify({
            notificationsEnabled: true,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          }),
        }),
        env,
      );
      const { challenge } = (await chalRes.json()) as { challenge: string };
      return signEd25519Jwt({
        privateKeyPem: envKeys.privateKeyPem,
        typ: "t3-env-link+jwt",
        payload: {
          iss: "t3-env:env-shared",
          aud: "https://relay.example.com",
          sub: "env-shared",
          jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
          iat: TEST_NOW_SEC,
          exp: TEST_NOW_SEC + 300,
          challenge,
          environmentId: "env-shared",
          environmentPublicKey: envKeys.publicKeyPem,
          descriptor: { environmentId: "env-shared", label: "Shared" },
          scopes: ["agent_activity_notifications", "managed_tunnels"],
        },
      });
    };

    const linkUrl = "https://relay.example.com/v1/client/environment-links";
    const proof1 = await makeLinkProof(userA.access_token, kpA, envKeys1);
    const linkRes1 = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${userA.access_token}`,
          dpop: await makeDpopHeader(kpA, "POST", linkUrl, userA.access_token),
        },
        body: JSON.stringify({
          proof: proof1,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        }),
      }),
      env,
    );
    expect(linkRes1.status).toBe(200);
    const link1Body = (await linkRes1.json()) as {
      endpointRuntime: { connectorToken: string };
    };
    const uplink = new FakeWebSocket();
    edges.get("env-shared")!.core.attachUplink(uplink as unknown as WebSocket);

    // User B signs in via GitHub and attempts takeover of env-shared with envKeys2
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.includes("github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_b" });
      }
      if (u.includes("api.github.com/user/emails")) {
        return Response.json([{ email: "b@example.com", primary: true, verified: true }]);
      }
      if (u.includes("api.github.com/user")) {
        return Response.json({ id: 999, login: "attacker", name: "B" });
      }
      return new Response("no", { status: 500 });
    }) as typeof fetch;
    const authHandler = createOpenConnectFetchHandler({ fetchImpl: fakeFetch });
    const ghStart = await authHandler(
      new Request("https://relay.example.com/v1/auth/oidc/github/start"),
      env,
    );
    const ghState = new URL(ghStart.headers.get("location")!).searchParams.get("state")!;
    const ghStateCookie = ghStart.headers.get("set-cookie")!.split(";")[0]!;
    const ghCb = await authHandler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/github/callback?code=c&state=${ghState}`,
        { headers: { cookie: ghStateCookie } },
      ),
      { ...env, OPENCONNECT_SIGNUP_MODE: "open" },
    );
    const cookieB = ghCb.headers.get("set-cookie")!.split(",")[0]!.split(";")[0]!;
    const sessUrl = "https://relay.example.com/v1/auth/session";
    const sessB = (await (
      await authHandler(
        new Request(sessUrl, {
          headers: { cookie: cookieB, dpop: await makeDpopHeader(kpB, "GET", sessUrl) },
        }),
        env,
      )
    ).json()) as { access_token: string };

    const proof2 = await makeLinkProof(sessB.access_token, kpB, envKeys2);
    const takeoverRes = await authHandler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${sessB.access_token}`,
          dpop: await makeDpopHeader(kpB, "POST", linkUrl, sessB.access_token),
        },
        body: JSON.stringify({
          proof: proof2,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        }),
      }),
      env,
    );
    expect(takeoverRes.status).toBe(409);
    // Original uplink and credential remain intact
    expect(uplink.closed).toBe(false);
    expect(
      (
        await edges
          .get("env-shared")!
          .core.verifyEnvironmentCredential(link1Body.endpointRuntime.connectorToken)
      )?.environmentId,
    ).toBe("env-shared");
  });

  it("enforces OAuth client/redirect/PKCE validation, hosted /auth/login & /connect/device, atomic code consume, and DPoP binding (P0-4, P0-5, P0-7, P1-2, P1-3)", async () => {
    const { env: baseEnv } = await createTestHarness();
    const env = { ...baseEnv, OPENCONNECT_SIGNUP_MODE: "open" as const };
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.includes("github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_t" });
      }
      if (u.includes("api.github.com/user/emails")) {
        return Response.json([{ email: "u@example.com", primary: true, verified: true }]);
      }
      if (u.includes("api.github.com/user")) {
        return Response.json({ id: 77, login: "u", name: "User" });
      }
      return new Response("no", { status: 500 });
    }) as typeof fetch;
    const handler = createOpenConnectFetchHandler({ fetchImpl: fakeFetch });

    const validChallenge = Base64Url.encode(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v".repeat(48))),
      ),
    );

    // Reject unknown client, bad redirect_uri, bad response_type, bad code_challenge
    for (const badQuery of [
      `response_type=code&client_id=evil&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
      `response_type=code&client_id=t3-cli&redirect_uri=${encodeURIComponent("https://evil.example.com/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
      `response_type=code&client_id=t3code-desktop&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
      `response_type=token&client_id=t3-web&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}&code_challenge=${validChallenge}&code_challenge_method=S256`,
      `response_type=code&client_id=t3-web&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}&code_challenge=short&code_challenge_method=S256`,
    ]) {
      const r = await handler(
        new Request(`https://relay.example.com/oauth/authorize?${badQuery}`),
        env,
      );
      expect(r.status).toBe(400);
    }

    // Hosted /auth/login and /connect/device HTML pages render with nonce CSP
    const loginHtml = await handler(
      new Request(
        `https://relay.example.com/auth/login?return_to=${encodeURIComponent("/oauth/authorize?response_type=code")}`,
      ),
      env,
    );
    expect(loginHtml.status).toBe(200);
    expect(loginHtml.headers.get("content-security-policy")).toContain("nonce-");
    expect(await loginHtml.text()).toContain("Sign in with Passkey");

    const badLoginReturn = await handler(
      new Request("https://relay.example.com/auth/login?return_to=https://evil.com/steal"),
      env,
    );
    expect(badLoginReturn.status).toBe(400);

    const deviceHtml = await handler(
      new Request("https://relay.example.com/connect/device?user_code=ABCD-EFGH"),
      env,
    );
    expect(deviceHtml.status).toBe(200);
    expect(await deviceHtml.text()).toContain("ABCD-EFGH");

    // Desktop ?provider=github redirects directly to /v1/auth/oidc/github/start without provider param in redirect_uri
    const deskAuth = await handler(
      new Request(
        `https://relay.example.com/oauth/authorize?response_type=code&client_id=t3code-desktop&redirect_uri=${encodeURIComponent("t3code://auth/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256&provider=github`,
      ),
      env,
    );
    expect(deskAuth.status).toBe(302);
    const oidcStartUrl = new URL(deskAuth.headers.get("location")!);
    expect(oidcStartUrl.pathname).toBe("/v1/auth/oidc/github/start");
    expect(oidcStartUrl.searchParams.get("redirect_uri")).not.toContain("provider=");

    // Complete GitHub login -> obtain session cookie -> exchange PKCE code -> test DPoP + refresh
    const ghStart = await handler(new Request(oidcStartUrl.toString()), env);
    const ghState = new URL(ghStart.headers.get("location")!).searchParams.get("state")!;
    const ghStateCookie = ghStart.headers.get("set-cookie")!.split(";")[0]!;
    const ghCb = await handler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/github/callback?code=c&state=${ghState}`,
        { headers: { cookie: ghStateCookie } },
      ),
      env,
    );
    const sessionCookie = ghCb.headers.get("set-cookie")!.split(",")[0]!.split(";")[0]!;

    const authzRes = await handler(
      new Request(
        `https://relay.example.com/oauth/authorize?response_type=code&client_id=t3-cli&redirect_uri=${encodeURIComponent("http://127.0.0.1:41234/callback")}&code_challenge=${validChallenge}&code_challenge_method=S256&state=xyz`,
        { headers: { cookie: sessionCookie } },
      ),
      env,
    );
    expect(authzRes.status).toBe(302);
    const code = new URL(authzRes.headers.get("location")!).searchParams.get("code")!;

    const dpopKp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const otherDpopKp = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const tokenUrl = "https://relay.example.com/oauth/token";

    const rejectedExchange = await handler(
      new Request(tokenUrl, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: "x".repeat(48),
          redirect_uri: "http://127.0.0.1:41234/callback",
          client_id: "t3-cli",
        }),
      }),
      env,
    );
    expect(rejectedExchange.status).toBe(400);

    // Concurrent PKCE code exchange: only 1 succeeds
    const [tok1, tok2] = await Promise.all([
      handler(
        new Request(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: await makeDpopHeader(dpopKp, "POST", tokenUrl),
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: "v".repeat(48),
            redirect_uri: "http://127.0.0.1:41234/callback",
            client_id: "t3-cli",
          }).toString(),
        }),
        env,
      ),
      handler(
        new Request(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: await makeDpopHeader(dpopKp, "POST", tokenUrl),
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: "v".repeat(48),
            redirect_uri: "http://127.0.0.1:41234/callback",
            client_id: "t3-cli",
          }).toString(),
        }),
        env,
      ),
    ]);
    expect([tok1.status, tok2.status].sort()).toEqual([200, 400]);
    const tokBody = (await (tok1.status === 200 ? tok1 : tok2).json()) as {
      access_token: string;
      refresh_token: string;
    };

    // DPoP bypass attempts return 401 on BOTH relay routes and /v1/auth/*
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/environments", {
            headers: { authorization: `Bearer ${tokBody.access_token}` },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/auth/me", {
            headers: { authorization: `DPoP ${tokBody.access_token}` },
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // POST /v1/client/dpop-token rejects rebinding an already DPoP-bound token
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/client/dpop-token", {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              dpop: await makeDpopHeader(
                otherDpopKp,
                "POST",
                "https://relay.example.com/v1/client/dpop-token",
              ),
            },
            body: new URLSearchParams({ subject_token: tokBody.access_token }).toString(),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // GET /v1/auth/session requires session cookie (never mints from Bearer/DPoP token alone)
    expect(
      (
        (await (
          await handler(
            new Request("https://relay.example.com/v1/auth/session", {
              headers: {
                authorization: `DPoP ${tokBody.access_token}`,
                dpop: await makeDpopHeader(
                  dpopKp,
                  "GET",
                  "https://relay.example.com/v1/auth/session",
                  tokBody.access_token,
                ),
              },
            }),
            env,
          )
        ).json()) as { signedIn: boolean }
      ).signedIn,
    ).toBe(false);

    // Refresh with mismatched DPoP key fails 401 WITHOUT rotating/revoking the valid refresh token!
    const badRefresh = await handler(
      new Request(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(otherDpopKp, "POST", tokenUrl),
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokBody.refresh_token,
          client_id: "t3-cli",
        }).toString(),
      }),
      env,
    );
    expect(badRefresh.status).toBe(401);

    // Refresh without user_id succeeds with matching DPoP key
    const goodRefresh = await handler(
      new Request(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: await makeDpopHeader(dpopKp, "POST", tokenUrl),
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokBody.refresh_token,
          client_id: "t3-cli",
        }).toString(),
      }),
      env,
    );
    expect(goodRefresh.status).toBe(200);
    const refreshed = (await goodRefresh.json()) as { refresh_token: string };

    const sessionResponse = await handler(
      new Request("https://relay.example.com/v1/auth/session", {
        headers: { cookie: sessionCookie },
      }),
      env,
    );
    const webSession = (await sessionResponse.json()) as {
      access_token: string;
      user: { id: string };
    };
    const relayToken = await signEd25519Jwt({
      privateKeyPem: env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
      typ: "openconnect-access+jwt",
      payload: {
        iss: "https://relay.example.com",
        aud: "https://relay.example.com",
        sub: webSession.user.id,
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 60,
        client_id: "t3-cli",
        scope: "environment:status",
      },
    });
    const meUrl = "https://relay.example.com/v1/auth/me";
    const logoutUrl = "https://relay.example.com/v1/auth/logout";
    const relayHeaders = { authorization: `Bearer ${relayToken}` };
    expect((await handler(new Request(meUrl, { headers: relayHeaders }), env)).status).toBe(403);
    const webHeaders = { authorization: `Bearer ${webSession.access_token}` };
    expect((await handler(new Request(meUrl, { headers: webHeaders }), env)).status).toBe(200);
    await handler(new Request(logoutUrl, { method: "POST", headers: webHeaders }), env);
    expect((await handler(new Request(meUrl, { headers: webHeaders }), env)).status).toBe(401);
    const cliHeaders = {
      authorization: `DPoP ${tokBody.access_token}`,
      dpop: await makeDpopHeader(dpopKp, "GET", meUrl, tokBody.access_token),
    };
    expect((await handler(new Request(meUrl, { headers: cliHeaders }), env)).status).toBe(200);

    // Logout with refresh_token in JSON body revokes the CLI token family
    const logoutCliRes = await handler(
      new Request("https://relay.example.com/v1/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshed.refresh_token }),
      }),
      env,
    );
    expect(logoutCliRes.status).toBe(200);
    // Refreshing the revoked CLI family fails 400
    expect(
      (
        await handler(
          new Request(tokenUrl, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              dpop: await makeDpopHeader(dpopKp, "POST", tokenUrl),
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshed.refresh_token,
              client_id: "t3-cli",
            }).toString(),
          }),
          env,
        )
      ).status,
    ).toBe(400);

    // Logout also expires the existing cookie on the relay origin.
    const logoutCookieRes = await handler(
      new Request("https://relay.example.com/v1/auth/logout", {
        method: "POST",
        headers: { cookie: sessionCookie },
      }),
      env,
    );
    expect(logoutCookieRes.status).toBe(200);
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/auth/me", {
            headers: { cookie: sessionCookie },
          }),
          env,
        )
      ).status,
    ).toBe(401);
  });

  it("handles 204 HTTP responses, stale uplink generation, publish-only links, webhooks, mobile devices, deleted tombstones, and D1 pruning", async () => {
    const { env, edges, vaults, indexDb } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();

    // 1. Bodyless 204 response + stale uplink close does not drop new uplink (P0-13, P1-7, P1-8)
    const edgeStub = env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-http"));
    await edgeStub.fetch("https://edge.internal/internal/presence", {
      headers: { "x-openconnect-internal": "1" },
    });
    const edge = edges.get("env-http")!;
    const uplink1 = new FakeWebSocket();
    const uplink2 = new FakeWebSocket();
    edge.core.attachUplink(uplink1 as unknown as WebSocket);
    const staleClientWs = new FakeWebSocket();
    edge.core.attachClientSocket({
      serverWs: staleClientWs as unknown as WebSocket,
      role: "client_guest",
      protocolVersion: "v1",
      initialPathWithSearch: "/api/guest/ws?share=s1",
      headers: {},
    });
    edge.core.attachUplink(uplink2 as unknown as WebSocket);
    // Prior-generation clients are closed with 1012 so they reconnect to the new uplink immediately.
    expect(staleClientWs.closed).toBe(true);
    expect(staleClientWs.closeCode).toBe(1012);
    const activeClientWs = new FakeWebSocket();
    edge.core.attachClientSocket({
      serverWs: activeClientWs as unknown as WebSocket,
      role: "client_rpc",
      protocolVersion: "v2",
      initialPathWithSearch: "/ws",
      headers: {},
    });
    // Simulate late close event on stale uplink1 after uplink2 took over — must NOT drop activeClientWs.
    edge.core.handleWebSocketClose(uplink1 as unknown as WebSocket);
    expect(edge.core.getPresence().status).toBe("online");
    expect(activeClientWs.closed).toBe(false);

    uplink2.onPeerMessage = (raw) => {
      if (typeof raw === "string") return;
      const f = decodeEdgeMuxFrame(new Uint8Array(raw));
      if (f.type === EdgeMuxFrameType.HTTP_REQ_START) {
        edge.core.handleWebSocketMessage(
          uplink2 as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_START,
            flags: EdgeMuxFlags.NONE,
            channelId: f.channelId,
            seq: 0,
            payload: encodeJsonPayload({ status: 204, headers: { "x-ok": "1" } }),
          }).buffer as ArrayBuffer,
        );
        edge.core.handleWebSocketMessage(
          uplink2 as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_END,
            flags: EdgeMuxFlags.NONE,
            channelId: f.channelId,
            seq: 1,
            payload: new Uint8Array(0),
          }).buffer as ArrayBuffer,
        );
      }
    };
    const res204 = await edge.core.proxyHttpOverUplink(
      new Request("https://env.example.com/api/ping"),
    );
    expect(res204.status).toBe(204);

    // CHANNEL_CLOSE from uplink finalizes pending HTTP stream without hanging
    uplink2.onPeerMessage = (raw) => {
      if (typeof raw === "string") return;
      const f = decodeEdgeMuxFrame(new Uint8Array(raw));
      if (f.type === EdgeMuxFrameType.HTTP_REQ_START) {
        edge.core.handleWebSocketMessage(
          uplink2 as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.CHANNEL_CLOSE,
            flags: EdgeMuxFlags.NONE,
            channelId: f.channelId,
            seq: 0,
            payload: new Uint8Array(0),
          }).buffer as ArrayBuffer,
        );
      }
    };
    const closedHttpRes = await edge.core.proxyHttpOverUplink(
      new Request("https://env.example.com/api/interrupted"),
    );
    expect(closedHttpRes.status).toBe(504);

    // 1b. /v1/environments/:id/connect forwards to /api/t3-connect/mint-credential (P0-10)
    // Tested right before deleting owner below — see connectRes assertion below.

    // 2. Sign up user with DPoP -> test mobile devices (P1-11), publish-only link (P0-9), webhooks (P1-10), deleted tombstone (P0-8)
    const opt = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.com" },
          body: JSON.stringify({ email: "m@example.com", bootstrapToken: "bootstrap-secret-123" }),
        }),
        env,
      )
    ).json()) as { signupTicket: string; publicKey: { challenge: string } };
    const reg = await makePasskeyRegistrationPayload(
      opt.publicKey.challenge,
      "https://app.example.com",
    );
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const verifyUrl = "https://relay.example.com/v1/auth/passkey/signup/verify";
    const owner = (await (
      await handler(
        new Request(verifyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.com",
            dpop: await makeDpopHeader(kp, "POST", verifyUrl),
          },
          body: JSON.stringify({
            signupTicket: opt.signupTicket,
            credential: reg.credential,
            clientId: "t3-mobile",
          }),
        }),
        env,
      )
    ).json()) as { access_token: string; user: { id: string } };

    // Mobile device registration, live activity, list, and unregistration
    const putDevUrl = "https://relay.example.com/v1/mobile/devices/ios-dev-1";
    expect(
      (
        await handler(
          new Request(putDevUrl, {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              authorization: `DPoP ${owner.access_token}`,
              dpop: await makeDpopHeader(kp, "PUT", putDevUrl, owner.access_token),
            },
            body: JSON.stringify({
              label: "iPhone 18",
              platform: "ios",
              iosMajorVersion: 26,
              preferences: { notificationsEnabled: true, liveActivitiesEnabled: true },
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const laUrl = "https://relay.example.com/v1/mobile/live-activities";
    expect(
      (
        await handler(
          new Request(laUrl, {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              authorization: `DPoP ${owner.access_token}`,
              dpop: await makeDpopHeader(kp, "PUT", laUrl, owner.access_token),
            },
            body: JSON.stringify({ deviceId: "ios-dev-1", activityPushToken: "apns-tok-1" }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const listDevsUrl = "https://relay.example.com/v2/client/devices";
    const devsBody = (await (
      await handler(
        new Request(listDevsUrl, {
          headers: {
            authorization: `DPoP ${owner.access_token}`,
            dpop: await makeDpopHeader(kp, "GET", listDevsUrl, owner.access_token),
          },
        }),
        env,
      )
    ).json()) as { devices: Array<{ deviceId: string }> };
    expect(devsBody.devices.map((d) => d.deviceId)).toEqual(["ios-dev-1"]);
    expect(
      (
        await handler(
          new Request(putDevUrl, {
            method: "DELETE",
            headers: {
              authorization: `DPoP ${owner.access_token}`,
              dpop: await makeDpopHeader(kp, "DELETE", putDevUrl, owner.access_token),
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Publish-only link returns providerKind: "manual" and endpointRuntime: null
    const envKeys = await makeEd25519Pair();
    const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
    const { challenge } = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${owner.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, owner.access_token),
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
        iss: "t3-env:env-manual",
        aud: "https://relay.example.com",
        sub: "env-manual",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge,
        environmentId: "env-manual",
        environmentPublicKey: envKeys.publicKeyPem,
        descriptor: { environmentId: "env-manual", label: "ManualBox" },
        scopes: ["agent_activity_notifications"],
        endpoint: {
          httpBaseUrl: "https://local.tailnet.ts.net/",
          wsBaseUrl: "wss://local.tailnet.ts.net/ws",
        },
      },
    });
    const linkUrl = "https://relay.example.com/v1/client/environment-links";
    const manualRes = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", linkUrl, owner.access_token),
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
      endpoint: { providerKind: string; httpBaseUrl: string };
      endpointRuntime: unknown;
    };
    expect(manualJson.endpoint.providerKind).toBe("manual");
    expect(manualJson.endpointRuntime).toBeNull();

    // Webhook > 1 MiB returns 413; offline webhook with holdWebhooksWhileOffline=false returns 503
    await env.INDEX_DB.prepare(
      `INSERT INTO endpoints_by_key (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at)
       VALUES (?, ?, ?, 't3_relay', ?, ?, ?)`,
    )
      .bind(
        "fedcba9876543210",
        "env-hook-off",
        owner.user.id,
        "fedcba9876543210.env.example.com",
        "pk",
        TEST_NOW_ISO,
      )
      .run();
    await env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-hook-off")).fetch(
      "https://edge.internal/internal/register",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-openconnect-internal": "1" },
        body: JSON.stringify({
          userId: owner.user.id,
          environmentId: "env-hook-off",
          environmentPublicKey: "pk",
          endpointKey: "fedcba9876543210",
          rawCredential: "environment-hook-credential",
          holdWebhooksWhileOffline: false,
        }),
      },
    );
    const bigBody = new Uint8Array(1_048_577);
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/hooks/fedcba9876543210/h1/tok", {
            method: "POST",
            body: bigBody,
          }),
          env,
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/hooks/fedcba9876543210/h1/tok", {
            method: "POST",
            body: "{}",
          }),
          env,
        )
      ).status,
    ).toBe(503);

    // Account deletion tombstone blocks relinking (403) and schedules outbox alarm
    const delUrl = "https://relay.example.com/v1/auth/account";
    expect(
      (
        await handler(
          new Request(delUrl, {
            method: "DELETE",
            headers: {
              authorization: `DPoP ${owner.access_token}`,
              dpop: await makeDpopHeader(kp, "DELETE", delUrl, owner.access_token),
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(vaults.get(owner.user.id)!.getAlarm()).not.toBeNull();
    const postDeleteLink = await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", linkUrl, owner.access_token),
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
    expect(postDeleteLink.status).toBe(403);

    // D1 expired transaction pruning cleans expired rows
    await indexDb
      .prepare(
        `INSERT INTO oauth_auth_codes (code_hash, user_id, client_id, code_challenge, redirect_uri, scope, expires_at, created_at)
         VALUES ('expired-h', 'u1', 't3-cli', 'c', 'http://127.0.0.1:1/callback', 'openid', ?, ?)`,
      )
      .bind(TEST_NOW_SEC - 10, TEST_NOW_ISO)
      .run();
    await pruneExpiredD1Transactions(env, TEST_NOW_SEC);
    const remaining = await indexDb
      .prepare(`SELECT code_hash FROM oauth_auth_codes WHERE code_hash = 'expired-h'`)
      .first();
    expect(remaining).toBeNull();
  });

  it("rejects zero-counter replay when storedCounter > 0 and routes /connect to /api/t3-connect/mint-credential (P0-6, P0-10)", async () => {
    const { env, edges } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();

    const opt = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/signup/options", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.com" },
          body: JSON.stringify({ email: "c@example.com", bootstrapToken: "bootstrap-secret-123" }),
        }),
        env,
      )
    ).json()) as { signupTicket: string; publicKey: { challenge: string } };
    const reg = await makePasskeyRegistrationPayload(
      opt.publicKey.challenge,
      "https://app.example.com",
    );
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const verifyUrl = "https://relay.example.com/v1/auth/passkey/signup/verify";
    const owner = (await (
      await handler(
        new Request(verifyUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://app.example.com",
            dpop: await makeDpopHeader(kp, "POST", verifyUrl),
          },
          body: JSON.stringify({ signupTicket: opt.signupTicket, credential: reg.credential }),
        }),
        env,
      )
    ).json()) as { access_token: string };

    // First login with counter=2 succeeds and advances stored counter to 2
    const l1 = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/login/options", { method: "POST" }),
        env,
      )
    ).json()) as { loginTicket: string; publicKey: { challenge: string; rpId: string } };
    const a1 = await makePasskeyAssertionPayload(
      reg.credId,
      reg.kp.privateKey,
      l1.publicKey.challenge,
      "https://app.example.com",
      l1.publicKey.rpId,
      2,
      true,
    );
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/auth/passkey/login/verify", {
            method: "POST",
            headers: { "content-type": "application/json", origin: "https://app.example.com" },
            body: JSON.stringify({ loginTicket: l1.loginTicket, credential: a1 }),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Second login with counter=0 fails (401) because storedCounter is 2
    const l2 = (await (
      await handler(
        new Request("https://relay.example.com/v1/auth/passkey/login/options", { method: "POST" }),
        env,
      )
    ).json()) as { loginTicket: string; publicKey: { challenge: string; rpId: string } };
    const a2 = await makePasskeyAssertionPayload(
      reg.credId,
      reg.kp.privateKey,
      l2.publicKey.challenge,
      "https://app.example.com",
      l2.publicKey.rpId,
      0,
      true,
    );
    expect(
      (
        await handler(
          new Request("https://relay.example.com/v1/auth/passkey/login/verify", {
            method: "POST",
            headers: { "content-type": "application/json", origin: "https://app.example.com" },
            body: JSON.stringify({ loginTicket: l2.loginTicket, credential: a2 }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // Link managed environment and verify /v1/environments/:id/connect hits /api/t3-connect/mint-credential
    const envKeys = await makeEd25519Pair();
    const chalUrl = "https://relay.example.com/v1/client/environment-link-challenges";
    const { challenge } = (await (
      await handler(
        new Request(chalUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `DPoP ${owner.access_token}`,
            dpop: await makeDpopHeader(kp, "POST", chalUrl, owner.access_token),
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
    const proof = await signEd25519Jwt({
      privateKeyPem: envKeys.privateKeyPem,
      typ: "t3-env-link+jwt",
      payload: {
        iss: "t3-env:env-mint",
        aud: "https://relay.example.com",
        sub: "env-mint",
        jti: Base64Url.encode(crypto.getRandomValues(new Uint8Array(12))),
        iat: TEST_NOW_SEC,
        exp: TEST_NOW_SEC + 300,
        challenge,
        environmentId: "env-mint",
        environmentPublicKey: envKeys.publicKeyPem,
        descriptor: { environmentId: "env-mint", label: "MintBox" },
        scopes: ["agent_activity_notifications", "managed_tunnels"],
      },
    });
    const linkUrl = "https://relay.example.com/v1/client/environment-links";
    await handler(
      new Request(linkUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", linkUrl, owner.access_token),
        },
        body: JSON.stringify({
          proof,
          notificationsEnabled: true,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        }),
      }),
      env,
    );
    const edge = edges.get("env-mint")!;
    const uplink = new FakeWebSocket();
    edge.core.attachUplink(uplink as unknown as WebSocket);
    let requestedPath = "";
    uplink.onPeerMessage = (raw) => {
      if (typeof raw === "string") return;
      const f = decodeEdgeMuxFrame(new Uint8Array(raw));
      if (f.type === EdgeMuxFrameType.HTTP_REQ_START) {
        const meta = decodeJsonPayload<{ pathWithSearch: string }>(f.payload);
        requestedPath = meta.pathWithSearch;
        edge.core.handleWebSocketMessage(
          uplink as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_START,
            flags: EdgeMuxFlags.NONE,
            channelId: f.channelId,
            seq: 0,
            payload: encodeJsonPayload({ status: 404, headers: {} }),
          }).buffer as ArrayBuffer,
        );
        edge.core.handleWebSocketMessage(
          uplink as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_END,
            flags: EdgeMuxFlags.NONE,
            channelId: f.channelId,
            seq: 1,
            payload: new Uint8Array(0),
          }).buffer as ArrayBuffer,
        );
      }
    };
    const connectUrl = "https://relay.example.com/v1/environments/env-mint/connect";
    await handler(
      new Request(connectUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `DPoP ${owner.access_token}`,
          dpop: await makeDpopHeader(kp, "POST", connectUrl, owner.access_token),
        },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(requestedPath).toBe("/api/t3-connect/mint-credential");
  });

  it("negotiates full client E2EE <-> EnvironmentEdgeCore (v2) <-> EdgeTunnelUplink roundtrip without exposing plaintext, keeps v1 fallback, and routes /api/guest/ws with cookies", async () => {
    vi.useRealTimers();
    const { env, edges } = await createTestHarness();
    const envKeys = await makeEd25519Pair();
    const edgeStub = env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-e2ee-e2e"));
    await edgeStub.fetch("https://edge.internal/internal/presence", {
      headers: { "x-openconnect-internal": "1" },
    });
    const edge = edges.get("env-e2ee-e2e")!;

    type SocketEventType = "open" | "message" | "error" | "close";
    type Listener = (event: {
      readonly data?: unknown;
      readonly code?: number;
      readonly reason?: string;
    }) => void;

    class LocalBridgeWebSocket implements EdgeUplinkWebSocketLike {
      readyState = 0;
      private readonly listeners = new Map<SocketEventType, Set<Listener>>();
      peer: LocalBridgeWebSocket | null = null;
      attachment: unknown = null;
      readonly sent: Array<string | Uint8Array> = [];
      closeCode: number | null = null;
      closed = false;

      serializeAttachment(v: unknown) {
        this.attachment = v;
      }
      deserializeAttachment() {
        return this.attachment;
      }
      addEventListener(type: string, listener: Listener) {
        const key = type as SocketEventType;
        const set = this.listeners.get(key) ?? new Set<Listener>();
        set.add(listener);
        this.listeners.set(key, set);
      }
      removeEventListener(type: string, listener: Listener) {
        this.listeners.get(type as SocketEventType)?.delete(listener);
      }
      emit(
        type: SocketEventType,
        event: { readonly data?: unknown; readonly code?: number; readonly reason?: string } = {},
      ) {
        for (const l of Array.from(this.listeners.get(type) ?? [])) {
          l(event);
        }
      }
      open() {
        this.readyState = 1;
        this.emit("open");
      }
      send(data: string | Uint8Array | ArrayBuffer) {
        const copy =
          typeof data === "string"
            ? data
            : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
        this.sent.push(copy);
        if (this.peer) {
          this.peer.emit("message", {
            data:
              typeof copy === "string"
                ? copy
                : (copy.buffer.slice(
                    copy.byteOffset,
                    copy.byteOffset + copy.byteLength,
                  ) as ArrayBuffer),
          });
        }
      }
      close(code?: number, reason?: string) {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        this.closeCode = code ?? 1000;
        this.emit("close", {
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      }
    }

    const doObservedFrames: Array<string | Uint8Array> = [];
    const uplinkSide = new LocalBridgeWebSocket();
    const doUplinkSide = new LocalBridgeWebSocket();
    uplinkSide.send = (data) => {
      const copy =
        typeof data === "string"
          ? data
          : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
      doObservedFrames.push(copy);
      edge.core.handleWebSocketMessage(
        doUplinkSide as unknown as WebSocket,
        typeof copy === "string"
          ? copy
          : (copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) as ArrayBuffer),
      );
    };
    doUplinkSide.send = (data) => {
      const copy =
        typeof data === "string"
          ? data
          : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
      doObservedFrames.push(copy);
      uplinkSide.emit("message", {
        data:
          typeof copy === "string"
            ? copy
            : (copy.buffer.slice(
                copy.byteOffset,
                copy.byteOffset + copy.byteLength,
              ) as ArrayBuffer),
      });
    };

    const localSockets: Array<{
      readonly url: string;
      readonly opts:
        | {
            readonly headers?: Record<string, string>;
            readonly protocols?: string | ReadonlyArray<string>;
          }
        | undefined;
      readonly ws: LocalBridgeWebSocket;
    }> = [];

    const uplink = new EdgeTunnelUplink({
      uplinkUrl: "wss://relay.example.com/v2/uplink/env-e2ee-e2e",
      connectorToken: "oc_env_tok",
      localOrigin: "http://127.0.0.1:3773",
      environmentId: "env-e2ee-e2e",
      environmentPublicKeyPem: envKeys.publicKeyPem,
      environmentPrivateKeyPem: envKeys.privateKeyPem,
      getDescriptor: async () => ({
        environmentId: "env-e2ee-e2e" as never,
        label: "DO E2EE Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.0-test",
        capabilities: { repositoryIdentity: true },
      }),
      coalesceMs: 4,
      createWebSocket: (url, opts) => {
        if (url.startsWith("wss://relay.example.com")) {
          return uplinkSide;
        }
        const serverPeer = new LocalBridgeWebSocket();
        const clientPeer = new LocalBridgeWebSocket();
        serverPeer.peer = clientPeer;
        clientPeer.peer = serverPeer;
        localSockets.push({ url, opts, ws: serverPeer });
        queueMicrotask(() => {
          serverPeer.open();
          clientPeer.open();
        });
        return clientPeer;
      },
    });

    await uplink.start();
    edge.core.attachUplink(doUplinkSide as unknown as WebSocket);
    doUplinkSide.readyState = 1;
    uplinkSide.open();

    // 1. Full v2 E2EE roundtrip through DO + EdgeTunnelUplink
    const upgradeV2 = edge.core.resolveClientUpgrade(
      new Request("https://abc123.env.example.com/ws?orchestrationProtocol=2", {
        headers: {
          upgrade: "websocket",
          "sec-websocket-protocol": "t3-rpc-v2",
        },
      }),
    );
    expect(upgradeV2.role).toBe("client_rpc");
    expect(upgradeV2.protocolVersion).toBe("v2");
    expect(upgradeV2.responseHeaders).toEqual({ "sec-websocket-protocol": "t3-rpc-v2" });
    expect(upgradeV2.headers["sec-websocket-protocol"]).toBe("t3-rpc-v2");

    const doClientV2 = new LocalBridgeWebSocket();
    const clientV2Inner = new LocalBridgeWebSocket();
    doClientV2.send = (data) => {
      const copy =
        typeof data === "string"
          ? data
          : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
      clientV2Inner.emit("message", {
        data:
          typeof copy === "string"
            ? copy
            : (copy.buffer.slice(
                copy.byteOffset,
                copy.byteOffset + copy.byteLength,
              ) as ArrayBuffer),
      });
    };
    clientV2Inner.send = (data) => {
      edge.core.handleWebSocketMessage(
        doClientV2 as unknown as WebSocket,
        typeof data === "string"
          ? data
          : data instanceof Uint8Array
            ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
            : data,
      );
    };
    edge.core.attachClientSocket({
      serverWs: doClientV2 as unknown as WebSocket,
      role: upgradeV2.role,
      protocolVersion: upgradeV2.protocolVersion,
      initialPathWithSearch: upgradeV2.initialPathWithSearch,
      headers: upgradeV2.headers,
    });
    doClientV2.readyState = 1;

    const e2eeCtor = createOpenConnectE2eeWebSocketConstructor(() => clientV2Inner, {
      environmentId: "env-e2ee-e2e",
      environmentPublicKey: envKeys.publicKeyPem,
    });
    const rpcClient = e2eeCtor(
      "wss://abc123.env.example.com/ws?orchestrationProtocol=2&wsTicket=v2-ticket&dpop=v2-dpop",
    );

    const v2OpenPromise = new Promise<void>((resolve) => {
      rpcClient.addEventListener("open", () => resolve());
    });
    const v2ReplyPromise = new Promise<string>((resolve) => {
      rpcClient.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") resolve(ev.data);
      });
    });

    clientV2Inner.open();
    await v2OpenPromise;

    const localV2Entry = localSockets.find((s) => s.url.includes("/ws"))!;
    expect(localV2Entry.opts?.protocols).toEqual(["t3-rpc-v2"]);
    localV2Entry.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data.includes("PROMPT_SECRET_999")) {
        localV2Entry.ws.send(JSON.stringify({ hostReply: `ECHO:${ev.data}` }));
      }
    });

    rpcClient.send('{"prompt":"PROMPT_SECRET_999"}');
    const reply = await v2ReplyPromise;
    expect(JSON.parse(reply)).toEqual({
      hostReply: 'ECHO:{"prompt":"PROMPT_SECRET_999"}',
    });

    // Verify DO NEVER saw the prompt, host reply, wsTicket, or dpop in plaintext
    for (const observed of doObservedFrames) {
      const text = typeof observed === "string" ? observed : new TextDecoder().decode(observed);
      expect(text).not.toContain("PROMPT_SECRET_999");
      expect(text).not.toContain("hostReply");
      expect(text).not.toContain("v2-ticket");
      expect(text).not.toContain("v2-dpop");
    }

    // Verify ANY plaintext text frame (other than ping/pong) on v2 is immediately rejected with 1008
    const secondTextWs = new LocalBridgeWebSocket();
    edge.core.attachClientSocket({
      serverWs: secondTextWs as unknown as WebSocket,
      role: "client_rpc",
      protocolVersion: "v2",
      initialPathWithSearch: "/ws",
      headers: { "sec-websocket-protocol": "t3-rpc-v2" },
    });
    edge.core.handleWebSocketMessage(
      secondTextWs as unknown as WebSocket,
      JSON.stringify({ type: "t3_ws_auth_v2", wsTicket: "t1" }),
    );
    expect(secondTextWs.closed).toBe(true);
    expect(secondTextWs.closeCode).toBe(1008);

    // 2. Legacy v1 client works against the exact same EnvironmentEdgeCore and strips untrusted subprotocols
    const upgradeV1 = edge.core.resolveClientUpgrade(
      new Request("https://abc123.env.example.com/ws?wsTicket=legacy-tkt", {
        headers: { upgrade: "websocket", "sec-websocket-protocol": "bad, bad" },
      }),
    );
    expect(upgradeV1.protocolVersion).toBe("v1");
    expect(upgradeV1.responseHeaders).toEqual({});
    expect(upgradeV1.headers["sec-websocket-protocol"]).toBeUndefined();

    // 3. /api/guest/ws?share=share-42 forwards cookie + origin, forces v1, strips subprotocol, answers ping->pong, preserves compressed+raw ordering, and propagates close codes
    const upgradeGuest = edge.core.resolveClientUpgrade(
      new Request("https://abc123.env.example.com/api/guest/ws?share=share-42", {
        headers: {
          upgrade: "websocket",
          cookie: "t3_guest_share_42=guest-sess",
          origin: "https://abc123.env.example.com",
          "sec-websocket-protocol": "t3-rpc-v2, bad",
        },
      }),
    );
    expect(upgradeGuest.role).toBe("client_guest");
    expect(upgradeGuest.protocolVersion).toBe("v1");
    expect(upgradeGuest.responseHeaders).toEqual({});
    expect(upgradeGuest.headers["sec-websocket-protocol"]).toBeUndefined();
    expect(upgradeGuest.headers.cookie).toBe("t3_guest_share_42=guest-sess");
    expect(upgradeGuest.headers.origin).toBe("https://abc123.env.example.com");

    const doGuestWs = new LocalBridgeWebSocket();
    const guestChannelId = edge.core.attachClientSocket({
      serverWs: doGuestWs as unknown as WebSocket,
      role: upgradeGuest.role,
      protocolVersion: upgradeGuest.protocolVersion,
      initialPathWithSearch: upgradeGuest.initialPathWithSearch,
      headers: upgradeGuest.headers,
    });
    doGuestWs.readyState = 1;

    await new Promise<void>((resolve) => {
      const check = () => {
        if (localSockets.some((s) => s.url.includes("/api/guest/ws?share=share-42"))) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
    const localGuestEntry = localSockets.find((s) =>
      s.url.includes("/api/guest/ws?share=share-42"),
    )!;
    expect(localGuestEntry.opts?.protocols).toBeUndefined();
    expect(localGuestEntry.opts?.headers?.cookie).toBe("t3_guest_share_42=guest-sess");
    expect(localGuestEntry.opts?.headers?.origin).toBe("https://abc123.env.example.com");

    edge.core.handleWebSocketMessage(doGuestWs as unknown as WebSocket, "ping");
    expect(doGuestWs.sent).toContain("pong");

    const guestPlaintextPromise = new Promise<string>((resolve) => {
      const origGuestSend = doGuestWs.send.bind(doGuestWs);
      doGuestWs.send = (data) => {
        origGuestSend(data);
        if (typeof data === "string" && data !== "pong") resolve(data);
      };
    });
    localGuestEntry.ws.send('{"guestEvent":"ok"}');
    expect(await guestPlaintextPromise).toBe('{"guestEvent":"ok"}');

    // Verify compressed snapshot followed immediately by raw update + CHANNEL_CLOSE(4401) preserves exact order
    const orderedEvents: string[] = [];
    const guestClosedPromise = new Promise<number | undefined>((resolve) => {
      const origSend = doGuestWs.send.bind(doGuestWs);
      doGuestWs.send = (data) => {
        origSend(data);
        if (typeof data === "string") orderedEvents.push(data);
      };
      const origClose = doGuestWs.close.bind(doGuestWs);
      doGuestWs.close = (code, reason) => {
        origClose(code, reason);
        orderedEvents.push(`close:${code}`);
        resolve(code);
      };
    });
    const compressedSnap = await maybeCompressPayload(
      new TextEncoder().encode(JSON.stringify({ type: "snapshot", pad: "a".repeat(1500) })),
      1,
    );
    expect(compressedSnap.compressed).toBe(true);
    edge.core.handleWebSocketMessage(
      doUplinkSide as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.COMPRESSED_DEFLATE_RAW,
        channelId: guestChannelId,
        seq: 10,
        payload: compressedSnap.bytes,
      }).buffer as ArrayBuffer,
    );
    edge.core.handleWebSocketMessage(
      doUplinkSide as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.NONE,
        channelId: guestChannelId,
        seq: 11,
        payload: new TextEncoder().encode(JSON.stringify({ type: "update" })),
      }).buffer as ArrayBuffer,
    );
    edge.core.handleWebSocketMessage(
      doUplinkSide as unknown as WebSocket,
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.CHANNEL_CLOSE,
        flags: EdgeMuxFlags.NONE,
        channelId: guestChannelId,
        seq: 12,
        payload: encodeJsonPayload({ code: 4401, reason: "revoked" }),
      }).buffer as ArrayBuffer,
    );
    expect(await guestClosedPromise).toBe(4401);
    expect(orderedEvents).toHaveLength(3);
    expect(JSON.parse(orderedEvents[0]!).type).toBe("snapshot");
    expect(JSON.parse(orderedEvents[1]!).type).toBe("update");
    expect(orderedEvents[2]).toBe("close:4401");

    // Verify uplink HELLO e2eeSupported is persisted on presence
    expect(edge.core.getPresence().e2eeSupported).toBe(true);

    await uplink.stop();
  });

  it("blocks uninvited OAuth social signups under restricted signup modes and replays held HEAD + POST webhooks without wedging HookInbox (SA-001, SA-002)", async () => {
    const { env, edges, indexDb } = await createTestHarness();
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.includes("github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_blocked" });
      }
      if (u.includes("api.github.com/user/emails")) {
        return Response.json([{ email: "stranger@example.com", primary: true, verified: true }]);
      }
      if (u.includes("api.github.com/user")) {
        return Response.json({ id: 424242, login: "stranger", name: "Stranger" });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const handler = createOpenConnectFetchHandler({ fetchImpl: fakeFetch });

    // SA-001: owner_bootstrap_token (default) and invite_only reject unknown social OAuth accounts with 403
    for (const mode of ["owner_bootstrap_token", "invite_only"] as const) {
      const restrictedEnv = { ...env, OPENCONNECT_SIGNUP_MODE: mode };
      const start = await handler(
        new Request(
          "https://relay.example.com/v1/auth/oidc/github/start?return_to=https://app.example.com/",
        ),
        restrictedEnv,
      );
      expect(start.status).toBe(302);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
      const cb = await handler(
        new Request(
          `https://relay.example.com/v1/auth/oidc/github/callback?code=c1&state=${state}`,
          { headers: { cookie: stateCookie } },
        ),
        restrictedEnv,
      );
      expect(cb.status).toBe(403);
      expect(await cb.json()).toEqual({ error: "signup_restricted", signupMode: mode });
      expect(cb.headers.get("set-cookie")).toContain("Max-Age=0");
      const created = await indexDb
        .prepare(
          `SELECT COUNT(*) AS cnt FROM users_by_oidc WHERE provider = 'github' AND subject = '424242'`,
        )
        .first<{ cnt: number }>();
      expect(Number(created?.cnt ?? 0)).toBe(0);
    }

    // Existing OIDC users can still sign in cleanly even when OPENCONNECT_SIGNUP_MODE is restricted
    await indexDb
      .prepare(
        `INSERT INTO users_by_oidc (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind("github", "424242", "usr_existing_oidc", "stranger@example.com", TEST_NOW_ISO)
      .run();
    const allowedStart = await handler(
      new Request(
        "https://relay.example.com/v1/auth/oidc/github/start?return_to=https://app.example.com/",
      ),
      env,
    );
    const allowedState = new URL(allowedStart.headers.get("location")!).searchParams.get("state")!;
    const allowedStateCookie = allowedStart.headers.get("set-cookie")!.split(";")[0]!;
    const allowedCb = await handler(
      new Request(
        `https://relay.example.com/v1/auth/oidc/github/callback?code=c2&state=${allowedState}`,
        { headers: { cookie: allowedStateCookie } },
      ),
      env,
    );
    expect(allowedCb.status).toBe(302);
    expect(allowedCb.headers.get("set-cookie")).toContain("__Host-oc-session=");

    // SA-002: Offline HEAD webhook followed by POST webhook drains both cleanly without TypeError
    const edgeStub = env.ENV_EDGE.get(env.ENV_EDGE.idFromName("env-head-hook"));
    await edgeStub.fetch("https://edge.internal/internal/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openconnect-internal": "1" },
      body: JSON.stringify({
        userId: "usr_existing_oidc",
        environmentId: "env-head-hook",
        environmentPublicKey: "pk-head-hook",
        endpointKey: "abcd1234abcd1234",
        rawCredential: "oc_env_head_hook",
        holdWebhooksWhileOffline: true,
      }),
    });
    await indexDb
      .prepare(
        `INSERT INTO endpoints_by_key (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        "abcd1234abcd1234",
        "env-head-hook",
        "usr_existing_oidc",
        "t3_relay",
        "abcd1234abcd1234.env.example.com",
        "pk-head-hook",
        TEST_NOW_ISO,
      )
      .run();

    const headHeld = await handler(
      new Request("https://relay.example.com/v1/hooks/abcd1234abcd1234/hook-1/tok-1", {
        method: "HEAD",
      }),
      env,
    );
    expect(headHeld.status).toBe(202);
    const postHeld = await handler(
      new Request("https://relay.example.com/v1/hooks/abcd1234abcd1234/hook-2/tok-2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "push" }),
      }),
      env,
    );
    expect(postHeld.status).toBe(202);

    const edge = edges.get("env-head-hook")!;
    const uplink = new FakeWebSocket();
    const seenMethods: string[] = [];
    uplink.onPeerMessage = (raw) => {
      if (typeof raw === "string") return;
      const frame = decodeEdgeMuxFrame(new Uint8Array(raw));
      if (frame.type === EdgeMuxFrameType.HTTP_REQ_START) {
        const meta = decodeJsonPayload<{ method: string }>(frame.payload);
        seenMethods.push(meta.method);
        edge.core.handleWebSocketMessage(
          uplink as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_START,
            flags: EdgeMuxFlags.NONE,
            channelId: frame.channelId,
            seq: 0,
            payload: encodeJsonPayload({ status: 204, headers: {} }),
          }).buffer as ArrayBuffer,
        );
        edge.core.handleWebSocketMessage(
          uplink as unknown as WebSocket,
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_RES_END,
            flags: EdgeMuxFlags.NONE,
            channelId: frame.channelId,
            seq: 1,
            payload: new Uint8Array(0),
          }).buffer as ArrayBuffer,
        );
      }
    };
    edge.core.attachUplink(uplink as unknown as WebSocket);

    const drained = await edge.core.drainDueWebhooks(TEST_NOW_MS + 60_000);
    expect(drained.delivered).toBe(2);
    expect(drained.remaining).toBe(0);
    expect(seenMethods).toEqual(["HEAD", "POST"]);

    // Non-16-hex subdomains on the wildcard env domain (e.g. app.env.example.com) pass through to origin
    const passthroughFetch = (async (input: RequestInfo | URL) => {
      const target = input instanceof Request ? input.url : String(input);
      return Response.json({ passthrough: target });
    }) as typeof fetch;
    const passthroughHandler = createOpenConnectFetchHandler({ fetchImpl: passthroughFetch });
    const passRes = await passthroughHandler(new Request("https://app.env.example.com/hello"), env);
    expect(passRes.status).toBe(200);
    expect(await passRes.json()).toEqual({
      passthrough: "https://app.env.example.com/hello",
    });

    const healthRes = await passthroughHandler(new Request("https://relay.example.com/health"), {
      ...env,
      OPENCONNECT_RELEASE_VERSION: "0.1.13-pr.16076.45",
    });
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      engine: "openconnect-cf",
      version: "0.1.13-pr.16076.45",
    });
  });

  it("admits one tunnel key when two registrations for the same environment overlap", async () => {
    const { env, edges } = await createTestHarness();
    const environmentId = "env-concurrent";
    env.ENV_EDGE.get(env.ENV_EDGE.idFromName(environmentId));
    const { core } = edges.get(environmentId)!;
    const keys = ["key-a", "key-b"];
    const results = await Promise.all(
      keys.map((key) =>
        core.registerLinkAndCredential({
          userId: key,
          environmentId,
          environmentPublicKey: key,
          endpointKey: key,
          rawCredential: key,
          holdWebhooksWhileOffline: false,
          nowIso: TEST_NOW_ISO,
        }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const verified = await Promise.all(keys.map((key) => core.verifyEnvironmentCredential(key)));
    expect(verified.filter(Boolean)).toHaveLength(1);
  });

  it.each([false, true])(
    "retries a failed unlink after restart and prevents an older registration (legacy: %s)",
    async (legacy) => {
      const { env, edges, vaults, indexDb } = await createTestHarness();
      const userId = "owner";
      const environmentId = "env-revocation";
      const endpointKey = "dddddddddddddddd";
      const hostname = endpointKey + ".env.example.com";
      const vault = env.USER_VAULT.get(env.USER_VAULT.idFromName(userId));
      await vault.fetch("https://vault.internal/internal/profile/ensure", {
        method: "POST",
        body: JSON.stringify({ userId }),
      });
      const request = (path: string, body: unknown) =>
        new Request("https://vault.internal/internal/links/" + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const config = {
        userId,
        environmentId,
        environmentPublicKey: "test-key",
        endpointKey,
        rawCredential: "connector",
        label: "Test environment",
        hostname,
        endpointHttpBaseUrl: "https://" + hostname + "/",
        endpointWsBaseUrl: "wss://" + hostname + "/ws",
        endpointProviderKind: "t3_relay" as const,
        managedTunnelsEnabled: true,
        holdWebhooksWhileOffline: false,
        lanHints: [],
      };
      expect((await vault.fetch(request("provision", config))).status).toBe(200);
      expect(
        (await vault.fetch(request("revoke", { userId: "wrong-owner", environmentId }))).status,
      ).toBe(400);
      const malformed = await vault.fetch(request("revoke", { environmentId: {} }));
      expect(malformed.status).toBe(400);
      await expect(malformed.json()).rejects.toThrow();
      const revoke = () =>
        request("revoke", legacy ? { environmentId } : { userId, environmentId });
      const { core, doInstance: edge } = edges.get(environmentId)!;
      const fetchSpy = vi
        .spyOn(edge, "fetch")
        .mockResolvedValueOnce(new Response(null, { status: 503 }));

      const failed = await vault.fetch(revoke());
      expect(failed.status).toBe(502);
      if (legacy) await expect(failed.json()).rejects.toThrow();
      expect(
        await indexDb
          .prepare("SELECT 1 FROM endpoints_by_key WHERE endpoint_key = ?")
          .bind(endpointKey)
          .first(),
      ).toBeNull();
      expect(await core.verifyEnvironmentCredential(config.rawCredential)).toBeTruthy();
      fetchSpy.mockRestore();

      const state = vaults.get(userId)!.state;
      const restarted = new UserVaultDO(state as unknown as DurableObjectState, env);
      const removed = await restarted.fetch(revoke());
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual(legacy ? { revoked: null } : { ok: true });
      expect(await core.verifyEnvironmentCredential(config.rawCredential)).toBeNull();
      expect(
        await core.registerLinkAndCredential({
          ...config,
          nowIso: TEST_NOW_ISO,
          revision: 1,
        }),
      ).toEqual({ ok: false, error: "stale_link" });
      expect((await restarted.fetch(request("provision", config))).status).toBe(200);
      expect(await core.verifyEnvironmentCredential(config.rawCredential)).toBeTruthy();
    },
  );

  it.each(["unlink", "account deletion"])(
    "repairs a revoked legacy link without an outbox during %s",
    async (operation) => {
      const { env, edges, vaults, indexDb } = await createTestHarness();
      const userId = "owner";
      const environmentId = "env-legacy-revoked";
      const endpointKey = "ffffffffffffffff";
      const hostname = endpointKey + ".env.example.com";
      const rawCredential = "legacy-connector";
      const vault = env.USER_VAULT.get(env.USER_VAULT.idFromName(userId));
      const post = (path: string, body: unknown) =>
        vault.fetch("https://vault.internal/internal/" + path, {
          method: "POST",
          body: JSON.stringify(body),
        });
      expect((await post("profile/ensure", { userId })).status).toBe(200);
      expect(
        (
          await post("links/provision", {
            userId,
            environmentId,
            environmentPublicKey: "test-key",
            endpointKey,
            rawCredential,
            label: "Legacy environment",
            hostname,
            endpointHttpBaseUrl: "https://" + hostname + "/",
            endpointWsBaseUrl: "wss://" + hostname + "/ws",
            endpointProviderKind: "t3_relay",
            managedTunnelsEnabled: true,
            holdWebhooksWhileOffline: false,
            lanHints: [],
          })
        ).status,
      ).toBe(200);
      const { store, doInstance, getAlarm } = vaults.get(userId)!;
      const { core, doInstance: edge } = edges.get(environmentId)!;
      // The older worker revoked the vault row before calling the edge.
      expect(store.revokeEnvironmentLink(environmentId, TEST_NOW_ISO)).not.toBeNull();
      expect(await core.verifyEnvironmentCredential(rawCredential)).toBeTruthy();

      if (operation === "unlink") {
        expect((await post("links/revoke", { userId, environmentId })).status).toBe(200);
      } else {
        const edgeFetch = vi
          .spyOn(edge, "fetch")
          .mockResolvedValueOnce(new Response(null, { status: 503 }));
        const token = await signEd25519Jwt({
          privateKeyPem: env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
          typ: "openconnect-access+jwt",
          payload: {
            iss: env.OPENCONNECT_RELAY_ORIGIN,
            aud: env.OPENCONNECT_RELAY_ORIGIN,
            sub: userId,
            iat: TEST_NOW_SEC,
            exp: TEST_NOW_SEC + 60,
            scope: "openid",
          },
        });
        const response = await createOpenConnectFetchHandler()(
          new Request(env.OPENCONNECT_RELAY_ORIGIN + "/v1/auth/account", {
            method: "DELETE",
            headers: { authorization: "Bearer " + token },
          }),
          env,
        );
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ cleanupPending: true });
        expect(store.isDeleted(userId)).toBe(true);
        expect(getAlarm()).not.toBeNull();
        expect(await core.verifyEnvironmentCredential(rawCredential)).toBeTruthy();
        edgeFetch.mockRestore();
        await doInstance.alarm();
      }
      expect(await core.verifyEnvironmentCredential(rawCredential)).toBeNull();
      expect(
        await indexDb
          .prepare("SELECT 1 FROM endpoints_by_key WHERE endpoint_key = ?")
          .bind(endpointKey)
          .first(),
      ).toBeNull();
    },
  );

  it("fences a delayed D1 registration batch after the vault has revoked the link", async () => {
    const { env, indexDb } = await createTestHarness();
    const userId = "owner";
    const environmentId = "env-delayed-index";
    const endpointKey = "eeeeeeeeeeeeeeee";
    const hostname = endpointKey + ".env.example.com";
    const vault = env.USER_VAULT.get(env.USER_VAULT.idFromName(userId));
    const batch = indexDb.batch.bind(indexDb);
    let delayed: Parameters<MemoryD1["batch"]>[0] = [];
    const batchSpy = vi.spyOn(indexDb, "batch").mockImplementationOnce(async (statements) => {
      delayed = statements;
      throw new Error("D1 registration response lost");
    });
    const response = await vault.fetch("https://vault.internal/internal/links/provision", {
      method: "POST",
      body: JSON.stringify({
        userId,
        environmentId,
        environmentPublicKey: "test-key",
        endpointKey,
        rawCredential: "connector",
        label: "Test environment",
        hostname,
        endpointHttpBaseUrl: "https://" + hostname + "/",
        endpointWsBaseUrl: "wss://" + hostname + "/ws",
        endpointProviderKind: "t3_relay",
        managedTunnelsEnabled: true,
        holdWebhooksWhileOffline: false,
        lanHints: [],
      }),
    });
    batchSpy.mockRestore();
    expect(response.status).toBe(502);
    expect(delayed).toHaveLength(2);
    await batch(delayed);
    expect(
      await indexDb
        .prepare("SELECT 1 FROM endpoints_by_key WHERE endpoint_key = ?")
        .bind(endpointKey)
        .first(),
    ).toBeNull();
  });

  it("upgrades a connector whose credential and endpoint registration are active", async () => {
    const { env, edges } = await createTestHarness();
    const environmentId = "env-uplink-registered";
    const endpointKey = "cccccccccccccccc";
    const credential = `oc_env_${"A".repeat(43)}`;
    env.ENV_EDGE.get(env.ENV_EDGE.idFromName(environmentId));
    const { core, sockets } = edges.get(environmentId)!;
    await core.registerLinkAndCredential({
      userId: "owner",
      environmentId,
      environmentPublicKey: "test-key",
      endpointKey,
      rawCredential: credential,
      holdWebhooksWhileOffline: false,
      nowIso: TEST_NOW_ISO,
    });
    await env.INDEX_DB.prepare(
      `INSERT INTO endpoints_by_key
       (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at)
       VALUES (?, ?, ?, 't3_relay', ?, ?, ?)`,
    )
      .bind(
        endpointKey,
        environmentId,
        "owner",
        `${endpointKey}.env.example.com`,
        "test-key",
        TEST_NOW_ISO,
      )
      .run();
    const client = new FakeWebSocket();
    const server = new FakeWebSocket();
    vi.stubGlobal(
      "WebSocketPair",
      class {
        readonly 0 = client;
        readonly 1 = server;
      },
    );
    // Node's Response rejects Cloudflare's WebSocket upgrade status.
    vi.stubGlobal(
      "Response",
      class extends Response {
        readonly webSocket: WebSocket | null;
        constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket }) {
          super(body, init?.status === 101 ? { ...init, status: 200 } : init);
          this.webSocket = init?.webSocket ?? null;
        }
        override get status() {
          return this.webSocket ? 101 : super.status;
        }
      },
    );
    try {
      const response = await createOpenConnectFetchHandler()(
        new Request(`https://relay.example.com/v2/uplink/${environmentId}`, {
          headers: { authorization: `Bearer ${credential}`, upgrade: "websocket" },
        }),
        env,
      );
      expect(response.status).toBe(101);
      expect(response.webSocket).toBe(client);
      expect(sockets.get("uplink")).toEqual([server]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("denies stale index routes and closes only the unlinked endpoint's channels", async () => {
    const { env, edges } = await createTestHarness();
    const handler = createOpenConnectFetchHandler();
    const environmentId = "env-revoked-endpoint";
    const endpoints = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"];
    env.ENV_EDGE.get(env.ENV_EDGE.idFromName(environmentId));
    const { core } = edges.get(environmentId)!;
    const uplink = new FakeWebSocket();
    core.attachUplink(uplink as unknown as WebSocket);
    const clients = [];
    for (const endpointKey of endpoints) {
      const hostname = `${endpointKey}.env.example.com`;
      await core.registerLinkAndCredential({
        userId: endpointKey,
        environmentId,
        environmentPublicKey: "shared-key",
        endpointKey,
        rawCredential: endpointKey,
        holdWebhooksWhileOffline: true,
        nowIso: TEST_NOW_ISO,
      });
      await env.INDEX_DB.prepare(
        `INSERT INTO endpoints_by_key
         (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at)
         VALUES (?, ?, ?, 't3_relay', ?, ?, ?)`,
      )
        .bind(endpointKey, environmentId, endpointKey, hostname, "shared-key", TEST_NOW_ISO)
        .run();
      const client = new FakeWebSocket();
      core.attachClientSocket({
        serverWs: client as unknown as WebSocket,
        role: "client_rpc",
        protocolVersion: "v2",
        initialPathWithSearch: "/ws",
        headers: {},
        endpointKey,
      });
      clients.push(client);
    }
    core.unlinkAccount({
      userId: endpoints[0]!,
      environmentPublicKey: "shared-key",
      nowIso: TEST_NOW_ISO,
    });
    expect(clients.map((client) => client.closed)).toEqual([true, false]);
    expect(uplink.closed).toBe(false);
    const before = uplink.sent.length;
    const denied = await handler(new Request(`https://${endpoints[0]}.env.example.com/`), env);
    expect(denied.status).toBe(404);
    expect(uplink.sent).toHaveLength(before);
  });

  it("cancels an in-flight legacy webhook and skips queued legacy deliveries on unlink", async () => {
    const { env, edges } = await createTestHarness();
    const environmentId = "env-legacy-webhooks";
    env.ENV_EDGE.get(env.ENV_EDGE.idFromName(environmentId));
    const { core } = edges.get(environmentId)!;
    for (const account of ["first", "second"]) {
      await core.registerLinkAndCredential({
        userId: account,
        environmentId,
        environmentPublicKey: "shared-key",
        endpointKey: account,
        rawCredential: account,
        holdWebhooksWhileOffline: true,
        nowIso: TEST_NOW_ISO,
      });
    }
    for (const id of ["first", "second"]) {
      expect(
        await core.holdWebhook({
          id,
          method: "POST",
          pathWithSearch: `/api/hooks/${id}/test-token`,
          headers: {},
          bodyBase64: "e30=",
          nowMs: TEST_NOW_MS,
        }),
      ).toBe(true);
    }
    const uplink = new FakeWebSocket();
    core.attachUplink(uplink as unknown as WebSocket);
    uplink.onPeerMessage = (raw) => {
      if (
        typeof raw !== "string" &&
        decodeEdgeMuxFrame(new Uint8Array(raw)).type === EdgeMuxFrameType.HTTP_REQ_END
      ) {
        core.unlinkAccount({
          userId: "first",
          environmentPublicKey: "shared-key",
          nowIso: TEST_NOW_ISO,
        });
      }
    };
    expect(await core.drainDueWebhooks(TEST_NOW_MS + 60_000)).toEqual({
      delivered: 0,
      remaining: 0,
    });
    expect(
      uplink.sent.map((frame) =>
        typeof frame === "string" ? frame : decodeEdgeMuxFrame(frame).type,
      ),
    ).toEqual([
      EdgeMuxFrameType.HTTP_REQ_START,
      EdgeMuxFrameType.HTTP_REQ_CHUNK,
      EdgeMuxFrameType.HTTP_REQ_END,
      EdgeMuxFrameType.CHANNEL_CLOSE,
    ]);
    expect(uplink.closed).toBe(false);
  });

  it("cancels an incomplete HTTP upload at the upstream head deadline", async () => {
    const { env, edges } = await createTestHarness();
    const environmentId = "env-slow-upload";
    env.ENV_EDGE.get(env.ENV_EDGE.idFromName(environmentId));
    const { core } = edges.get(environmentId)!;
    const uplink = new FakeWebSocket();
    core.attachUplink(uplink as unknown as WebSocket);
    const cancel = vi.fn();
    const upload = new ReadableStream<Uint8Array>({ cancel });
    const request = new Request("https://environment.example.com/upload", {
      method: "POST",
      body: upload,
      duplex: "half",
    } as RequestInit);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = core.proxyHttpOverUplink(request);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await response).status).toBe(504);
      expect(cancel).toHaveBeenCalledOnce();
      expect(
        uplink.sent.map((frame) =>
          typeof frame === "string" ? frame : decodeEdgeMuxFrame(frame).type,
        ),
      ).toEqual([EdgeMuxFrameType.HTTP_REQ_START, EdgeMuxFrameType.CHANNEL_CLOSE]);
    } finally {
      vi.useRealTimers();
    }
  });
});
