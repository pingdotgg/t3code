// oxlint-disable effecttsgo/node-builtin-import -- Live E2E generates real Ed25519/P-256 keys for end-to-end verification.
// oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy Test.make deploy/destroy use framework-typed any error channels.
// oxlint-disable effecttsgo/layer-merge-all-with-dependencies -- Alchemy provider helpers expose framework-owned any requirements.
import * as NodeCrypto from "node:crypto";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentLinkResponse,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileClientId,
} from "@t3tools/contracts/relay";
import { RELAY_LINK_PROOF_TYP } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import RelayStack from "../alchemy.run.ts";
import * as ClerkHttpClient from "../src/auth/ClerkHttpClient.ts";
import * as PreviewTunnelSweep from "../src/previewTunnelSweep.ts";
import * as Crypto from "../testkit/story/Crypto.ts";

const decodeLinkResponse = Schema.decodeUnknownEffect(RelayEnvironmentLinkResponse);
const encodeBody = (body: unknown) => JSON.stringify(body);
const decodeJson = (text: string): unknown => (text.length === 0 ? "" : JSON.parse(text));
// A brand-new custom domain answers with an HTML page until Cloudflare finishes provisioning it.
const isJson = (text: string) => Option.isSome(Option.liftThrowable(JSON.parse)(text));
// The same for every run, so a tunnel an earlier run left behind is this run's to release and never
// counts against the test account's tunnel limit. Deploys have their own, so a local run can't
// unlink it.
const LIVE_ENVIRONMENT_ID = EnvironmentId.make(
  process.env.GITHUB_ACTIONS === "true" ? "env-live-e2e" : "env-live-e2e-local",
);

class RelayHealthNotReadyError extends Schema.TaggedError<RelayHealthNotReadyError>()(
  "RelayHealthNotReadyError",
  { status: Schema.Number, body: Schema.String },
) {
  override get message(): string {
    return `Relay /health not ready yet (HTTP ${this.status}): ${this.body}`;
  }
}

const LIVE_URL = process.env.RELAY_LIVE_URL?.trim();
const LIVE_DEPLOY = process.env.RELAY_LIVE_DEPLOY === "1";
const ENABLED = Boolean(LIVE_URL) || LIVE_DEPLOY;
const LIVE_STAGE = (process.env.ALCHEMY_STAGE ?? process.env.STAGE ?? "").trim().toLowerCase();

const assertNonProdStage = () => {
  if (LIVE_STAGE === "prod" || LIVE_STAGE === "production") {
    throw new Error(`Refusing to run live E2E against production stage '${LIVE_STAGE}'.`);
  }
};

const assertNonProdTarget = (baseUrl: string) => {
  assertNonProdStage();
  const hostname = new URL(baseUrl).hostname.toLowerCase();
  if (
    hostname === "relay.t3.codes" ||
    hostname === "relay.t3.gg" ||
    hostname.startsWith("relay.")
  ) {
    throw new Error(
      `Refusing to run live E2E against production-looking host '${hostname}'. Target a personal or preview stage instead.`,
    );
  }
};

interface LiveClerkSession {
  readonly token: string;
  readonly cleanup: Effect.Effect<void>;
}

const optionalTrimmed = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.map((value) => value.trim())),
    Effect.map(Option.filter((value) => value.length > 0)),
    Effect.orDie,
  );

const clerkFrontendApiUrl = (publishableKey: string): string | null => {
  const match = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/u.exec(publishableKey.trim());
  if (!match?.[1]) return null;
  const decoded = Buffer.from(match[1], "base64").toString("utf8").replace(/\$$/u, "").trim();
  return decoded.length > 0 ? `https://${decoded}` : null;
};

const makeClerkApi = Effect.gen(function* () {
  const clerk = yield* ClerkHttpClient.ClerkHttpClient;
  const post = <A>(path: string, body: unknown, schema: Schema.Codec<A, unknown>) =>
    HttpClientRequest.post(path).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.flatMap(clerk.execute),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.orDie,
    );
  const WithId = Schema.Struct({ id: Schema.String });

  return {
    createUser: (email: string) =>
      post("/v1/users", { email_address: [email], skip_password_requirement: true }, WithId),
    deleteUser: (userId: string) => clerk.del(`/v1/users/${userId}`).pipe(Effect.ignore),
    createSignInToken: (userId: string) =>
      post(
        "/v1/sign_in_tokens",
        { user_id: userId, expires_in_seconds: 60 },
        Schema.Struct({ token: Schema.String }),
      ),
    createSession: (userId: string) => post("/v1/sessions", { user_id: userId }, WithId),
    revokeSession: (sessionId: string) =>
      post(`/v1/sessions/${sessionId}/revoke`, {}, Schema.Unknown).pipe(Effect.ignoreCause),
    getToken: (sessionId: string, template: Option.Option<string>) =>
      post(
        `/v1/sessions/${sessionId}/tokens${Option.match(template, { onNone: () => "", onSome: (name) => `/${name}` })}`,
        {},
        Schema.Struct({ jwt: Schema.String }),
      ),
  };
});

const acquireLiveClerkSession = Effect.fn("LiveStage.acquireLiveClerkSession")(function* () {
  const prebuiltToken = yield* optionalTrimmed("RELAY_LIVE_CLERK_TOKEN");
  if (Option.isSome(prebuiltToken)) {
    return { token: prebuiltToken.value, cleanup: Effect.void } satisfies LiveClerkSession;
  }

  const secretKey = yield* Config.option(Config.Redacted("CLERK_SECRET_KEY")).pipe(Effect.orDie);
  if (Option.isNone(secretKey) || Redacted.value(secretKey.value).trim().length === 0) {
    return yield* Effect.die(
      "Live E2E requires either RELAY_LIVE_CLERK_TOKEN or CLERK_SECRET_KEY in the environment.",
    );
  }
  const rawSecretKey = Redacted.value(secretKey.value).trim();
  const isLiveClerk = rawSecretKey.startsWith("sk_live_");
  const clerk = yield* makeClerkApi.pipe(
    Effect.provideServiceEffect(
      ClerkHttpClient.ClerkHttpClient,
      ClerkHttpClient.make(Redacted.make(rawSecretKey)),
    ),
  );
  const existingUserId = yield* optionalTrimmed("RELAY_LIVE_CLERK_USER_ID");
  const template = yield* optionalTrimmed("RELAY_LIVE_CLERK_JWT_TEMPLATE");
  const resolvedTemplate = Option.isSome(template)
    ? template
    : yield* optionalTrimmed("CLERK_JWT_TEMPLATE");

  let userId = Option.getOrUndefined(existingUserId);
  let createdEphemeralUser = false;
  if (!userId) {
    if (isLiveClerk) {
      return yield* Effect.die(
        "Refusing to create/delete ephemeral users in a live Clerk instance (sk_live_*). Set RELAY_LIVE_CLERK_USER_ID to a dedicated test user (or pass RELAY_LIVE_CLERK_TOKEN).",
      );
    }
    const suffix = NodeCrypto.randomBytes(6).toString("hex");
    const created = yield* clerk.createUser(`relay-e2e-${suffix}@example.com`);
    userId = created.id;
    createdEphemeralUser = true;
  }

  // Clerk's Backend API `sessions.createSession` only works on development instances (sk_test_*).
  // On production instances (sk_live_*), mint a single-use sign-in token and exchange it via
  // Clerk's Frontend API `ticket` strategy to open a real session, then revoke it in cleanup.
  let sessionId: string;
  if (isLiveClerk) {
    const publishableKey = yield* optionalTrimmed("CLERK_PUBLISHABLE_KEY");
    const fapiBaseUrl = Option.isSome(publishableKey)
      ? clerkFrontendApiUrl(publishableKey.value)
      : null;
    if (!fapiBaseUrl) {
      return yield* Effect.die(
        "Live Clerk authentication (sk_live_*) requires CLERK_PUBLISHABLE_KEY to exchange a sign-in ticket.",
      );
    }
    const signInToken = yield* clerk.createSignInToken(userId);
    const ticketRes = yield* sendJson(`${fapiBaseUrl}/v1/client/sign_ins?_is_native=true`, {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: new URLSearchParams({
        strategy: "ticket",
        ticket: signInToken.token,
      }).toString(),
    });
    if (ticketRes.status !== 200) {
      return yield* Effect.die(
        `Clerk ticket sign-in failed (HTTP ${ticketRes.status}): ${ticketRes.text}`,
      );
    }
    const payload = ticketRes.body as {
      readonly response?: { readonly created_session_id?: string | null };
      readonly created_session_id?: string | null;
      readonly client?: { readonly sessions?: ReadonlyArray<{ readonly id: string }> };
    };
    const createdSessionId =
      payload.response?.created_session_id ??
      payload.created_session_id ??
      payload.client?.sessions?.[0]?.id;
    if (!createdSessionId) {
      return yield* Effect.die(`Clerk ticket sign-in returned no session ID: ${ticketRes.text}`);
    }
    sessionId = createdSessionId;
  } else {
    const session = yield* clerk.createSession(userId);
    sessionId = session.id;
  }

  const tokenResult = yield* clerk.getToken(sessionId, resolvedTemplate);

  const cleanup = clerk
    .revokeSession(sessionId)
    .pipe(Effect.andThen(createdEphemeralUser ? clerk.deleteUser(userId) : Effect.void));

  return { token: tokenResult.jwt, cleanup } satisfies LiveClerkSession;
});

const send = Effect.fn("LiveStage.send")(function* (
  url: string,
  options?: {
    readonly method?: "GET" | "POST" | "PUT" | "DELETE";
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly contentType?: string;
  },
) {
  const client = yield* HttpClient.HttpClient;
  let request = HttpClientRequest.make(options?.method ?? "GET")(url);
  if (options?.headers) {
    request = HttpClientRequest.setHeaders(request, options.headers);
  }
  if (options?.body !== undefined) {
    request = HttpClientRequest.bodyText(
      request,
      options.body,
      options.contentType ?? "application/json",
    );
  }
  const response = yield* client.execute(request);
  const text = yield* response.text;
  return { status: response.status, headers: response.headers, text };
});

const sendJson = Effect.fn("LiveStage.sendJson")(function* (
  url: string,
  options?: Parameters<typeof send>[1],
) {
  const res = yield* send(url, options);
  return { ...res, body: decodeJson(res.text) };
});

const runLiveRelayE2e = Effect.fn("LiveStage.runLiveRelayE2e")(function* (rawBaseUrl: string) {
  const baseUrl = rawBaseUrl.replace(/\/+$/u, "");
  assertNonProdTarget(baseUrl);

  // 1. Health & OAuth discovery prove Worker + Hyperdrive + PlanetScale are live.
  // Retry briefly so brand-new preview/staging custom domains finish DNS + TLS propagation.
  const health = yield* send(`${baseUrl}/health`).pipe(
    Effect.filterOrFail(
      (res) => res.status === 200 && isJson(res.text),
      (res) => new RelayHealthNotReadyError({ status: res.status, body: res.text }),
    ),
    Effect.retry({
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Waiting on external Cloudflare DNS + TLS propagation right after deploy.
      schedule: Schedule.spaced("2 seconds"),
      times: 15,
    }),
  );
  expect(health.status).toBe(200);
  expect(decodeJson(health.text)).toEqual({ ok: true, service: "relay" });

  const discovery = yield* sendJson(`${baseUrl}/.well-known/oauth-authorization-server`);
  expect(discovery.status).toBe(200);
  expect(discovery.body).toMatchObject({ issuer: baseUrl });

  const openapi = yield* sendJson(`${baseUrl}/openapi.json`);
  expect(openapi.status).toBe(200);

  // 2. Real Clerk auth rejects invalid bearer tokens and accepts a real session JWT.
  const unauth = yield* sendJson(`${baseUrl}/v1/environments`);
  expect(unauth.status).toBe(401);
  const badBearer = yield* sendJson(`${baseUrl}/v1/environments`, {
    headers: { authorization: "Bearer not-a-real-clerk-jwt" },
  });
  expect(badBearer.status).toBe(401);

  const clerkSession = yield* acquireLiveClerkSession();
  const host = Crypto.makeTestHost(LIVE_ENVIRONMENT_ID);
  const unlink = sendJson(`${baseUrl}/v1/client/environment-links/${host.environmentId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${clerkSession.token}` },
  });
  // Unlinking also releases the tunnel of a link that timed out. If this fails, the next run retries.
  const releaseLeftovers = unlink.pipe(
    Effect.flatMap((res) =>
      res.status === 200
        ? Effect.void
        : Effect.logWarning(`Could not release the test tunnel (HTTP ${res.status}): ${res.text}`),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Could not release the test tunnel", cause)),
  );

  yield* Effect.gen(function* () {
    yield* releaseLeftovers;
    const initialEnvs = yield* sendJson(`${baseUrl}/v1/environments`, {
      headers: { authorization: `Bearer ${clerkSession.token}` },
    });
    expect(initialEnvs.status).toBe(200);

    // 3. Challenge + Ed25519 link proof provisions a real Cloudflare Tunnel and DNS CNAME.
    const challengeRes = yield* sendJson(`${baseUrl}/v1/client/environment-link-challenges`, {
      method: "POST",
      headers: { authorization: `Bearer ${clerkSession.token}` },
      body: encodeBody({
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: true,
      }),
    });
    expect(challengeRes.status).toBe(200);
    const { challenge } = challengeRes.body as { readonly challenge: string };

    const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const proof = yield* host.signJwt(
      {
        iss: `t3-env:${host.environmentId}`,
        sub: host.environmentId,
        aud: baseUrl,
        jti: NodeCrypto.randomUUID(),
        iat: nowSeconds,
        exp: nowSeconds + 300,
        challenge,
        descriptor: {
          environmentId: host.environmentId,
          label: "Live E2E Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-e2e",
          capabilities: { repositoryIdentity: true },
        },
        environmentId: host.environmentId,
        environmentPublicKey: host.publicKeyPem,
        endpoint: {
          httpBaseUrl: `${baseUrl}/placeholder`,
          wsBaseUrl: `${baseUrl.replace(/^https:/u, "wss:")}/placeholder`,
          providerKind: "cloudflare_tunnel",
        },
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        scopes: ["managed_tunnels"],
      },
      { typ: RELAY_LINK_PROOF_TYP },
    );

    const linkRes = yield* sendJson(`${baseUrl}/v1/client/environment-links`, {
      method: "POST",
      headers: { authorization: `Bearer ${clerkSession.token}` },
      body: encodeBody({
        proof,
        notificationsEnabled: false,
        liveActivitiesEnabled: false,
        managedTunnelsEnabled: true,
      }),
    });
    expect(linkRes.status).toBe(200);
    const linked = yield* decodeLinkResponse(linkRes.body);
    expect(linked.endpoint.providerKind).toBe("cloudflare_tunnel");
    expect(linked.endpointRuntime?.tunnelId).toBeDefined();

    // 4. Linked environment appears in /v1/environments.
    const listed = yield* sendJson(`${baseUrl}/v1/environments`, {
      headers: { authorization: `Bearer ${clerkSession.token}` },
    });
    expect(listed.status).toBe(200);
    expect(
      (
        listed.body as { readonly environments: ReadonlyArray<{ readonly environmentId: string }> }
      ).environments.some((env) => env.environmentId === host.environmentId),
    ).toBe(true);

    // 5. Real ES256 DPoP token exchange + replay rejection + DPoP status check.
    const dpopKey = Crypto.makeTestDpopKey();
    const tokenUrl = `${baseUrl}/v1/client/dpop-token`;
    const exchangeProof = dpopKey.signProof({
      method: "POST",
      url: tokenUrl,
      iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    });
    const form = new URLSearchParams({
      grant_type: RelayDpopTokenExchangeGrantType,
      subject_token: clerkSession.token,
      subject_token_type: RelayJwtSubjectTokenType,
      requested_token_type: RelayAccessTokenType,
      resource: baseUrl,
      scope: `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`,
      client_id: RelayMobileClientId,
    });
    const exchanged = yield* sendJson(tokenUrl, {
      method: "POST",
      headers: { dpop: exchangeProof },
      body: form.toString(),
      contentType: "application/x-www-form-urlencoded",
    });
    expect(exchanged.status).toBe(200);
    const { access_token: accessToken } = exchanged.body as { readonly access_token: string };

    // Exact DPoP proof replay is rejected by live PlanetScale Postgres.
    const replayed = yield* sendJson(tokenUrl, {
      method: "POST",
      headers: { dpop: exchangeProof },
      body: form.toString(),
      contentType: "application/x-www-form-urlencoded",
    });
    expect(replayed.status).toBe(401);

    // Status call over DPoP reaches Cloudflare edge and reports offline (no cloudflared attached).
    const statusUrl = `${baseUrl}/v1/environments/${host.environmentId}/status`;
    const statusRes = yield* sendJson(statusUrl, {
      method: "POST",
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: dpopKey.signProof({
          method: "POST",
          url: statusUrl,
          iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
          accessToken,
        }),
      },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      environmentId: host.environmentId,
      status: "offline",
    });

    // 6. The machine goes on without its tunnel, a device signs in directly, and turning the tunnel
    // on again makes a real one at the same address.
    const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
    const asHost = (path: string, body: unknown) =>
      sendJson(`${baseUrl}/v1/environments/${host.environmentId}/${path}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${linked.environmentCredential}` },
        body: encodeBody(body),
      });
    const setTunnel = Effect.fnUntraced(function* (enabled: boolean) {
      const proof = yield* Crypto.signRecoveryProof({
        host,
        cloudUserId: linked.cloudUserId,
        nowSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
        action: "recover",
        origin,
        relayIssuer: baseUrl,
      });
      return yield* asHost("tunnel", { cloudUserId: linked.cloudUserId, enabled, origin, proof });
    });
    const listedRow = sendJson(`${baseUrl}/v2/environments`, {
      headers: { authorization: `Bearer ${clerkSession.token}` },
    }).pipe(
      Effect.map((res) =>
        (
          res.body as { readonly environments: ReadonlyArray<{ readonly environmentId: string }> }
        ).environments.find((env) => env.environmentId === host.environmentId),
      ),
    );
    const routes = [{ kind: "tailnet", httpBaseUrl: "http://100.64.0.4:3773/" }];
    expect((yield* asHost("routes", { routes })).body).toEqual({ ok: true });
    const off = yield* setTunnel(false);
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ endpointRuntime: null });
    expect(yield* listedRow).toMatchObject({ directAccess: true, tunnelActive: false, routes });

    const asDevice = Effect.fnUntraced(function* (path: string, body: unknown) {
      const url = `${baseUrl}/v1/environments/${host.environmentId}/${path}`;
      const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      return yield* sendJson(url, {
        method: "POST",
        headers: {
          authorization: `DPoP ${accessToken}`,
          dpop: dpopKey.signProof({ method: "POST", url, iat, accessToken }),
        },
        body: encodeBody(body),
      });
    });
    const clientProofKeyThumbprint = dpopKey.thumbprint;
    expect((yield* asDevice("connect", { clientProofKeyThumbprint })).status).toBe(403);
    const granted = yield* asDevice("connect-grant", { clientProofKeyThumbprint });
    expect(granted.status).toBe(200);
    const { grant } = granted.body as { readonly grant: string };
    const { nonce } = Crypto.decodeBase64UrlJson(grant.split(".")[1] ?? "") as {
      readonly nonce: string;
    };
    const impostor = Crypto.makeTestHost(host.environmentId);
    for (const [signer, status] of [
      [impostor, 502],
      [host, 200],
    ] as const) {
      const answer = yield* Crypto.signMintResponse({
        host,
        signer,
        nowSeconds: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
        clientProofKeyThumbprint,
        requestNonce: nonce,
        relayIssuer: baseUrl,
      });
      const verified = yield* asDevice("connect-grant/verify", { grant, ...answer });
      expect(verified.status).toBe(status);
    }

    const on = yield* setTunnel(true);
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ endpoint: linked.endpoint });
    expect(yield* listedRow).toMatchObject({ tunnelActive: true });

    // 7. Unlink revokes link and tears down the real Cloudflare Tunnel & DNS CNAME.
    const unlinkRes = yield* unlink;
    expect(unlinkRes.status).toBe(200);
    expect(unlinkRes.body).toEqual({ ok: true });

    const afterUnlink = yield* sendJson(`${baseUrl}/v1/environments`, {
      headers: { authorization: `Bearer ${clerkSession.token}` },
    });
    expect(afterUnlink.status).toBe(200);
    expect(
      (
        afterUnlink.body as {
          readonly environments: ReadonlyArray<{ readonly environmentId: string }>;
        }
      ).environments.some((env) => env.environmentId === host.environmentId),
    ).toBe(false);
  }).pipe(Effect.ensuring(releaseLeftovers), Effect.ensuring(clerkSession.cleanup));
});

describe.skipIf(!ENABLED || LIVE_DEPLOY)("Live relay stage E2E (existing stage)", () => {
  it.live(
    "exercises health, Clerk auth, real Cloudflare tunnel + DNS provisioning, DPoP replay, direct sign-in, and unlink cleanup",
    () => runLiveRelayE2e(LIVE_URL!).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});

describe.skipIf(!LIVE_DEPLOY)("Live relay stage E2E (Alchemy deploy + destroy)", () => {
  if (LIVE_DEPLOY) assertNonProdStage();

  const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
    providers: Layer.mergeAll(
      Axiom.providers(),
      Cloudflare.providers(),
      Drizzle.providers(),
      Planetscale.providers(),
      PreviewTunnelSweep.PreviewTunnelSweepProvider(),
    ),
    state: Cloudflare.state(),
  });

  const deployed = beforeAll(deploy(RelayStack));
  afterAll.skipIf(Boolean(process.env.NO_DESTROY))(destroy(RelayStack));

  test(
    "deploys ephemeral stage, verifies Cloudflare + PlanetScale + Clerk end-to-end, and cleans up",
    Effect.gen(function* () {
      const outputs = yield* deployed;
      if (!outputs.url) {
        return yield* Effect.die("Deployed relay stack did not produce a Worker URL.");
      }
      const url = outputs.url;
      assertNonProdTarget(url);
      yield* Test.getWhenReady(`${url.replace(/\/+$/u, "")}/health`);
      yield* runLiveRelayE2e(url);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
});
