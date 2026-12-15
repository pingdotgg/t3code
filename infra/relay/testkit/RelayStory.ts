// oxlint-disable effecttsgo/node-builtin-import -- Test key generation (Ed25519/P-256/RSA) needs Node crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentLinkResponse,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileClientId,
  RelayMobileRegistrationScope,
  type RelayEnvironmentLinkScope,
  type RelayPublicClientId,
  type RelayT3ChatLink,
} from "@t3tools/contracts/relay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as AccountEmails from "../src/accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../src/agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "../src/agentActivity/ApnsProviderTokens.ts";
import * as FcmDeliveryQueueConsumer from "../src/agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "../src/agentActivity/FcmDeliveryQueueSender.ts";
import * as IdentityProvider from "../src/auth/IdentityProvider.ts";
import * as RelayConfiguration from "../src/Config.ts";
import * as CloudflareApiPause from "../src/environments/CloudflareApiPause.ts";
import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as HostRequests from "../src/environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as HookForwarder from "../src/hooks/HookForwarder.ts";
import * as HookInbox from "../src/hooks/HookInbox.ts";
import * as HookInboxStore from "../src/hooks/HookInboxStore.ts";
import { sendUpstream, TUNNEL_OFFLINE_STATUS } from "../src/hooks/upstream.ts";
import * as MobileTelemetry from "../src/mobileTelemetry/MobileTelemetry.ts";
import * as RelayRuntime from "../src/runtime.ts";
import { makePgliteRelayDb } from "./PGliteRelayDb.ts";

export const TEST_RELAY_ISSUER = "https://relay.example.test";
export const TEST_CLERK_AUDIENCE = "t3-code-relay";
export const TEST_TUNNEL_DOMAIN = "tunnels.example.test";
export const TEST_NAMESPACE = "dev-test";
export const TEST_T3CHAT_BASE_URL = "https://t3.chat";
export const TEST_T3CHAT_SECRET = "t3chat-test-shared-secret";
export const TEST_CLERK_WEBHOOK_SECRET = `whsec_${Buffer.from("relay-test-clerk-webhook-secret").toString("base64")}`;

const UNREACHABLE_HOOK_STATUSES = new Set([502, 503, 504, TUNNEL_OFFLINE_STATUS]);
const BUSY_HOOK_STATUSES = new Set([429, 500]);

const decodeLinkResponse = Schema.decodeUnknownEffect(RelayEnvironmentLinkResponse);

const HostRelayHealthClaims = Schema.Struct({
  sub: Schema.String,
  nonce: Schema.String,
  environmentId: Schema.String,
});

const HostRelayMintClaims = Schema.Struct({
  sub: Schema.String,
  nonce: Schema.String,
  environmentId: Schema.String,
  clientProofKeyThumbprint: Schema.String,
});

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const encodeJsonBody = (body: unknown) => JSON.stringify(body);

const decodeJsonOrText = (text: string): unknown => {
  if (text.length === 0) return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

interface CachedTestKeys {
  readonly cloudMintPrivateKey: string;
  readonly cloudMintPublicKey: string;
  readonly apnsPrivateKey: string;
  readonly fcmServiceAccountJson: string;
}

let cachedKeys: CachedTestKeys | undefined;

const getTestKeys = (): CachedTestKeys => {
  if (cachedKeys !== undefined) return cachedKeys;
  const ed25519 = NodeCrypto.generateKeyPairSync("ed25519");
  const cloudMintPrivateKey = ed25519.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const cloudMintPublicKey = ed25519.publicKey.export({ type: "spki", format: "pem" }).toString();

  const apns = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const apnsPrivateKey = apns.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const fcm = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const fcmPrivateKey = fcm.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const fcmServiceAccountJson = JSON.stringify({
    project_id: "t3code-test-project",
    client_email: "fcm@t3code-test-project.iam.gserviceaccount.com",
    private_key: fcmPrivateKey,
    token_uri: "https://oauth2.googleapis.com/token",
  });

  cachedKeys = {
    cloudMintPrivateKey,
    cloudMintPublicKey,
    apnsPrivateKey,
    fcmServiceAccountJson,
  };
  return cachedKeys;
};

export interface TestHostIdentity {
  readonly environmentId: EnvironmentId;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKey: string;
  readonly signJwt: (
    payload: Record<string, unknown>,
    header: { readonly typ: string },
  ) => Effect.Effect<string>;
}

export const makeTestHost = (
  environmentId = EnvironmentId.make(`env-${NodeCrypto.randomUUID()}`),
): TestHostIdentity => {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const rawPublic = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const publicKey = Base64Url.encode(rawPublic);
  return {
    environmentId,
    privateKeyPem,
    publicKeyPem,
    publicKey,
    signJwt: (payload, header) =>
      signRelayJwt({
        privateKey: privateKeyPem,
        payload,
        typ: header.typ,
      }).pipe(Effect.provide(RelayRuntime.layerWebcrypto), Effect.orDie),
  };
};

export interface TestDpopKey {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: {
    readonly kty: "EC";
    readonly crv: "P-256";
    readonly x: string;
    readonly y: string;
  };
  readonly thumbprint: string;
  readonly signProof: (input: {
    readonly method: string;
    readonly url: string;
    readonly iat: number;
    readonly jti?: string;
    readonly accessToken?: string;
  }) => string;
}

export const makeTestDpopKey = (): TestDpopKey => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "jwk" });
  const publicJwk = {
    kty: "EC" as const,
    crv: "P-256" as const,
    x: exported.x!,
    y: exported.y!,
  };
  const thumbprint = Base64Url.encode(
    NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify({
          crv: publicJwk.crv,
          kty: publicJwk.kty,
          x: publicJwk.x,
          y: publicJwk.y,
        }),
      )
      .digest(),
  );
  return {
    privateKey,
    publicJwk,
    thumbprint,
    signProof: ({ method, url, iat, jti, accessToken }) => {
      const normalized = new URL(url);
      normalized.search = "";
      normalized.hash = "";
      const header = Base64Url.encode(
        JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk }),
      );
      const payload = Base64Url.encode(
        JSON.stringify({
          htm: method.toUpperCase(),
          htu: normalized.href,
          iat,
          jti: jti ?? NodeCrypto.randomUUID(),
          ...(accessToken
            ? {
                ath: Base64Url.encode(NodeCrypto.createHash("sha256").update(accessToken).digest()),
              }
            : {}),
        }),
      );
      const signingInput = `${header}.${payload}`;
      const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return `${signingInput}.${Base64Url.encode(signature)}`;
    },
  };
};

export interface FakeCloudflareTunnel {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  connsInactiveAt: string | null;
  deletedAt: string | null;
  connections: number;
  token: string;
  ingress: Array<{ readonly hostname?: string; readonly service: string }>;
}

export interface FakeDnsRecord {
  id: string;
  name: string;
  content: string;
  proxied: boolean;
}

export interface FakeCloudflareState {
  readonly tunnels: Map<string, FakeCloudflareTunnel>;
  readonly dnsRecords: Map<string, FakeDnsRecord>;
  readonly calls: Array<{ readonly op: string; readonly target?: string }>;
  onTunnelOp?:
    | ((
        op: string,
        target?: string,
      ) =>
        | Effect.Effect<void, ManagedEndpointProvider.ManagedEndpointTunnelClientError>
        | undefined)
    | undefined;
  onDnsOp?:
    | ((
        op: string,
        target?: string,
      ) => Effect.Effect<void, ManagedEndpointProvider.ManagedEndpointDnsClientError> | undefined)
    | undefined;
}

const makeFakeCloudflare = () => {
  const state: FakeCloudflareState = {
    tunnels: new Map(),
    dnsRecords: new Map(),
    calls: [],
  };
  let nextTunnelNum = 1;
  let nextDnsNum = 1;

  const makeClients = (pause: CloudflareApiPause.CloudflareApiPause["Service"]) => {
    const checkTunnelHook = (
      op: string,
      target?: string,
      operation: ManagedEndpointProvider.ManagedEndpointTunnelClientError["operation"] = "get",
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const until = yield* pause.pausedUntilMillis;
        if (now < until) {
          return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
            operation,
            ...(target === undefined ? {} : { tunnelId: target }),
            cause: new ManagedEndpointProvider.CloudflareApiPaused({
              retryAfterMillis: until - now,
            }),
          });
        }
        state.calls.push(target === undefined ? { op } : { op, target });
        const custom = state.onTunnelOp?.(op, target);
        if (custom !== undefined) yield* custom;
      });

    const checkDnsHook = (
      op: string,
      target?: string,
      operation: ManagedEndpointProvider.ManagedEndpointDnsClientError["operation"] = "list-records",
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const until = yield* pause.pausedUntilMillis;
        if (now < until) {
          return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
            operation,
            ...(target === undefined ? {} : { hostname: target }),
            cause: new ManagedEndpointProvider.CloudflareApiPaused({
              retryAfterMillis: until - now,
            }),
          });
        }
        state.calls.push(target === undefined ? { op } : { op, target });
        const custom = state.onDnsOp?.(op, target);
        if (custom !== undefined) yield* custom;
      });

    const toView = (
      tunnel: FakeCloudflareTunnel,
    ): ManagedEndpointProvider.ManagedEndpointTunnel => ({
      id: tunnel.id,
      name: tunnel.name,
      status: tunnel.status,
      createdAt: tunnel.createdAt,
      connsInactiveAt: tunnel.connsInactiveAt,
      deletedAt: tunnel.deletedAt,
    });

    const tunnelClient: ManagedEndpointProvider.ManagedEndpointTunnelClient["Service"] = {
      get: (tunnelId) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.get", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "get",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          return toView(tunnel);
        }),
      list: (request) =>
        Effect.gen(function* () {
          yield* checkTunnelHook(
            "tunnel.list",
            request.name ?? request.includePrefix ?? request.status,
          );
          const all = Array.from(state.tunnels.values()).filter((tunnel) => {
            if (request.isDeleted === false && tunnel.deletedAt !== null) return false;
            if (request.name !== undefined && tunnel.name !== request.name) return false;
            if (
              request.includePrefix !== undefined &&
              !tunnel.name.startsWith(request.includePrefix)
            ) {
              return false;
            }
            if (request.status !== undefined && tunnel.status !== request.status) return false;
            if (
              request.wasInactiveAt !== undefined &&
              (tunnel.connsInactiveAt === null || tunnel.connsInactiveAt > request.wasInactiveAt)
            ) {
              return false;
            }
            return true;
          });
          const page = request.page ?? 1;
          const perPage = request.perPage ?? 1000;
          const start = (page - 1) * perPage;
          return {
            result: all.slice(start, start + perPage).map(toView),
            resultInfo: { page, perPage, totalCount: all.length },
          };
        }),
      create: (request) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.create", request.name);
          const now = DateTime.formatIso(yield* DateTime.now);
          const id = `tun-${String(nextTunnelNum++).padStart(4, "0")}`;
          const created: FakeCloudflareTunnel = {
            id,
            name: request.name,
            status: "inactive",
            createdAt: now,
            connsInactiveAt: null,
            deletedAt: null,
            connections: 0,
            token: `token-${id}-v1`,
            ingress: [],
          };
          state.tunnels.set(id, created);
          return toView(created);
        }),
      putConfiguration: (tunnelId, config) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.putConfiguration", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "put-configuration",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          tunnel.ingress = [...config.ingress];
          return { ingress: tunnel.ingress };
        }),
      getConfiguration: (tunnelId) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.getConfiguration", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "get-configuration",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          return { ingress: tunnel.ingress };
        }),
      getToken: (tunnelId) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.getToken", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "get-token",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          return tunnel.token;
        }),
      delete: (tunnelId) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.delete", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          if (tunnel.connections > 0) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause: {
                _tag: "BadRequest",
                code: 1022,
                message:
                  "This tunnel has active connections. Please stop all cloudflared replicas, or wait a few minutes for connections to close, then try again.",
              },
            });
          }
          tunnel.deletedAt = DateTime.formatIso(yield* DateTime.now);
          return {};
        }),
      disconnect: (tunnelId) =>
        Effect.gen(function* () {
          yield* checkTunnelHook("tunnel.disconnect", tunnelId);
          const tunnel = state.tunnels.get(tunnelId);
          if (!tunnel || tunnel.deletedAt !== null) {
            return yield* new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "disconnect",
              tunnelId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          tunnel.connections = 0;
          tunnel.token = `${tunnel.token}-rotated`;
        }),
    };

    const dnsClient: ManagedEndpointProvider.ManagedEndpointDnsClient["Service"] = {
      listRecords: (hostname) =>
        Effect.gen(function* () {
          yield* checkDnsHook("dns.list", hostname);
          return Array.from(state.dnsRecords.values())
            .filter((record) => record.name === hostname)
            .map((record) => ({ id: record.id }));
        }),
      createRecord: (request) =>
        Effect.gen(function* () {
          yield* checkDnsHook("dns.create", request.name);
          const id = `dns-${String(nextDnsNum++).padStart(4, "0")}`;
          state.dnsRecords.set(id, {
            id,
            name: request.name,
            content: request.content,
            proxied: request.proxied,
          });
          return { id };
        }),
      updateRecord: (dnsRecordId, request) =>
        Effect.gen(function* () {
          yield* checkDnsHook("dns.update", dnsRecordId);
          const record = state.dnsRecords.get(dnsRecordId);
          if (!record) {
            return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "update-record",
              dnsRecordId,
              hostname: request.name,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          record.name = request.name;
          record.content = request.content;
          record.proxied = request.proxied;
          return record;
        }),
      deleteRecord: (dnsRecordId) =>
        Effect.gen(function* () {
          yield* checkDnsHook("dns.delete", dnsRecordId);
          if (!state.dnsRecords.delete(dnsRecordId)) {
            return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "delete-record",
              dnsRecordId,
              cause: { _tag: "NotFound", status: 404 },
            });
          }
          return {};
        }),
    };

    return Layer.merge(
      ManagedEndpointProvider.layerTunnelClient(tunnelClient),
      ManagedEndpointProvider.layerDnsClient(dnsClient),
    );
  };

  return {
    state,
    layer: Layer.unwrap(Effect.map(CloudflareApiPause.CloudflareApiPause, makeClients)),
  };
};

export interface FakeClerkUser {
  readonly userId: string;
  readonly sessionToken: string;
  readonly oauthToken: string;
  readonly primaryEmail: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
}

const makeFakeIdentityProvider = () => {
  const users = new Map<string, IdentityProvider.IdentityUserEmails>();
  const sessionTokens = new Map<string, { readonly sub?: string; readonly aud?: unknown }>();
  const oauthTokens = new Map<string, { readonly sub: string }>();

  const addUser = (
    userId: string,
    options?: {
      readonly email?: string | null;
      readonly verifiedEmails?: ReadonlyArray<string>;
      readonly sessionToken?: string;
      readonly oauthToken?: string;
      readonly audience?: unknown;
    },
  ): FakeClerkUser => {
    const primaryEmail = options?.email === undefined ? `${userId}@example.test` : options.email;
    const verifiedEmails = options?.verifiedEmails ?? (primaryEmail !== null ? [primaryEmail] : []);
    const sessionToken = options?.sessionToken ?? `clerk-session-${userId}`;
    const oauthToken = options?.oauthToken ?? `clerk-oauth-${userId}`;
    users.set(userId, { primaryEmail, verifiedEmails });
    sessionTokens.set(sessionToken, {
      sub: userId,
      aud: options?.audience === undefined ? TEST_CLERK_AUDIENCE : options.audience,
    });
    oauthTokens.set(oauthToken, { sub: userId });
    return { userId, sessionToken, oauthToken, primaryEmail, verifiedEmails };
  };

  const service = IdentityProvider.IdentityProvider.of({
    verifySessionToken: (token) => {
      const match = sessionTokens.get(token);
      return match
        ? Effect.succeed(match)
        : Effect.fail(
            new IdentityProvider.IdentityProviderError({
              operation: "verify_session_token",
              cause: new Error("Invalid session token"),
            }),
          );
    },
    verifyOAuthToken: (token) => {
      const match = oauthTokens.get(token);
      return match
        ? Effect.succeed(match)
        : Effect.fail(
            new IdentityProvider.IdentityProviderError({
              operation: "verify_oauth_token",
              cause: new Error("Invalid OAuth token"),
            }),
          );
    },
    getUserEmails: (userId) => {
      const user = users.get(userId);
      return user
        ? Effect.succeed(user)
        : Effect.fail(
            new IdentityProvider.IdentityProviderError({
              operation: "get_user",
              cause: new Error(`Unknown user '${userId}'`),
            }),
          );
    },
  });

  return {
    users,
    sessionTokens,
    oauthTokens,
    addUser,
    layer: Layer.succeed(IdentityProvider.IdentityProvider, service),
  };
};

export interface RecordedExternalRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
  readonly bodyBytes: Uint8Array;
}

const bodyBytesOf = (body: HttpClientRequest.HttpClientRequest["body"]): Uint8Array => {
  switch (body._tag) {
    case "Uint8Array":
      return body.body;
    case "Raw":
      if (body.body instanceof Uint8Array) return body.body;
      if (typeof body.body === "string") return new TextEncoder().encode(body.body);
      return new Uint8Array();
    default:
      return new Uint8Array();
  }
};

const makeFakeExternalHttp = (cloudMintPublicKey: string) => {
  const apnsRequests: Array<RecordedExternalRequest> = [];
  const fcmRequests: Array<RecordedExternalRequest> = [];
  const axiomRequests: Array<RecordedExternalRequest> = [];
  const t3ChatUnlinks: Array<string> = [];
  const t3ChatLinks = new Map<string, RelayT3ChatLink | null>();
  const hostResponders = new Map<
    string,
    (
      request: RecordedExternalRequest,
      rawRequest: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<Response>
  >();

  let customHandler:
    | ((
        request: RecordedExternalRequest,
        rawRequest: HttpClientRequest.HttpClientRequest,
      ) => Effect.Effect<Response | undefined> | undefined)
    | undefined;
  let apnsResponder:
    | ((request: RecordedExternalRequest) => Response | Effect.Effect<Response>)
    | undefined;
  let fcmResponder:
    | ((request: RecordedExternalRequest) => Response | Effect.Effect<Response>)
    | undefined;

  const registerHost = (
    hostname: string,
    host: TestHostIdentity,
    options?: {
      readonly descriptor?: Record<string, unknown>;
      readonly onHook?: (request: RecordedExternalRequest) => Response | Effect.Effect<Response>;
      readonly signWithHost?: TestHostIdentity;
      readonly overrideMintResponse?: Record<string, unknown>;
      readonly overrideHealthResponse?: Record<string, unknown>;
    },
  ) => {
    const signer = options?.signWithHost ?? host;
    hostResponders.set(hostname, (recorded) =>
      Effect.gen(function* () {
        const parsed = new URL(recorded.url);
        if (parsed.pathname.startsWith("/api/hooks/")) {
          const hookReply = options?.onHook?.(recorded);
          if (hookReply !== undefined) {
            return Effect.isEffect(hookReply) ? yield* hookReply : hookReply;
          }
          return jsonResponse({ ok: true });
        }
        const requestBody = decodeJsonOrText(recorded.bodyText || "{}") as {
          readonly proof?: string;
        };
        const proofToken = requestBody.proof ?? "";
        const nowDate = yield* DateTime.now;
        const now = Math.floor(nowDate.epochMilliseconds / 1_000);
        const descriptor = options?.descriptor ?? {
          environmentId: host.environmentId,
          label: "Story Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-story",
          capabilities: { repositoryIdentity: true },
        };
        if (parsed.pathname === "/api/t3-connect/health") {
          const verified = yield* verifyRelayJwt(HostRelayHealthClaims, {
            token: proofToken,
            publicKey: cloudMintPublicKey,
            typ: RELAY_HEALTH_REQUEST_TYP,
            issuer: TEST_RELAY_ISSUER,
            audience: `t3-env:${host.environmentId}`,
          }).pipe(Effect.provide(RelayRuntime.layerWebcrypto), Effect.result);
          if (Result.isFailure(verified)) {
            return jsonResponse({ error: "invalid_relay_jwt" }, 401);
          }
          const checkedAt = DateTime.formatIso(nowDate);
          const body = options?.overrideHealthResponse ?? {
            environmentId: host.environmentId,
            status: "online",
            descriptor,
            checkedAt,
            proof: yield* signer.signJwt(
              {
                iss: `t3-env:${host.environmentId}`,
                sub: host.environmentId,
                aud: TEST_RELAY_ISSUER,
                jti: NodeCrypto.randomUUID(),
                iat: now,
                exp: now + 60,
                environmentId: host.environmentId,
                requestNonce: verified.success.nonce,
                status: "online",
                descriptor,
                checkedAt,
              },
              { typ: RELAY_HEALTH_RESPONSE_TYP },
            ),
          };
          return jsonResponse(body);
        }
        if (parsed.pathname === "/api/t3-connect/mint-credential") {
          const verified = yield* verifyRelayJwt(HostRelayMintClaims, {
            token: proofToken,
            publicKey: cloudMintPublicKey,
            typ: RELAY_MINT_REQUEST_TYP,
            issuer: TEST_RELAY_ISSUER,
            audience: `t3-env:${host.environmentId}`,
          }).pipe(Effect.provide(RelayRuntime.layerWebcrypto), Effect.result);
          if (Result.isFailure(verified)) {
            return jsonResponse({ error: "invalid_relay_jwt" }, 401);
          }
          const credential = `boot-${NodeCrypto.randomUUID()}`;
          const expSeconds = now + 300;
          const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expSeconds * 1_000));
          const body = options?.overrideMintResponse ?? {
            credential,
            expiresAt,
            proof: yield* signer.signJwt(
              {
                iss: `t3-env:${host.environmentId}`,
                sub: host.environmentId,
                aud: TEST_RELAY_ISSUER,
                jti: NodeCrypto.randomUUID(),
                iat: now,
                exp: expSeconds,
                environmentId: host.environmentId,
                clientProofKeyThumbprint: verified.success.clientProofKeyThumbprint,
                requestNonce: verified.success.nonce,
                credential,
              },
              { typ: RELAY_MINT_RESPONSE_TYP },
            ),
          };
          return jsonResponse(body);
        }
        return new Response("Not Found", { status: 404 });
      }),
    );
  };

  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const bodyBytes = bodyBytesOf(request.body);
      const bodyText = new TextDecoder().decode(bodyBytes);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers[key.toLowerCase()] = value;
      }
      const recorded: RecordedExternalRequest = {
        method: request.method,
        url: request.url,
        headers,
        bodyText,
        bodyBytes,
      };

      const custom = customHandler?.(recorded, request);
      if (custom !== undefined) {
        const res = yield* custom;
        if (res !== undefined) return HttpClientResponse.fromWeb(request, res);
      }

      const parsed = new URL(request.url);
      if (
        parsed.hostname === "api.sandbox.push.apple.com" ||
        parsed.hostname === "api.push.apple.com"
      ) {
        apnsRequests.push(recorded);
        const reply = apnsResponder?.(recorded);
        const res =
          reply === undefined
            ? new Response("{}", { status: 200, headers: { "apns-id": NodeCrypto.randomUUID() } })
            : Effect.isEffect(reply)
              ? yield* reply
              : reply;
        return HttpClientResponse.fromWeb(request, res);
      }
      if (parsed.hostname === "oauth2.googleapis.com") {
        return HttpClientResponse.fromWeb(
          request,
          jsonResponse({ access_token: "test-fcm-access-token", expires_in: 3600 }),
        );
      }
      if (parsed.hostname === "fcm.googleapis.com") {
        fcmRequests.push(recorded);
        const reply = fcmResponder?.(recorded);
        const res =
          reply === undefined
            ? jsonResponse({ name: "projects/test/messages/1" })
            : Effect.isEffect(reply)
              ? yield* reply
              : reply;
        return HttpClientResponse.fromWeb(request, res);
      }
      if (parsed.hostname === "t3.chat") {
        const parsedBody = decodeJsonOrText(bodyText || "{}") as { readonly clerkUserId?: string };
        if (parsed.pathname === "/api/t3code/link") {
          const link = parsedBody.clerkUserId
            ? (t3ChatLinks.get(parsedBody.clerkUserId) ?? null)
            : null;
          return HttpClientResponse.fromWeb(request, jsonResponse({ link }));
        }
        if (parsed.pathname === "/api/t3code/unlink") {
          if (parsedBody.clerkUserId) t3ChatUnlinks.push(parsedBody.clerkUserId);
          return HttpClientResponse.fromWeb(request, jsonResponse({ ok: true }));
        }
      }
      if (parsed.hostname === "axiom.example.test") {
        axiomRequests.push(recorded);
        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
      }
      const hostHandler = hostResponders.get(parsed.hostname);
      if (hostHandler) {
        const res = yield* hostHandler(recorded, request);
        return HttpClientResponse.fromWeb(request, res);
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(`Unrouted fake HTTP request: ${request.method} ${request.url}`, {
          status: 502,
        }),
      );
    }),
  );

  return {
    client,
    layer: Layer.succeed(HttpClient.HttpClient, client),
    apnsRequests,
    fcmRequests,
    axiomRequests,
    t3ChatLinks,
    t3ChatUnlinks,
    hostResponders,
    registerHost,
    setHandler: (fn: typeof customHandler) => {
      customHandler = fn;
    },
    setApnsResponder: (fn: typeof apnsResponder) => {
      apnsResponder = fn;
    },
    setFcmResponder: (fn: typeof fcmResponder) => {
      fcmResponder = fn;
    },
  };
};

const makeRealSqliteHookInbox = (httpClient: HttpClient.HttpClient) => {
  const stores = new Map<string, Context.Context<SqlClient.SqlClient>>();
  const clearedEndpoints: Array<string> = [];
  const wokenEndpoints: Array<{ readonly endpointKey: string; readonly baseUrl: string }> = [];

  const getStore = (endpointKey: string) =>
    Effect.gen(function* () {
      const existing = stores.get(endpointKey);
      if (existing !== undefined) return existing;
      const built = yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" }));
      yield* HookInboxStore.migrate.pipe(Effect.provide(built));
      stores.set(endpointKey, built);
      return built;
    }).pipe(Effect.orDie);

  const deliver = (baseUrl: string, hook: HookInboxStore.HeldHook) =>
    sendUpstream(baseUrl, hook).pipe(
      Effect.result,
      Effect.map((result): HookInboxStore.DeliveryOutcome => {
        if (Result.isFailure(result) || Option.isNone(result.success)) return "unreachable";
        const status = result.success.value.status;
        if (UNREACHABLE_HOOK_STATUSES.has(status)) return "unreachable";
        if (BUSY_HOOK_STATUSES.has(status)) return "busy";
        return "delivered";
      }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const service = (scope: Scope.Scope) =>
    HookInbox.HookInbox.of({
      hold: ({ endpointKey, baseUrl, hook }) =>
        getStore(endpointKey).pipe(
          Effect.flatMap((store) =>
            HookInboxStore.hold(hook, baseUrl).pipe(Effect.provide(store), Effect.orDie),
          ),
          Effect.map((dueAt) => dueAt !== null),
          Effect.provideService(Scope.Scope, scope),
        ),
      wake: ({ endpointKey, baseUrl }) =>
        getStore(endpointKey).pipe(
          Effect.flatMap((store) =>
            HookInboxStore.wake(baseUrl).pipe(Effect.provide(store), Effect.orDie),
          ),
          Effect.tap(() => Effect.sync(() => void wokenEndpoints.push({ endpointKey, baseUrl }))),
          Effect.provideService(Scope.Scope, scope),
        ),
      clear: ({ endpointKey }) =>
        getStore(endpointKey).pipe(
          Effect.flatMap((store) => HookInboxStore.clear.pipe(Effect.provide(store), Effect.orDie)),
          Effect.tap(() => Effect.sync(() => void clearedEndpoints.push(endpointKey))),
          Effect.provideService(Scope.Scope, scope),
        ),
    });

  const drain = (endpointKey: string) =>
    Effect.gen(function* () {
      const store = stores.get(endpointKey);
      if (!store) return null;
      return yield* HookInboxStore.deliverDue(deliver).pipe(Effect.provide(store), Effect.orDie);
    });

  return {
    stores,
    clearedEndpoints,
    wokenEndpoints,
    drain,
    layer: Layer.effect(
      HookInbox.HookInbox,
      Effect.map(Effect.scope, (scope) => service(scope)),
    ),
  };
};

export interface RelayStoryOptions {
  readonly config?: Partial<RelayConfiguration.RelayConfiguration["Service"]>;
}

export const make = Effect.fn("RelayStory.make")(function* (options: RelayStoryOptions = {}) {
  EnvironmentCredentials.__resetCredentialCachesForTest();
  ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();

  const keys = getTestKeys();
  const config: RelayConfiguration.RelayConfiguration["Service"] = {
    relayIssuer: TEST_RELAY_ISSUER,
    apns: {
      teamId: "TESTTEAM12",
      keyId: "TESTKEY123",
      privateKey: Redacted.make(keys.apnsPrivateKey),
      bundleId: "com.t3tools.t3code.dev",
      environment: "sandbox",
    },
    fcmServiceAccount: Redacted.make(keys.fcmServiceAccountJson),
    apnsDeliveryJobSigningSecret: Redacted.make("apns-story-delivery-secret"),
    clerkSecretKey: Redacted.make("sk_test_story"),
    clerkPublishableKey: "pk_test_story",
    clerkJwtAudience: TEST_CLERK_AUDIENCE,
    clerkWebhookSigningSecret: Redacted.make(TEST_CLERK_WEBHOOK_SECRET),
    cloudMintPrivateKey: Redacted.make(keys.cloudMintPrivateKey),
    cloudMintPublicKey: keys.cloudMintPublicKey,
    managedEndpointBaseDomain: TEST_TUNNEL_DOMAIN,
    managedEndpointNamespace: TEST_NAMESPACE,
    managedEndpointCleanupMode: "enabled",
    legacyManagedEndpointCleanupMode: "off",
    t3Chat: {
      baseUrl: TEST_T3CHAT_BASE_URL,
      linkSecret: Redacted.make(TEST_T3CHAT_SECRET),
    },
    ...options.config,
  };

  const pglite = yield* makePgliteRelayDb;
  const clerk = makeFakeIdentityProvider();
  const cloudflare = makeFakeCloudflare();
  const http = makeFakeExternalHttp(config.cloudMintPublicKey);
  const hookInbox = makeRealSqliteHookInbox(http.client);

  const apnsJobs: Array<unknown> = [];
  const fcmJobs: Array<unknown> = [];
  const sentEmails: Array<AccountEmails.AccountEmailMessage> = [];
  let emailFailNext: Error | null = null;
  const sourceMaps = new Map<string, string>();
  const rateLimits = {
    allowHook: (_key: string) => true,
    allowEndpoint: (_key: string) => true,
    allowHostRequestCreate: (_key: string) => true,
    allowAgentActivityPublish: (_key: string) => true,
    allowMobileTelemetry: (_key: string) => true,
  };

  const layerAccountEmails = AccountEmails.layer({
    from: "noreply@mail.example.test",
    send: (message) =>
      Effect.suspend(() => {
        if (emailFailNext !== null) {
          const error = emailFailNext;
          emailFailNext = null;
          return Effect.fail(error);
        }
        sentEmails.push(message);
        return Effect.void;
      }),
  });

  const layerQueues = Layer.merge(
    Layer.succeed(
      ApnsDeliveryQueue.ApnsDeliveryQueueSender,
      ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
        send: (body) =>
          Effect.sync(() => {
            apnsJobs.push(body);
          }),
      }),
    ),
    Layer.succeed(
      FcmDeliveryQueueSender.FcmDeliveryQueueSender,
      FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
        send: (body) =>
          Effect.sync(() => {
            fcmJobs.push(body);
          }),
      }),
    ),
  );

  const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
    Layer.provideMerge(cloudflare.layer.pipe(Layer.provide(CloudflareApiPause.layer))),
    Layer.provideMerge(Layer.mergeAll(hookInbox.layer, layerAccountEmails, layerQueues)),
    Layer.provideMerge(clerk.layer),
    Layer.provideMerge(http.layer),
    Layer.provideMerge(pglite.layer),
    Layer.provideMerge(Layer.succeed(RelayConfiguration.RelayConfiguration, config)),
  );

  const layerMobileTelemetry = MobileTelemetry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          MobileTelemetry.MobileTelemetrySettings,
          MobileTelemetry.MobileTelemetrySettings.of({
            axiomToken: Redacted.make("axiom-story-token"),
            destinations: {
              traces: { url: "https://axiom.example.test/v1/traces", dataset: "mobile-traces" },
              logs: { url: "https://axiom.example.test/v1/logs", dataset: "mobile-logs" },
              metrics: { url: "https://axiom.example.test/v1/metrics", dataset: "mobile-metrics" },
            },
          }),
        ),
        Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
          allow: (key) => Effect.sync(() => rateLimits.allowMobileTelemetry(key)),
        }),
        MobileTelemetry.layerSourceMaps.pipe(
          Layer.provide(
            Layer.succeed(MobileTelemetry.SourceMapObjects, {
              get: (key) =>
                Effect.sync(() => {
                  const text = sourceMaps.get(key);
                  return text === undefined
                    ? undefined
                    : { size: Buffer.byteLength(text), text: Effect.succeed(text) };
                }),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(http.layer),
  );

  const layerRateLimiters = Layer.mergeAll(
    Layer.succeed(HostRequests.HostRequestRateLimiter, {
      allowCreate: (key) => Effect.sync(() => rateLimits.allowHostRequestCreate(key)),
    }),
    Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
      allow: (key) => Effect.sync(() => rateLimits.allowAgentActivityPublish(key)),
    }),
    Layer.succeed(HookForwarder.HookRateLimiter, {
      allowHook: (key) => Effect.sync(() => rateLimits.allowHook(key)),
      allowEndpoint: (key) => Effect.sync(() => rateLimits.allowEndpoint(key)),
    }),
  );

  const runtimeContext = yield* Layer.build(layerRuntime);
  const layerApp = RelayRuntime.layerRelayHttpApp.pipe(
    Layer.provide(Layer.mergeAll(layerRateLimiters, layerMobileTelemetry)),
    Layer.provide(Layer.succeedContext(runtimeContext)),
  );
  const httpEffect = yield* RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
    Effect.provide(NodeServices.layer),
  );
  const outerContext = Context.add(
    yield* Effect.context<never>(),
    HttpMiddleware.TracerDisabledWhen,
    () => true,
  );
  const webHandler = HttpEffect.toWebHandlerWith<
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >(outerContext)(Effect.provide(httpEffect, runtimeContext));

  const fetch = Effect.fn("RelayStory.fetch")(function* (pathOrUrl: string, init?: RequestInit) {
    const url = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${TEST_RELAY_ISSUER}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`;
    const headers = new Headers(init?.headers);
    if (!headers.has("host")) {
      headers.set("host", new URL(url).host);
    }
    return yield* Effect.promise(() => webHandler(new Request(url, { ...init, headers })));
  });

  const json = Effect.fn("RelayStory.json")(function* (pathOrUrl: string, init?: RequestInit) {
    const response = yield* fetch(pathOrUrl, init);
    const text = yield* Effect.promise(() => response.text());
    return {
      status: response.status,
      headers: response.headers,
      body: decodeJsonOrText(text),
      text,
    };
  });

  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, runtimeContext);

  const drainApnsQueue = Effect.fn("RelayStory.drainApnsQueue")(function* () {
    const batch = apnsJobs.splice(0, apnsJobs.length);
    if (batch.length === 0) return 0;
    const deliveries = Context.get(runtimeContext, ApnsDeliveries.ApnsDeliveries);
    yield* deliveries.processBatch(Stream.fromIterable(batch.map((body) => ({ body }))));
    return batch.length;
  });

  const drainFcmQueue = Effect.fn("RelayStory.drainFcmQueue")(function* () {
    const batch = fcmJobs.splice(0, fcmJobs.length);
    if (batch.length === 0) return { processed: 0, acked: 0, retried: 0 };
    let acked = 0;
    let retried = 0;
    const nowDate = DateTime.toDateUtc(yield* DateTime.now);
    const messages: Array<Cloudflare.Queues.Message<unknown>> = batch.map((body, idx) => ({
      id: `fcm-msg-${idx + 1}`,
      timestamp: nowDate,
      body,
      attempts: 1,
      ack: () => {
        acked++;
      },
      retry: () => {
        retried++;
      },
    }));
    yield* run(FcmDeliveryQueueConsumer.processBatch(Stream.fromIterable(messages)));
    return { processed: batch.length, acked, retried };
  });

  const runCron = Effect.fn("RelayStory.runCron")(function* () {
    yield* run(RelayRuntime.runRelayCronPrune);
    yield* run(RelayRuntime.runRelayCronAccountDeletions);
    yield* run(RelayRuntime.runRelayCronTunnelReaper);
    yield* run(RelayRuntime.runRelayCronIdleLiveActivities);
  });

  const linkEnvironment = Effect.fn("RelayStory.linkEnvironment")(function* (
    user: FakeClerkUser,
    host: TestHostIdentity,
    linkOptions?: {
      readonly label?: string;
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly endpoint?: {
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
      };
      readonly origin?: {
        readonly localHttpHost: string;
        readonly localHttpPort: number;
      };
      readonly registerResponder?: boolean;
    },
  ) {
    const notificationsEnabled = linkOptions?.notificationsEnabled ?? true;
    const liveActivitiesEnabled = linkOptions?.liveActivitiesEnabled ?? true;
    const managedTunnelsEnabled = linkOptions?.managedTunnelsEnabled ?? true;
    const scopes: Array<RelayEnvironmentLinkScope> = [];
    if (notificationsEnabled || liveActivitiesEnabled) scopes.push("agent_activity_notifications");
    if (managedTunnelsEnabled) scopes.push("managed_tunnels");

    const challengeRes = yield* json("/v1/client/environment-link-challenges", {
      method: "POST",
      headers: {
        authorization: `Bearer ${user.sessionToken}`,
        "content-type": "application/json",
      },
      body: encodeJsonBody({
        notificationsEnabled,
        liveActivitiesEnabled,
        managedTunnelsEnabled,
      }),
    });
    if (challengeRes.status !== 200) {
      return yield* Effect.die(
        `environment-link-challenges failed: ${challengeRes.status} ${challengeRes.text}`,
      );
    }
    const { challenge } = challengeRes.body as { readonly challenge: string };
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const origin = linkOptions?.origin ?? {
      localHttpHost: "127.0.0.1",
      localHttpPort: 3773,
    };
    const endpoint = linkOptions?.endpoint ?? {
      httpBaseUrl: `https://${host.environmentId}.${TEST_TUNNEL_DOMAIN}`,
      wsBaseUrl: `wss://${host.environmentId}.${TEST_TUNNEL_DOMAIN}`,
      providerKind: managedTunnelsEnabled ? ("cloudflare_tunnel" as const) : ("manual" as const),
    };
    const proof = yield* host.signJwt(
      {
        iss: `t3-env:${host.environmentId}`,
        sub: host.environmentId,
        aud: TEST_RELAY_ISSUER,
        iat: now,
        exp: now + 300,
        jti: NodeCrypto.randomUUID(),
        challenge,
        descriptor: {
          environmentId: host.environmentId,
          label: linkOptions?.label ?? "Test Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-story",
          capabilities: { repositoryIdentity: true },
        },
        environmentId: host.environmentId,
        environmentPublicKey: host.publicKeyPem,
        endpoint,
        origin,
        scopes,
      },
      { typ: RELAY_LINK_PROOF_TYP },
    );
    const linkRes = yield* json("/v1/client/environment-links", {
      method: "POST",
      headers: {
        authorization: `Bearer ${user.sessionToken}`,
        "content-type": "application/json",
      },
      body: encodeJsonBody({
        proof,
        notificationsEnabled,
        liveActivitiesEnabled,
        managedTunnelsEnabled,
      }),
    });
    if (linkRes.status !== 200) {
      return yield* Effect.die(`environment-links failed: ${linkRes.status} ${linkRes.text}`);
    }
    const linked = yield* decodeLinkResponse(linkRes.body).pipe(Effect.orDie);
    if (linkOptions?.registerResponder !== false) {
      http.registerHost(new URL(linked.endpoint.httpBaseUrl).hostname, host);
    }
    return linked;
  });

  const exchangeDpopToken = Effect.fn("RelayStory.exchangeDpopToken")(function* (
    user: FakeClerkUser,
    dpopKey: TestDpopKey,
    tokenOptions?: {
      readonly clientId?: RelayPublicClientId;
      readonly scope?: string;
    },
  ) {
    const clientId = tokenOptions?.clientId ?? RelayMobileClientId;
    const scope =
      tokenOptions?.scope ??
      (clientId === RelayMobileClientId
        ? `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope} ${RelayMobileRegistrationScope}`
        : `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`);
    const url = `${TEST_RELAY_ISSUER}/v1/client/dpop-token`;
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const proof = dpopKey.signProof({ method: "POST", url, iat });
    const form = new URLSearchParams({
      grant_type: RelayDpopTokenExchangeGrantType,
      subject_token: user.sessionToken,
      subject_token_type: RelayJwtSubjectTokenType,
      requested_token_type: RelayAccessTokenType,
      resource: TEST_RELAY_ISSUER,
      scope,
      client_id: clientId,
    });
    const res = yield* json("/v1/client/dpop-token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: proof,
      },
      body: form.toString(),
    });
    if (res.status !== 200) {
      return yield* Effect.die(`dpop-token failed: ${res.status} ${res.text}`);
    }
    return res.body as {
      readonly access_token: string;
      readonly token_type: "DPoP";
      readonly expires_in: number;
      readonly scope: string;
    };
  });

  const dpopJson = Effect.fn("RelayStory.dpopJson")(function* (
    dpopKey: TestDpopKey,
    accessToken: string,
    path: string,
    init?: Omit<RequestInit, "headers"> & { readonly headers?: Record<string, string> },
  ) {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = path.startsWith("http")
      ? path
      : `${TEST_RELAY_ISSUER}${path.startsWith("/") ? path : `/${path}`}`;
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const proof = dpopKey.signProof({ method, url, iat, accessToken });
    return yield* json(url, {
      ...init,
      method,
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: proof,
        ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init?.headers,
      },
    });
  });

  const signClerkWebhook = Effect.fn("RelayStory.signClerkWebhook")(function* (
    payload: Record<string, unknown>,
    timestampSeconds?: number,
  ) {
    const rawSecret = TEST_CLERK_WEBHOOK_SECRET.slice("whsec_".length);
    const secretBytes = Buffer.from(rawSecret, "base64");
    const svixId = `msg_${NodeCrypto.randomUUID()}`;
    const svixTimestamp = String(
      timestampSeconds ?? Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    );
    const body = encodeJsonBody(payload);
    const sig = NodeCrypto.createHmac("sha256", secretBytes)
      .update(`${svixId}.${svixTimestamp}.${body}`)
      .digest("base64");
    return {
      body,
      headers: {
        "content-type": "application/json",
        "svix-id": svixId,
        "svix-timestamp": svixTimestamp,
        "svix-signature": `v1,${sig}`,
      },
    };
  });

  return {
    config,
    db: pglite.db,
    pg: pglite.pg,
    clerk,
    cloudflare: cloudflare.state,
    http,
    hookInbox,
    queues: { apnsJobs, fcmJobs },
    emails: {
      sent: sentEmails,
      failNext: (error: Error) => {
        emailFailNext = error;
      },
    },
    sourceMaps,
    rateLimits,
    runtimeContext,
    fetch,
    json,
    run,
    runCron,
    drainApnsQueue,
    drainFcmQueue,
    drainHookInbox: hookInbox.drain,
    linkEnvironment,
    exchangeDpopToken,
    dpopJson,
    signClerkWebhook,
  };
});

export type RelayStory = Effect.Success<ReturnType<typeof make>>;
