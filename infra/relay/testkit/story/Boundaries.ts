// oxlint-disable effecttsgo/node-builtin-import -- Deterministic UUIDs for fake APNs/credential IDs.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RelayT3ChatLink } from "@t3tools/contracts/relay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { eq, isNull, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as AccountEmails from "../../src/accounts/AccountEmails.ts";
import * as ActivityAccountStore from "../../src/activity/ActivityAccountStore.ts";
import * as PermissionFeed from "../../src/activity/PermissionFeed.ts";
import * as AgentActivityPublisher from "../../src/agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "../../src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../../src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "../../src/agentActivity/ApnsProviderTokens.ts";
import * as FcmClient from "../../src/agentActivity/FcmClient.ts";
import * as FcmDeliveryQueueConsumer from "../../src/agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "../../src/agentActivity/FcmDeliveryQueueSender.ts";
import * as IdentityProvider from "../../src/auth/IdentityProvider.ts";
import * as RelayConfiguration from "../../src/Config.ts";
import * as CloudflareApiPause from "../../src/environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "../../src/environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../../src/environments/EnvironmentCredentials.ts";
import * as HostRequests from "../../src/environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "../../src/environments/ManagedEndpointReleaseQueue.ts";
import * as HookForwarder from "../../src/hooks/HookForwarder.ts";
import * as HookInbox from "../../src/hooks/HookInbox.ts";
import * as HookInboxStore from "../../src/hooks/HookInboxStore.ts";
import * as Upstream from "../../src/hooks/upstream.ts";
import * as CloudMintSigner from "../../src/auth/CloudMintSigner.ts";
import { refreshDeliveryProof } from "../../src/hooks/deliveryProof.ts";
import * as MobileTelemetry from "../../src/mobileTelemetry/MobileTelemetry.ts";
import type { LinkCopy } from "../../src/activity/accountCopy.ts";
import {
  relayActivityAccounts,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
} from "../../src/persistence/schema.ts";
import * as RelayRuntime from "../../src/runtime.ts";
import * as SharedCache from "../../src/SharedCache.ts";
import * as PGliteRelayDb from "../PGliteRelayDb.ts";
import { makeFakeActivityWorker } from "./ActivityWorker.ts";
import * as Crypto from "./Crypto.ts";

const UNREACHABLE_HOOK_STATUSES = new Set([502, 503, 504, Upstream.TUNNEL_OFFLINE_STATUS]);
const BUSY_HOOK_STATUSES = new Set([429, 500]);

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

export const decodeJsonOrText = (text: string): unknown => {
  if (text.length === 0) return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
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

/**
 * One Cloudflare tunnel operation that takes `delay` of clock time. A call counts as in flight from
 * its first step, before the shared pause read, so a driver can advance the clock only once every
 * call in flight is waiting on it.
 */
export interface SlowTunnelOp {
  readonly op: string;
  readonly delay: Duration.Input;
  inFlight: number;
  waiting: number;
  /** Receives a signal whenever a call starts waiting or finishes. */
  readonly changes: Queue.Queue<void>;
}

export interface FakeCloudflareState {
  readonly tunnels: Map<string, FakeCloudflareTunnel>;
  readonly dnsRecords: Map<string, FakeDnsRecord>;
  readonly calls: Array<{ readonly op: string; readonly target?: string }>;
  slowTunnelOp?: SlowTunnelOp | undefined;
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

const makeFakeCloudflare = (logBoundaryCall: (line: string) => void) => {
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
      Effect.suspend(() => {
        const slow = state.slowTunnelOp?.op === op ? state.slowTunnelOp : undefined;
        if (slow) slow.inFlight += 1;
        return Effect.gen(function* () {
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
          logBoundaryCall(`cloudflare ${op}${target ? ` ${target}` : ""}`);
          const custom = state.onTunnelOp?.(op, target);
          if (custom !== undefined) yield* custom;
          if (slow) {
            slow.waiting += 1;
            Queue.offerUnsafe(slow.changes, undefined);
            yield* Effect.sleep(slow.delay).pipe(
              Effect.ensuring(Effect.sync(() => (slow.waiting -= 1))),
            );
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!slow) return;
              slow.inFlight -= 1;
              Queue.offerUnsafe(slow.changes, undefined);
            }),
          ),
        );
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
        logBoundaryCall(`cloudflare ${op}${target ? ` ${target}` : ""}`);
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
          yield* checkTunnelHook("tunnel.create", request.name, "create");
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
          yield* checkTunnelHook("tunnel.putConfiguration", tunnelId, "put-configuration");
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
          yield* checkTunnelHook("tunnel.getConfiguration", tunnelId, "get-configuration");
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
          yield* checkTunnelHook("tunnel.getToken", tunnelId, "get-token");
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
          yield* checkTunnelHook("tunnel.delete", tunnelId, "delete");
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
          yield* checkTunnelHook("tunnel.disconnect", tunnelId, "disconnect");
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
          yield* checkDnsHook("dns.create", request.name, "create-record");
          const existing = Array.from(state.dnsRecords.values()).find(
            (record) => record.name === request.name,
          );
          if (existing !== undefined) {
            return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
              operation: "create-record",
              hostname: request.name,
              // The SDK knows the code for an identical record but not the one for another target.
              cause:
                existing.content === request.content
                  ? { _tag: "DnsRecordAlreadyExists", code: 81058, message: "Identical record." }
                  : { _tag: "BadRequest", message: "A record with that host already exists." },
            });
          }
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
          yield* checkDnsHook("dns.update", dnsRecordId, "update-record");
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
          yield* checkDnsHook("dns.delete", dnsRecordId, "delete-record");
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

export interface FakeIdentityUser {
  readonly userId: string;
  readonly sessionToken: string;
  readonly oauthToken: string;
  readonly primaryEmail: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
}

const makeFakeIdentityProvider = () => {
  const emailLookups: string[] = [];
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
  ): FakeIdentityUser => {
    const primaryEmail = options?.email === undefined ? `${userId}@example.test` : options.email;
    const verifiedEmails = options?.verifiedEmails ?? (primaryEmail !== null ? [primaryEmail] : []);
    const sessionToken = options?.sessionToken ?? `session-${userId}`;
    const oauthToken = options?.oauthToken ?? `oauth-${userId}`;
    users.set(userId, { primaryEmail, verifiedEmails });
    sessionTokens.set(sessionToken, {
      sub: userId,
      aud: options?.audience === undefined ? Crypto.TEST_CLERK_AUDIENCE : options.audience,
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
      emailLookups.push(userId);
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
    emailLookups,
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

export interface HostResponderOptions {
  readonly descriptor?: Record<string, unknown>;
  readonly onHook?: (request: RecordedExternalRequest) => Response | Effect.Effect<Response>;
  readonly signWithHost?: Crypto.TestHostIdentity;
  readonly overrideMintResponse?: Record<string, unknown>;
  readonly overrideHealthResponse?: Record<string, unknown>;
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

const makeFakeExternalHttp = (
  cloudMintPublicKey: string,
  logBoundaryCall: (line: string) => void,
) => {
  const apnsRequests: Array<RecordedExternalRequest> = [];
  const fcmRequests: Array<RecordedExternalRequest> = [];
  const axiomRequests: Array<RecordedExternalRequest> = [];
  const hostHookRequests = new Map<string, Array<RecordedExternalRequest>>();
  const t3ChatUnlinks: Array<string> = [];
  const t3ChatLinks = new Map<string, RelayT3ChatLink | null>();
  const hostResponders = new Map<
    string,
    (
      request: RecordedExternalRequest,
      rawRequest: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<Response>
  >();

  let apnsResponder:
    | ((request: RecordedExternalRequest) => Response | Effect.Effect<Response>)
    | undefined;
  let fcmResponder:
    | ((request: RecordedExternalRequest) => Response | Effect.Effect<Response>)
    | undefined;

  const registerHost = (
    hostname: string,
    host: Crypto.TestHostIdentity,
    options?: HostResponderOptions,
  ) => {
    const signer = options?.signWithHost ?? host;
    hostResponders.set(hostname, (recorded) =>
      Effect.gen(function* () {
        const parsed = new URL(recorded.url);
        if (parsed.pathname.startsWith("/api/hooks/")) {
          const bucket = hostHookRequests.get(hostname) ?? [];
          bucket.push(recorded);
          hostHookRequests.set(hostname, bucket);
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
            issuer: Crypto.TEST_RELAY_ISSUER,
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
                aud: Crypto.TEST_RELAY_ISSUER,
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
            issuer: Crypto.TEST_RELAY_ISSUER,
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
                aud: Crypto.TEST_RELAY_ISSUER,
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
      const parsed = new URL(request.url);
      if (
        parsed.hostname === "api.sandbox.push.apple.com" ||
        parsed.hostname === "api.push.apple.com"
      ) {
        logBoundaryCall(`apns ${request.method} ${parsed.hostname}${parsed.pathname}`);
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
        logBoundaryCall(`fcm ${request.method} ${parsed.pathname}`);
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
        logBoundaryCall(`t3chat ${request.method} ${parsed.pathname}`);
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
        logBoundaryCall(`axiom ${request.method} ${parsed.pathname}`);
        axiomRequests.push(recorded);
        return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
      }
      const hostHandler = hostResponders.get(parsed.hostname);
      if (hostHandler) {
        logBoundaryCall(`host ${request.method} ${parsed.hostname}${parsed.pathname}`);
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
    hostHookRequests,
    t3ChatLinks,
    t3ChatUnlinks,
    hostResponders,
    registerHost,
    setApnsResponder: (fn: typeof apnsResponder) => {
      apnsResponder = fn;
    },
    setFcmResponder: (fn: typeof fcmResponder) => {
      fcmResponder = fn;
    },
  };
};

const makeRealSqliteHookInbox = (
  httpClient: HttpClient.HttpClient,
  mint: CloudMintSigner.CloudMintSigner["Service"],
) => {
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

  // Re-signs like HookInboxObject, so stories see the proof a held delivery is sent with.
  const deliver = (baseUrl: string, hook: HookInboxStore.HeldHook) =>
    refreshDeliveryProof(mint, hook).pipe(
      Effect.flatMap((fresh) => Upstream.sendUpstream(baseUrl, fresh)),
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

export interface RelayContextOptions {
  readonly config?: Partial<RelayConfiguration.RelayConfiguration["Service"]>;
  readonly recordSpans?: boolean;
}

export const makeRelayTestContext = Effect.fn("RelayStory.makeContext")(function* (
  options: RelayContextOptions = {},
) {
  EnvironmentCredentials.__resetCredentialCachesForTest();
  HostRequests.__resetActiveRequestsForTest();
  ApnsProviderTokens.__resetApnsProviderTokenCacheForTest();
  FcmClient.__resetFcmAccessTokensForTest();

  const boundaryCalls: Array<string> = [];
  const logBoundaryCall = (line: string) => {
    boundaryCalls.push(line);
  };
  const spans: Array<Tracer.NativeSpan> = [];

  const keys = Crypto.getTestKeys();
  const rollout = { objectsPercent: 0 };
  const config: RelayConfiguration.RelayConfiguration["Service"] = {
    relayIssuer: Crypto.TEST_RELAY_ISSUER,
    apns: {
      teamId: "TESTTEAM12",
      keyId: "TESTKEY123",
      privateKey: Redacted.make(keys.apnsPrivateKey),
      bundleId: "com.t3tools.t3code.dev",
      environment: "sandbox",
    },
    fcmServiceAccount: Redacted.make(keys.fcmServiceAccountJson),
    apnsDeliveryJobSigningSecret: Redacted.make("apns-story-delivery-secret"),
    managedEndpointConnectorTokenKey: Redacted.make("connector-token-story-key"),
    clerkSecretKey: Redacted.make("sk_test_story"),
    clerkPublishableKey: "pk_test_story",
    clerkJwtAudience: Crypto.TEST_CLERK_AUDIENCE,
    clerkWebhookSigningSecret: Redacted.make(Crypto.TEST_CLERK_WEBHOOK_SECRET),
    cloudMintPrivateKey: Redacted.make(keys.cloudMintPrivateKey),
    cloudMintPublicKey: keys.cloudMintPublicKey,
    managedEndpointBaseDomain: Crypto.TEST_TUNNEL_DOMAIN,
    managedEndpointNamespace: Crypto.TEST_NAMESPACE,
    managedEndpointCleanupMode: "enabled",
    legacyManagedEndpointCleanupMode: "off",
    t3Chat: {
      baseUrl: Crypto.TEST_T3CHAT_BASE_URL,
      linkSecret: Redacted.make(Crypto.TEST_T3CHAT_SECRET),
    },
    activityShadowPercent: 100,
    get activityObjectsPercent() {
      return rollout.objectsPercent;
    },
    ...options.config,
  };

  const pglite = yield* PGliteRelayDb.makePgliteRelayDb;
  const identity = makeFakeIdentityProvider();
  const cloudflare = makeFakeCloudflare(logBoundaryCall);
  const http = makeFakeExternalHttp(config.cloudMintPublicKey, logBoundaryCall);
  const inboxMint = yield* CloudMintSigner.make(config).pipe(
    Effect.provide(
      Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto).pipe(
        Layer.provide(SecureRandom.layerWebCrypto),
      ),
    ),
  );
  const hookInbox = makeRealSqliteHookInbox(http.client, inboxMint);
  const activity = yield* makeFakeActivityWorker(
    { apns: config.apns, fcmServiceAccount: config.fcmServiceAccount },
    http.client,
  );

  const apnsJobs: Array<unknown> = [];
  const fcmJobs: Array<unknown> = [];
  const tunnelReleaseJobs: Array<{ readonly body: unknown; readonly attempts: number }> = [];
  const sentEmails: Array<AccountEmails.AccountEmailMessage> = [];
  let emailFailNext: Error | null = null;
  const sourceMaps = new Map<string, string>();
  const rateLimits = {
    allowHook: (_key: string) => true,
    allowEndpoint: (_key: string) => true,
    allowHostRequestCreate: (_key: string) => true,
    allowConnectProof: (_key: string) => true,
    allowAgentActivityPublish: (_key: string) => true,
    allowMobileTelemetry: (_key: string) => true,
  };

  const layerAccountEmails = AccountEmails.layer({
    from: "noreply@mail.example.test",
    send: (message) =>
      Effect.suspend(() => {
        logBoundaryCall(`email → ${message.to}`);
        if (emailFailNext !== null) {
          const error = emailFailNext;
          emailFailNext = null;
          return Effect.fail(error);
        }
        sentEmails.push(message);
        return Effect.void;
      }),
  });

  const layerQueues = Layer.mergeAll(
    Layer.succeed(
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
        sendBatch: (jobs) =>
          Effect.sync(() => {
            tunnelReleaseJobs.push(...jobs.map((body) => ({ body, attempts: 1 })));
          }),
      }),
    ),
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

  const sharedEntries = new Map<string, { readonly value: string; readonly expiresAt: number }>();
  const layerSharedCache = Layer.succeed(SharedCache.SharedCache, {
    get: Effect.fnUntraced(function* (key) {
      const entry = sharedEntries.get(key);
      return entry && entry.expiresAt > (yield* Clock.currentTimeMillis) ? entry.value : undefined;
    }),
    put: Effect.fnUntraced(function* (key, value, ttlSeconds) {
      const expiresAt = (yield* Clock.currentTimeMillis) + ttlSeconds * 1_000;
      sharedEntries.set(key, { value, expiresAt });
    }),
  });

  const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
    Layer.provideMerge(cloudflare.layer.pipe(Layer.provide(CloudflareApiPause.layer))),
    Layer.provideMerge(
      Layer.mergeAll(
        hookInbox.layer,
        activity.layer,
        layerAccountEmails,
        layerQueues,
        layerSharedCache,
      ),
    ),
    Layer.provideMerge(identity.layer),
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
    Layer.succeed(EnvironmentConnector.ConnectProofRateLimiter, {
      allow: (key) => Effect.sync(() => rateLimits.allowConnectProof(key)),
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
  let outerContext = Context.add(
    yield* Effect.context<never>(),
    HttpMiddleware.TracerDisabledWhen,
    () => true,
  );
  if (options.recordSpans) {
    const tracer = Tracer.make({
      span: (spanOptions) => {
        const span = new Tracer.NativeSpan(spanOptions);
        spans.push(span);
        return span;
      },
    });
    outerContext = Context.add(outerContext, Tracer.Tracer, tracer);
  }
  const webHandler = HttpEffect.toWebHandlerWith<
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >(outerContext)(Effect.provide(httpEffect, runtimeContext));

  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, runtimeContext);

  const activityFeed = { stopped: false };

  /** Copies every account that ever had a link to its activity object, as the feed would. */
  const copyAccounts = Effect.fn("RelayStory.copyAccounts")(function* () {
    yield* Effect.promise(() =>
      pglite.db
        .update(relayActivityAccounts)
        .set({ mode: "shadow", generation: sql`${relayActivityAccounts.generation} + 1` })
        .where(eq(relayActivityAccounts.mode, "off")),
    );
    yield* run(PermissionFeed.deliverRound(new Set()));
  }, Effect.orDie);

  /**
   * Activity objects must agree with Postgres after any story. A write to links or credentials that
   * forgets the outbox leaves an object with a permission that was taken away.
   */
  const verifyActivityCopies = Effect.fn("RelayStory.verifyActivityCopies")(function* () {
    yield* copyAccounts();
    const problems = activity.comparisons.flatMap(({ userId, comparison }) =>
      comparison.status === "compared" && comparison.differences.length > 0
        ? [`${userId} decided differently: ${comparison.differences.join(", ")}`]
        : [],
    );
    problems.push(
      ...activity.failedObservations.map((userId) => `${userId} could not observe a publish`),
    );
    const active = yield* Effect.promise(() =>
      pglite.db.select().from(relayEnvironmentLinks).where(isNull(relayEnvironmentLinks.revokedAt)),
    );
    const credentials = yield* Effect.promise(() =>
      pglite.db
        .select()
        .from(relayEnvironmentCredentials)
        .where(isNull(relayEnvironmentCredentials.revokedAt)),
    );
    const describe = (links: ReadonlyArray<LinkCopy>) =>
      links
        .map((link) =>
          [
            link.environmentId,
            link.environmentPublicKey,
            link.notificationsEnabled,
            link.liveActivitiesEnabled,
            ...link.credentials.map(({ id, hash }) => `${id}:${hash}`).toSorted(),
          ].join(" "),
        )
        .toSorted()
        .join("; ");
    // Also accounts without an object, or a first link that skipped the outbox would go unnoticed.
    // A link without a credential was written by the story itself.
    const hasCredential = new Set(credentials.map((row) => row.environmentId));
    const userIds = new Set([
      ...activity.accounts.names.keys(),
      ...active.flatMap((link) => (hasCredential.has(link.environmentId) ? [link.userId] : [])),
    ]);
    for (const userId of userIds) {
      if (activity.unreachable.has(userId)) continue;
      const copied = describe(yield* activity.accounts.run(userId, ActivityAccountStore.links));
      const expected = describe(
        active
          .filter((link) => link.userId === userId)
          .map((link) => ({
            ...link,
            leftOtherAccountAt: null,
            credentials: credentials
              .filter(
                ({ environmentId, environmentPublicKey }) =>
                  environmentId === link.environmentId &&
                  environmentPublicKey === link.environmentPublicKey,
              )
              .map((row) => ({ id: row.credentialId, hash: row.credentialHash })),
          })),
      );
      if (copied !== expected) {
        problems.push(`${userId} has [${expected}], its object has [${copied}]`);
      }
    }
    return problems;
  });

  const fetch = Effect.fn("RelayStory.fetch")(function* (pathOrUrl: string, init?: RequestInit) {
    // The feed runs every 10 seconds, so a request always follows a recent round.
    if (!activityFeed.stopped) yield* copyAccounts();
    const url = pathOrUrl.startsWith("http")
      ? pathOrUrl
      : `${Crypto.TEST_RELAY_ISSUER}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`;
    const headers = new Headers(init?.headers);
    if (!headers.has("host")) {
      headers.set("host", new URL(url).host);
    }
    const response = yield* Effect.promise(() =>
      webHandler(new Request(url, { ...init, headers })),
    );
    const text = yield* Effect.promise(() => response.text());
    if (!activityFeed.stopped) yield* copyAccounts();
    return {
      status: response.status,
      headers: response.headers,
      body: decodeJsonOrText(text),
      text,
    };
  });

  const drainApnsQueue = Effect.fn("RelayStory.drainApnsQueue")(function* () {
    const batch = apnsJobs.splice(0, apnsJobs.length);
    if (batch.length === 0) return { processed: 0, batch };
    const deliveries = Context.get(runtimeContext, ApnsDeliveries.ApnsDeliveries);
    yield* deliveries.processBatch(Stream.fromIterable(batch.map((body) => ({ body }))));
    return { processed: batch.length, batch };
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

  /** Runs queued tunnel releases through the real consumer; retried jobs go back until they run out. */
  const drainTunnelReleaseQueue = Effect.fn("RelayStory.drainTunnelReleaseQueue")(function* () {
    const batch = tunnelReleaseJobs.splice(0, tunnelReleaseJobs.length);
    let retried = 0;
    const nowDate = DateTime.toDateUtc(yield* DateTime.now);
    const messages: Array<Cloudflare.Queues.Message<unknown>> = batch.map(
      ({ body, attempts }, idx) => ({
        id: `tunnel-release-msg-${idx + 1}`,
        timestamp: nowDate,
        body,
        attempts,
        ack: () => {},
        retry: () => {
          if (attempts > ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES) return;
          retried++;
          tunnelReleaseJobs.push({ body, attempts: attempts + 1 });
        },
      }),
    );
    const result = yield* run(
      ManagedEndpointReleaseQueue.processBatch(Stream.fromIterable(messages)),
    );
    return { ...result, retried };
  });

  const runCron = Effect.fn("RelayStory.runCron")(function* () {
    yield* run(RelayRuntime.runRelayCronPrune);
    yield* run(RelayRuntime.runRelayCronAccountDeletions);
    yield* run(RelayRuntime.runRelayCronTunnelReaper);
    yield* drainTunnelReleaseQueue();
    yield* run(RelayRuntime.runRelayCronIdleLiveActivities);
  });

  return {
    config,
    db: pglite.db,
    pg: pglite.pg,
    identity,
    cloudflare: cloudflare.state,
    http,
    hookInbox,
    activity,
    activityFeed,
    rollout,
    queues: { apnsJobs, fcmJobs, tunnelReleaseJobs },
    emails: {
      sent: sentEmails,
      failNext: (error: Error) => {
        emailFailNext = error;
      },
    },
    sourceMaps,
    rateLimits,
    spans,
    boundaryCalls,
    runtimeContext,
    fetch,
    run,
    runCron,
    copyAccounts,
    verifyActivityCopies,
    drainApnsQueue,
    drainFcmQueue,
    drainTunnelReleaseQueue,
    drainHookInbox: hookInbox.drain,
  };
});

export type RelayTestContext = Effect.Success<ReturnType<typeof makeRelayTestContext>>;
