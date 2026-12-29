// oxlint-disable effecttsgo/node-builtin-import -- Test key generation (Ed25519/P-256/RSA) needs Node crypto.
import * as NodeCrypto from "node:crypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityState,
  RelayEnvironmentLinkScope,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  RELAY_ACTIVITY_PUBLISH_TYP,
  RELAY_HOST_REQUEST_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import * as RelayRuntime from "../../src/runtime.ts";

export const TEST_RELAY_ISSUER = "https://relay.example.test";
export const TEST_CLERK_AUDIENCE = "t3-code-relay";
export const TEST_TUNNEL_DOMAIN = "tunnels.example.test";
export const TEST_NAMESPACE = "dev-test";
export const TEST_T3CHAT_BASE_URL = "https://t3.chat";
export const TEST_T3CHAT_SECRET = "t3chat-test-shared-secret";
export const TEST_CLERK_WEBHOOK_SECRET = `whsec_${Buffer.from("relay-test-clerk-webhook-secret").toString("base64")}`;

export interface CachedTestKeys {
  readonly cloudMintPrivateKey: string;
  readonly cloudMintPublicKey: string;
  readonly apnsPrivateKey: string;
  readonly fcmServiceAccountJson: string;
}

let cachedKeys: CachedTestKeys | undefined;

export const getTestKeys = (): CachedTestKeys => {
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

export const randomJti = () => NodeCrypto.randomUUID();

export const tamperJwtPayload = (jwt: string, patch: Record<string, unknown>) => {
  const parts = jwt.split(".");
  const parsed = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  const tamperedPayload = Buffer.from(JSON.stringify({ ...parsed, ...patch })).toString(
    "base64url",
  );
  return `${parts[0]}.${tamperedPayload}.${parts[2]}`;
};

export const signLinkProof = (input: {
  readonly host: TestHostIdentity;
  readonly signer?: TestHostIdentity;
  readonly challenge: string;
  readonly nowSeconds: number;
  readonly jti?: string;
  readonly label?: string;
  readonly notificationsEnabled?: boolean;
  readonly liveActivitiesEnabled?: boolean;
  readonly managedTunnelsEnabled?: boolean;
  readonly directAccessEnabled?: boolean;
  readonly origin?: RelayManagedEndpointOrigin;
  readonly endpoint?: {
    readonly httpBaseUrl: string;
    readonly wsBaseUrl: string;
    readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
  };
}) => {
  const notificationsEnabled = input.notificationsEnabled ?? true;
  const liveActivitiesEnabled = input.liveActivitiesEnabled ?? true;
  const managedTunnelsEnabled = input.managedTunnelsEnabled ?? true;
  const scopes: Array<RelayEnvironmentLinkScope> = [];
  if (notificationsEnabled || liveActivitiesEnabled) scopes.push("agent_activity_notifications");
  if (managedTunnelsEnabled) scopes.push("managed_tunnels");
  if (input.directAccessEnabled) scopes.push("direct_access");
  const signer = input.signer ?? input.host;
  return signer.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: input.jti ?? NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      challenge: input.challenge,
      descriptor: {
        environmentId: input.host.environmentId,
        label: input.label ?? "Story Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-story",
        capabilities: { repositoryIdentity: true },
      },
      environmentId: input.host.environmentId,
      environmentPublicKey: input.host.publicKeyPem,
      endpoint: input.endpoint ?? {
        httpBaseUrl: managedTunnelsEnabled
          ? `https://${input.host.environmentId}.${TEST_TUNNEL_DOMAIN}`
          : "http://127.0.0.1:3773",
        wsBaseUrl: managedTunnelsEnabled
          ? `wss://${input.host.environmentId}.${TEST_TUNNEL_DOMAIN}`
          : "ws://127.0.0.1:3773",
        providerKind: managedTunnelsEnabled ? "cloudflare_tunnel" : "manual",
      },
      origin: input.origin ?? { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      scopes,
    },
    { typ: RELAY_LINK_PROOF_TYP },
  );
};

export const signHostCreateProof = (input: {
  readonly host: TestHostIdentity;
  readonly nowSeconds: number;
  readonly address: string;
  readonly hostName?: string;
  readonly managedTunnelsEnabled?: boolean;
}) =>
  input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      environmentId: input.host.environmentId,
      environmentPublicKey: input.host.publicKeyPem,
      action: "create",
      address: input.address,
      managedTunnelsEnabled: input.managedTunnelsEnabled ?? true,
      reported: {
        hostName: input.hostName ?? "build-box",
        platform: "linux",
        arch: "x64",
        version: "1.0.0",
      },
    },
    { typ: RELAY_HOST_REQUEST_TYP },
  );

export const signHostActionProof = (input: {
  readonly host: TestHostIdentity;
  readonly signer?: TestHostIdentity;
  readonly requestId: string;
  readonly action: "poll" | "cancel";
  readonly nowSeconds: number;
}) =>
  (input.signer ?? input.host).signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      environmentId: input.host.environmentId,
      environmentPublicKey: input.host.publicKeyPem,
      action: input.action,
      requestId: input.requestId,
    },
    { typ: RELAY_HOST_REQUEST_TYP },
  );

export const signMintResponse = Effect.fnUntraced(function* (input: {
  readonly host: TestHostIdentity;
  readonly signer?: TestHostIdentity;
  readonly nowSeconds: number;
  readonly clientProofKeyThumbprint: string;
  readonly requestNonce: string;
  readonly relayIssuer?: string;
}) {
  const credential = `boot-${NodeCrypto.randomUUID()}`;
  const exp = input.nowSeconds + 300;
  return {
    credential,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(exp * 1_000)),
    proof: yield* (input.signer ?? input.host).signJwt(
      {
        iss: `t3-env:${input.host.environmentId}`,
        sub: input.host.environmentId,
        aud: input.relayIssuer ?? TEST_RELAY_ISSUER,
        jti: NodeCrypto.randomUUID(),
        iat: input.nowSeconds,
        exp,
        environmentId: input.host.environmentId,
        clientProofKeyThumbprint: input.clientProofKeyThumbprint,
        requestNonce: input.requestNonce,
        credential,
      },
      { typ: RELAY_MINT_RESPONSE_TYP },
    ),
  };
});

export const signRecoveryProof = (input: {
  readonly host: TestHostIdentity;
  readonly cloudUserId: string;
  readonly nowSeconds: number;
  readonly action: "register" | "recover";
  readonly tunnelId?: string;
  readonly origin: RelayManagedEndpointOrigin;
  readonly relayIssuer?: string;
  readonly dnsMissing?: boolean;
}) =>
  input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: input.relayIssuer ?? TEST_RELAY_ISSUER,
      jti: NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 300,
      environmentId: input.host.environmentId,
      cloudUserId: input.cloudUserId,
      action: input.action,
      ...(input.dnsMissing === undefined ? {} : { dnsMissing: input.dnsMissing }),
      ...(input.tunnelId === undefined ? {} : { tunnelId: input.tunnelId }),
      origin: input.origin,
    },
    { typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP },
  );

export const makeActivityState = (
  environmentId: EnvironmentId,
  threadId: string,
  overrides: Partial<RelayAgentActivityState> = {},
): RelayAgentActivityState => ({
  environmentId,
  threadId: ThreadId.make(threadId),
  projectTitle: "T3 Code",
  threadTitle: "Ship feature",
  phase: "running",
  headline: "Running tests",
  modelTitle: "Claude",
  updatedAt: "2026-07-01T12:00:00.000Z",
  deepLink: `/threads/${threadId}`,
  ...overrides,
});

export const signActivityPublishProof = (input: {
  readonly host: TestHostIdentity;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly nowSeconds: number;
  readonly jti?: string;
}) =>
  input.host.signJwt(
    {
      iss: `t3-env:${input.host.environmentId}`,
      sub: input.host.environmentId,
      aud: TEST_RELAY_ISSUER,
      jti: input.jti ?? NodeCrypto.randomUUID(),
      iat: input.nowSeconds,
      exp: input.nowSeconds + 120,
      environmentId: input.host.environmentId,
      threadId: input.threadId,
      state: input.state,
    },
    { typ: RELAY_ACTIVITY_PUBLISH_TYP },
  );

export const signClerkWebhook = (
  payload: Record<string, unknown>,
  timestampSeconds: number,
  options?: { readonly invalidSignature?: boolean },
) => {
  const rawSecret = TEST_CLERK_WEBHOOK_SECRET.slice("whsec_".length);
  const secretBytes = Buffer.from(rawSecret, "base64");
  const svixId = `msg_${NodeCrypto.randomUUID()}`;
  const svixTimestamp = String(timestampSeconds);
  const body = JSON.stringify(payload);
  const sig = options?.invalidSignature
    ? "invalid"
    : NodeCrypto.createHmac("sha256", secretBytes)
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
};

export const verifyHmacSha256Base64Url = (secret: string, payload: string, signatureB64: string) =>
  Effect.promise(async () => {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify(
      "HMAC",
      key,
      Buffer.from(signatureB64, "base64url"),
      encoder.encode(payload),
    );
  });

export const decodeBase64UrlJson = (segment: string): unknown =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
