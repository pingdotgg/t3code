import * as NodeBuffer from "node:buffer";

import { verifyDpopProofWebCrypto } from "@t3tools/shared/dpopWebCrypto";
import { isAllowedOrigin } from "@t3tools/shared/originValidation";

import {
  decodeJwtUnverifiedPayload,
  randomBase64Url,
  sha256Hex,
  signEd25519Jwt,
  verifyEd25519Jwt,
} from "./crypto.ts";
import { EnvironmentEdgeDO } from "./do/EnvironmentEdgeDO.ts";
import { UserVaultDO, type VaultEnvironmentLinkRow } from "./do/UserVaultDO.ts";
import {
  AuthCore,
  MOBILE_CLIENT_IDS,
  checkAccessFamily,
  parseAuthorizationHeader,
  REGISTERED_PUBLIC_CLIENT_IDS,
  verifyBoundRequest,
  type WebAuthnVerifier,
} from "./identity/AuthCore.ts";
import {
  getEnvEdgeStub,
  getUserVaultStub,
  indexDbPrimary,
  resolveDoLocationHint,
  type OpenConnectEnv,
} from "./types.ts";

export { EnvironmentEdgeDO, UserVaultDO };

const ENDPOINT_KEY_REGEX = /^[0-9a-f]{16}$/u;
const MAX_CONTROL_BODY_BYTES = 256 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 1_048_576;
const INTERNAL_HEADER = "x-openconnect-internal";
const DEFAULT_RELEASE_VERSION = "0.1.13-pr.16076.45";
const DEFAULT_APPLE_APP_IDS: ReadonlyArray<string> = [];
const DPOP_EXCHANGE_SCOPES = new Set([
  "environment:connect",
  "environment:status",
  "mobile:registration",
]);

function parseEnvSubdomain(hostname: string, envDomain: string): string | null {
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.$/u, "");
  const normalizedBase = envDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
  const suffix = `.${normalizedBase}`;
  if (!normalizedHost.endsWith(suffix)) return null;
  const label = normalizedHost.slice(0, -suffix.length);
  return ENDPOINT_KEY_REGEX.test(label) ? label : null;
}

function buildCorsHeaders(
  request: Request,
  allowedOrigins: ReadonlyArray<string>,
): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !isAllowedOrigin(origin, allowedOrigins)) {
    return {};
  }
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, dpop, traceparent, x-d1-bookmark",
    "access-control-expose-headers": "www-authenticate, traceparent, x-d1-bookmark",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    ...(response.webSocket ? { webSocket: response.webSocket } : {}),
  });
}

const rateLimitedIdentityPosts = new Set([
  "/oauth/device_authorization",
  "/v1/auth/device/approve",
  "/v1/auth/passkey/signup/options",
  "/v1/auth/passkey/signup/verify",
  "/v1/auth/passkey/login/options",
  "/v1/auth/passkey/login/verify",
  "/v1/auth/recovery/verify",
]);

async function limitIdentityRequest(
  request: Request,
  path: string,
  env: OpenConnectEnv,
): Promise<Response | null> {
  const { method } = request;
  const token = method === "POST" && path === "/oauth/token";
  const federated = path.startsWith("/v1/auth/oidc/");
  let bucket: string;
  if (token || (method === "POST" && rateLimitedIdentityPosts.has(path))) {
    bucket = path;
  } else if (method === "GET" && path === "/oauth/authorize") {
    bucket = path;
  } else if (federated && method === "GET" && path.endsWith("/start")) {
    bucket = "oidc-start";
  } else if (federated && (method === "GET" || method === "POST") && path.endsWith("/callback")) {
    bucket = "oidc-callback";
  } else {
    return null;
  }

  const limiter = token ? env.TOKEN_RATE_LIMITER : env.AUTH_RATE_LIMITER;
  const unavailable = () =>
    Response.json(
      { error: "temporarily_unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  if (!limiter) return unavailable();

  // Cloudflare sets this header at ingress. Missing addresses share a bucket.
  const address = request.headers.get("cf-connecting-ip") ?? "unknown";
  try {
    const { success } = await limiter.limit({ key: `${bucket}:${address}` });
    return success
      ? null
      : Response.json(
          { error: token ? "slow_down" : "rate_limited" },
          { status: 429, headers: { "cache-control": "no-store", "retry-after": "60" } },
        );
  } catch {
    return unavailable();
  }
}

export function createOpenConnectFetchHandler(options?: {
  readonly webAuthn?: WebAuthnVerifier;
  readonly fetchImpl?: typeof fetch;
}) {
  return async function handleFetch(request: Request, env: OpenConnectEnv): Promise<Response> {
    const url = new URL(request.url);
    const auth = new AuthCore(env, options);
    const cors = buildCorsHeaders(request, auth.allowedAppOrigins);
    const hint = resolveDoLocationHint(request.cf);

    // 1. Per-Environment Wildcard Subdomain Origin (`https://<endpointKey>.<envDomain>/*`)
    // Preserves root paths for `/ws`, `/mcp`, `/.well-known/*`, `/guest`, `/api/guest/*`, `/api/assets/*`, `/api/preview/tunnel`.
    const endpointKey = parseEnvSubdomain(url.hostname, env.OPENCONNECT_ENV_DOMAIN);
    if (endpointKey === null) {
      const normalizedEnvDomain = env.OPENCONNECT_ENV_DOMAIN.trim()
        .toLowerCase()
        .replace(/^\.+|\.+$/gu, "");
      if (
        normalizedEnvDomain.length > 0 &&
        url.hostname.toLowerCase().endsWith(`.${normalizedEnvDomain}`)
      ) {
        // Non-16-hex subdomains on the wildcard zone (e.g. standalone apps/tunnels) pass through untouched.
        return (options?.fetchImpl ?? fetch)(request);
      }
    }
    if (endpointKey !== null) {
      if (url.pathname.startsWith("/internal/")) {
        return new Response("Not Found", { status: 404 });
      }
      // Browser CSWSH guard: if a WebSocket upgrade carries a browser `Origin` header,
      // allow only the environment's own origin or configured app origins; native clients omit `Origin`.
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const reqOrigin = request.headers.get("origin");
        if (reqOrigin && !isAllowedOrigin(reqOrigin, [url.origin, ...auth.allowedAppOrigins])) {
          return new Response("Forbidden origin", { status: 403 });
        }
      }
      // Primary D1 lookup so link/unlink transitions are immediately linearizable.
      const db = indexDbPrimary(env);
      const row = await db
        .prepare(`SELECT environment_id FROM endpoints_by_key WHERE endpoint_key = ?`)
        .bind(endpointKey)
        .first<{ environment_id: string }>();
      if (!row) {
        return Response.json({ error: "environment_not_found" }, { status: 404 });
      }
      const edgeStub = getEnvEdgeStub(env, row.environment_id, hint);
      let forwardedRequest = request;
      if (request.headers.has(INTERNAL_HEADER)) {
        const cleanHeaders = new Headers(request.headers);
        cleanHeaders.delete(INTERNAL_HEADER);
        forwardedRequest = new Request(request, { headers: cleanHeaders });
      }
      return edgeStub.fetch(forwardedRequest);
    }

    // 2. Control & Identity Origin (`https://relay.<domain>/*`)
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return withHeaders(
        Response.json({
          ok: true,
          service: "relay",
          engine: "openconnect-cf",
          version: env.OPENCONNECT_RELEASE_VERSION ?? DEFAULT_RELEASE_VERSION,
          colo: typeof request.cf?.colo === "string" ? request.cf.colo : "local",
        }),
        cors,
      );
    }

    if (request.method === "GET" && url.pathname === "/.well-known/apple-app-site-association") {
      const configuredApps = (env.OPENCONNECT_APPLE_APP_IDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const apps = configuredApps.length > 0 ? configuredApps : DEFAULT_APPLE_APP_IDS;
      return withHeaders(
        Response.json(
          { webcredentials: { apps } },
          { headers: { "cache-control": "public, max-age=300" } },
        ),
        cors,
      );
    }

    const controlWrite =
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !url.pathname.startsWith("/v1/hooks/");
    if (controlWrite) {
      const origin = request.headers.get("origin");
      // Apple's form_post returns from another origin and uses a one-time cookie-bound state.
      const appleCallback =
        url.pathname === "/v1/auth/oidc/apple/callback" &&
        request.method === "POST" &&
        origin === "https://appleid.apple.com";
      if (origin !== null && !appleCallback && !isAllowedOrigin(origin, auth.allowedAppOrigins)) {
        return withHeaders(Response.json({ error: "forbidden_origin" }, { status: 403 }), cors);
      }
    }
    const limited = await limitIdentityRequest(request, url.pathname, env);
    if (limited) return withHeaders(limited, cors);
    if (controlWrite && request.body) {
      const bounded = await readBoundedBody(request, MAX_CONTROL_BODY_BYTES);
      if (!bounded.ok) {
        return withHeaders(Response.json({ error: "payload_too_large" }, { status: 413 }), cors);
      }
      request = new Request(request, { method: request.method, body: bounded.bytes });
    }

    const authResponse = await auth.handleRequest(request);
    if (authResponse !== null) {
      return withHeaders(authResponse, cors);
    }

    // Environment Uplink WS (`wss://relay.<domain>/v2/uplink/:environmentId`)
    if (url.pathname.startsWith("/v2/uplink/")) {
      if (
        request.method !== "GET" ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
        !/^Bearer oc_env_[\w-]{43}$/iu.test(request.headers.get("authorization") ?? "")
      ) {
        return new Response("Unauthorized", { status: 401 });
      }
      let environmentId: string;
      try {
        environmentId = decodeURIComponent(url.pathname.slice("/v2/uplink/".length));
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      if (!environmentId) return new Response("Bad Request", { status: 400 });
      const endpoint = await indexDbPrimary(env)
        .prepare("SELECT 1 FROM endpoints_by_key WHERE environment_id = ? LIMIT 1")
        .bind(environmentId)
        .first();
      if (!endpoint) return new Response("Unauthorized", { status: 401 });
      const edgeStub = getEnvEdgeStub(env, environmentId, hint);
      const forwarded = new Request("https://edge.internal/internal/uplink", request);
      forwarded.headers.set(INTERNAL_HEADER, "1");
      return edgeStub.fetch(forwarded);
    }

    // Automation Webhooks (`/v1/hooks/:endpointKey/:hookId/:token`)
    if (url.pathname.startsWith("/v1/hooks/")) {
      return handleRelayHookForward(request, env, hint);
    }

    // Protected Resource metadata
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
      return withHeaders(
        Response.json({
          resource: auth.issuer,
          authorization_servers: [auth.issuer],
          scopes_supported: ["environment:connect", "environment:status", "mobile:registration"],
          dpop_bound_access_tokens_required: true,
          dpop_signing_alg_values_supported: ["ES256"],
        }),
        cors,
      );
    }

    // Legacy DPoP Token Exchange (`POST /v1/client/dpop-token`) for clients not yet using direct DPoP tokens
    if (request.method === "POST" && url.pathname === "/v1/client/dpop-token") {
      const text = await request.text();
      const params = new URLSearchParams(text);
      const subjectToken = params.get("subject_token") ?? "";
      const clientId = params.has("client_id") ? (params.get("client_id") ?? "") : "t3-web";
      const rawScope = params.get("scope") ?? "environment:connect environment:status";
      const principal = await auth.verifyAccessToken(subjectToken);
      if (!principal || principal.mode !== "openconnect_bearer") {
        return withHeaders(
          Response.json({ code: "auth_invalid", reason: "invalid_bearer" }, { status: 401 }),
          cors,
        );
      }
      if (!REGISTERED_PUBLIC_CLIENT_IDS.has(clientId)) {
        return withHeaders(Response.json({ error: "invalid_client" }, { status: 400 }), cors);
      }
      const requestedScopes = [...new Set(rawScope.split(/\s+/u).filter(Boolean))];
      const principalScopes = new Set(principal.scope);
      const hasInteractiveOpenId = principalScopes.has("openid");
      const hasValidScopes =
        requestedScopes.length > 0 &&
        requestedScopes.every((s) => {
          if (!DPOP_EXCHANGE_SCOPES.has(s)) return false;
          if (s === "mobile:registration") {
            return MOBILE_CLIENT_IDS.has(clientId) && principalScopes.has(s);
          }
          return principalScopes.has(s) || hasInteractiveOpenId;
        });
      if (!hasValidScopes) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const familyCheck = await checkAccessFamily(
        principal,
        getUserVaultStub(env, principal.userId, hint),
      );
      if (!familyCheck.ok) {
        return withHeaders(
          Response.json(
            { code: familyCheck.code, reason: familyCheck.reason },
            { status: familyCheck.status },
          ),
          cors,
        );
      }
      const dpopCheck = await verifyDpopAndConsumeReplay(request, env, principal.userId, hint);
      if (!dpopCheck.ok) {
        if (dpopCheck.status === 403) {
          return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
        }
        return withHeaders(
          Response.json(
            { code: "auth_invalid", reason: "invalid_dpop", dpopFailureReason: dpopCheck.code },
            { status: 401 },
          ),
          cors,
        );
      }
      const minted = await auth.mintAccessToken({
        userId: principal.userId,
        clientId,
        scopes: requestedScopes,
        dpopThumbprint: dpopCheck.thumbprint,
        ...(principal.familyId ? { familyId: principal.familyId } : {}),
      });
      return withHeaders(
        Response.json(
          {
            access_token: minted.token,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: minted.expiresIn,
            scope: requestedScopes.join(" "),
          },
          { headers: { "cache-control": "no-store" } },
        ),
        cors,
      );
    }

    // Authenticated Relay Client API (`/v1/environments`, `/v1/client/*`, `/v2/client/*`, `/v1/mobile/*`)
    const bearer = parseAuthorizationHeader(request);
    if (!bearer) {
      return withHeaders(
        Response.json({ code: "auth_invalid", reason: "invalid_bearer" }, { status: 401 }),
        cors,
      );
    }
    const principal = await auth.verifyAccessToken(bearer.token);
    if (!principal) {
      return withHeaders(
        Response.json({ code: "auth_invalid", reason: "invalid_bearer" }, { status: 401 }),
        cors,
      );
    }
    const vault = getUserVaultStub(env, principal.userId, hint);
    const bound = await verifyBoundRequest(request, principal, vault);
    if (!bound.ok) {
      if (bound.status === 403) {
        return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
      }
      return withHeaders(
        Response.json(
          {
            code: bound.code,
            reason: bound.reason,
            ...(bound.dpopFailureReason ? { dpopFailureReason: bound.dpopFailureReason } : {}),
          },
          {
            status: bound.status,
            ...(bound.reason === "invalid_dpop" ? { headers: { "www-authenticate": "DPoP" } } : {}),
          },
        ),
        cors,
      );
    }

    const hasAccountManagementScope = principal.scope.includes("openid");

    // 1-RTT Environment Listing + Optional Live Presence (`GET /v1/environments?includeStatus=1`)
    if (request.method === "GET" && url.pathname === "/v1/environments") {
      if (!hasAccountManagementScope) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const listRes = await vault.fetch("https://vault.internal/internal/links/list");
      const { environments } = (await listRes.json()) as {
        readonly environments: Array<Record<string, unknown>>;
      };
      if (url.searchParams.get("includeStatus") === "1") {
        const enriched = await Promise.all(
          environments.map(async (envRec) => {
            const endpoint = envRec.endpoint as
              | { readonly providerKind?: string; readonly httpBaseUrl?: string }
              | undefined;
            if (endpoint?.providerKind !== "t3_relay" || !endpoint.httpBaseUrl) {
              return envRec;
            }
            const endpointKey = parseEnvSubdomain(
              new URL(endpoint.httpBaseUrl).hostname,
              env.OPENCONNECT_ENV_DOMAIN,
            );
            if (!endpointKey) return envRec;
            const edgeStub = getEnvEdgeStub(env, String(envRec.environmentId), hint);
            const presenceRes = await edgeStub.fetch(
              `https://edge.internal/internal/presence?endpointKey=${encodeURIComponent(endpointKey)}`,
              { headers: { [INTERNAL_HEADER]: "1" } },
            );
            const presence = (await presenceRes.json()) as {
              readonly status: "online" | "offline";
              readonly checkedAt: string;
              readonly descriptor: Record<string, unknown> | null;
              readonly lanHints: ReadonlyArray<string>;
              readonly e2eeSupported?: boolean;
            };
            return {
              ...envRec,
              e2eeSupported: Boolean(envRec.e2eeSupported) || presence.e2eeSupported === true,
              ...(presence.lanHints.length > 0 ? { lanHints: presence.lanHints } : {}),
              liveStatus: {
                status: presence.status,
                checkedAt: presence.checkedAt,
                ...(presence.descriptor ? { descriptor: presence.descriptor } : {}),
              },
            };
          }),
        );
        return withHeaders(Response.json({ environments: enriched }), cors);
      }
      return withHeaders(Response.json({ environments }), cors);
    }

    // Create Environment Link Challenge (`POST /v1/client/environment-link-challenges`)
    if (request.method === "POST" && url.pathname === "/v1/client/environment-link-challenges") {
      if (!hasAccountManagementScope) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const body = (await request.json()) as {
        readonly notificationsEnabled: boolean;
        readonly liveActivitiesEnabled: boolean;
        readonly managedTunnelsEnabled: boolean;
      };
      const nowSec = Math.floor(Date.now() / 1_000);
      const exp = nowSec + 5 * 60;
      const challenge = await signEd25519Jwt({
        privateKeyPem: env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
        typ: "t3-link-challenge+jwt",
        payload: {
          kind: "environment_link_challenge",
          iss: auth.issuer,
          aud: auth.issuer,
          sub: principal.userId,
          jti: randomBase64Url(16),
          iat: nowSec,
          exp,
          notificationsEnabled: Boolean(body.notificationsEnabled),
          liveActivitiesEnabled: Boolean(body.liveActivitiesEnabled),
          managedTunnelsEnabled: Boolean(body.managedTunnelsEnabled),
        },
      });
      return withHeaders(
        Response.json(
          { challenge, expiresAt: new Date(exp * 1_000).toISOString() },
          { headers: { "cache-control": "no-store" } },
        ),
        cors,
      );
    }

    // Link Environment (`POST /v1/client/environment-links`) -> Zero Tunnel API Calls, Per-Env Subdomain Origin!
    if (request.method === "POST" && url.pathname === "/v1/client/environment-links") {
      if (!hasAccountManagementScope) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const body = (await request.json()) as {
        readonly proof: string;
        readonly notificationsEnabled: boolean;
        readonly liveActivitiesEnabled: boolean;
        readonly managedTunnelsEnabled: boolean;
        readonly holdWebhooksWhileOffline?: boolean;
      };
      const unverified = decodeJwtUnverifiedPayload<{
        readonly environmentId?: string;
        readonly environmentPublicKey?: string;
        readonly challenge?: string;
        readonly descriptor?: { readonly label?: string; readonly environmentId?: string };
      }>(body.proof);
      if (
        typeof unverified?.environmentId !== "string" ||
        !unverified.environmentId ||
        typeof unverified.environmentPublicKey !== "string" ||
        !unverified.environmentPublicKey ||
        typeof unverified.challenge !== "string" ||
        !unverified.challenge
      ) {
        return withHeaders(
          Response.json(
            { code: "environment_link_proof_invalid", reason: "invalid_signature_or_scope" },
            { status: 400 },
          ),
          cors,
        );
      }
      const verifiedProof = await verifyEd25519Jwt<{
        readonly sub?: string;
        readonly environmentId: string;
        readonly environmentPublicKey: string;
        readonly challenge: string;
        readonly scopes?: ReadonlyArray<string>;
        readonly descriptor: { readonly label: string; readonly environmentId: string };
        readonly endpoint?: {
          readonly httpBaseUrl?: string;
          readonly wsBaseUrl?: string;
        };
        readonly origin?: {
          readonly localHttpHost?: string;
          readonly localHttpPort?: number;
        };
      }>({
        publicKeyPem: unverified.environmentPublicKey,
        token: body.proof,
        expectedTyp: "t3-env-link+jwt",
        expectedIssuer: `t3-env:${unverified.environmentId}`,
        expectedAudience: auth.issuer,
      });
      if (
        !verifiedProof ||
        verifiedProof.sub !== verifiedProof.environmentId ||
        !Array.isArray(verifiedProof.scopes) ||
        !verifiedProof.scopes.every((s) => typeof s === "string") ||
        verifiedProof.descriptor?.environmentId !== verifiedProof.environmentId ||
        typeof verifiedProof.descriptor.label !== "string"
      ) {
        return withHeaders(
          Response.json(
            { code: "environment_link_proof_invalid", reason: "invalid_signature_or_scope" },
            { status: 400 },
          ),
          cors,
        );
      }
      const verifiedChallenge = await verifyEd25519Jwt<{
        readonly kind?: string;
        readonly sub: string;
        readonly notificationsEnabled?: boolean;
        readonly liveActivitiesEnabled?: boolean;
        readonly managedTunnelsEnabled?: boolean;
      }>({
        publicKeyPem: env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
        token: verifiedProof.challenge,
        expectedTyp: "t3-link-challenge+jwt",
        expectedIssuer: auth.issuer,
        expectedAudience: auth.issuer,
      });
      if (
        !verifiedChallenge ||
        verifiedChallenge.kind !== "environment_link_challenge" ||
        verifiedChallenge.sub !== principal.userId
      ) {
        return withHeaders(
          Response.json(
            { code: "environment_link_proof_invalid", reason: "challenge_invalid" },
            { status: 400 },
          ),
          cors,
        );
      }

      const requestedManaged = Boolean(body.managedTunnelsEnabled);
      const requestedNotifications = Boolean(body.notificationsEnabled);
      const requestedLiveActivities = Boolean(body.liveActivitiesEnabled);
      const proofScopes = new Set(verifiedProof.scopes);
      if (
        (requestedManaged &&
          (verifiedChallenge.managedTunnelsEnabled !== true ||
            !proofScopes.has("managed_tunnels"))) ||
        (requestedNotifications && verifiedChallenge.notificationsEnabled !== true) ||
        (requestedLiveActivities && verifiedChallenge.liveActivitiesEnabled !== true) ||
        ((requestedNotifications || requestedLiveActivities) &&
          !proofScopes.has("agent_activity_notifications"))
      ) {
        return withHeaders(
          Response.json(
            { code: "environment_link_proof_invalid", reason: "invalid_signature_or_scope" },
            { status: 400 },
          ),
          cors,
        );
      }

      const managedTunnelsEnabled = requestedManaged;
      const holdWebhooksWhileOffline = Boolean(body.holdWebhooksWhileOffline);
      const environmentCredential = `oc_env_${randomBase64Url(32)}`;
      const endpointKey = managedTunnelsEnabled
        ? (await sha256Hex(`openconnect:${principal.userId}:${verifiedProof.environmentId}`)).slice(
            0,
            16,
          )
        : "";
      const hostname = managedTunnelsEnabled
        ? `${endpointKey}.${env.OPENCONNECT_ENV_DOMAIN.trim().toLowerCase()}`
        : "";
      const manualHttpBase =
        verifiedProof.endpoint?.httpBaseUrl ??
        (verifiedProof.origin?.localHttpHost && verifiedProof.origin?.localHttpPort
          ? `http://${verifiedProof.origin.localHttpHost}:${verifiedProof.origin.localHttpPort}/`
          : "https://manual.invalid/");
      const manualWsBase =
        verifiedProof.endpoint?.wsBaseUrl ??
        (verifiedProof.origin?.localHttpHost && verifiedProof.origin?.localHttpPort
          ? `ws://${verifiedProof.origin.localHttpHost}:${verifiedProof.origin.localHttpPort}/ws`
          : "wss://manual.invalid/ws");
      const endpoint = managedTunnelsEnabled
        ? {
            httpBaseUrl: `https://${hostname}/`,
            wsBaseUrl: `wss://${hostname}/ws`,
            providerKind: "t3_relay" as const,
          }
        : {
            httpBaseUrl: manualHttpBase,
            wsBaseUrl: manualWsBase,
            providerKind: "manual" as const,
          };
      const uplinkUrl = managedTunnelsEnabled
        ? `${auth.issuer.replace(/^https:/u, "wss:")}/v2/uplink/${encodeURIComponent(verifiedProof.environmentId)}`
        : null;

      // Commit the link in UserVaultDO BEFORE provisioning EnvironmentEdgeDO so deleted accounts reject cleanly.
      const priorRes = await vault.fetch(
        `https://vault.internal/internal/links/get?environmentId=${encodeURIComponent(verifiedProof.environmentId)}`,
      );
      const { link: priorLink } = (await priorRes.json()) as {
        readonly link: VaultEnvironmentLinkRow | null;
      };
      const vaultUpsertRes = await vault.fetch("https://vault.internal/internal/links/upsert", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          environmentId: verifiedProof.environmentId,
          label: verifiedProof.descriptor.label || "mncode Environment",
          environmentPublicKey: verifiedProof.environmentPublicKey,
          endpointKey,
          endpointHttpBaseUrl: endpoint.httpBaseUrl,
          endpointWsBaseUrl: endpoint.wsBaseUrl,
          endpointProviderKind: endpoint.providerKind,
          e2eeSupported: managedTunnelsEnabled,
          notificationsEnabled: body.notificationsEnabled,
          liveActivitiesEnabled: body.liveActivitiesEnabled,
          managedTunnelsEnabled,
          holdWebhooksWhileOffline,
          lanHints: [],
        }),
      });
      if (vaultUpsertRes.status === 403) {
        return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
      }
      if (!vaultUpsertRes.ok) {
        return withHeaders(
          Response.json({ code: "environment_link_failed" }, { status: 500 }),
          cors,
        );
      }

      const db = indexDbPrimary(env);
      if (managedTunnelsEnabled) {
        const edgeStub = getEnvEdgeStub(env, verifiedProof.environmentId, hint);
        const regRes = await edgeStub.fetch("https://edge.internal/internal/register", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [INTERNAL_HEADER]: "1",
          },
          body: JSON.stringify({
            userId: principal.userId,
            environmentId: verifiedProof.environmentId,
            environmentPublicKey: verifiedProof.environmentPublicKey,
            endpointKey,
            rawCredential: environmentCredential,
            holdWebhooksWhileOffline,
          }),
        });
        if (!regRes.ok) {
          if (priorLink) {
            await vault.fetch("https://vault.internal/internal/links/upsert", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(priorLink),
            });
          } else {
            await vault.fetch("https://vault.internal/internal/links/revoke", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ environmentId: verifiedProof.environmentId }),
            });
          }
          if (regRes.status === 409) {
            return withHeaders(
              Response.json(
                { code: "environment_link_proof_invalid", reason: "environment_key_mismatch" },
                { status: 409 },
              ),
              cors,
            );
          }
          return withHeaders(
            Response.json({ code: "environment_link_failed" }, { status: 502 }),
            cors,
          );
        }

        await db
          .prepare(
            `INSERT INTO endpoints_by_key
             (endpoint_key, environment_id, user_id, provider_kind, hostname, environment_public_key, updated_at)
             VALUES (?, ?, ?, 't3_relay', ?, ?, ?)
             ON CONFLICT(endpoint_key) DO UPDATE SET
               environment_id = excluded.environment_id,
               user_id = excluded.user_id,
               hostname = excluded.hostname,
               environment_public_key = excluded.environment_public_key,
               updated_at = excluded.updated_at`,
          )
          .bind(
            endpointKey,
            verifiedProof.environmentId,
            principal.userId,
            hostname,
            verifiedProof.environmentPublicKey,
            new Date().toISOString(),
          )
          .run();
      } else {
        if (priorLink?.endpointProviderKind === "t3_relay" && priorLink.endpointKey) {
          const edgeStub = getEnvEdgeStub(env, verifiedProof.environmentId, hint);
          await edgeStub.fetch("https://edge.internal/internal/unlink-account", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [INTERNAL_HEADER]: "1",
            },
            body: JSON.stringify({
              userId: principal.userId,
              environmentPublicKey: priorLink.environmentPublicKey,
            }),
          });
        }
        await db
          .prepare(`DELETE FROM endpoints_by_key WHERE environment_id = ? AND user_id = ?`)
          .bind(verifiedProof.environmentId, principal.userId)
          .run();
      }

      return withHeaders(
        Response.json(
          {
            ok: true,
            cloudUserId: principal.userId,
            environmentId: verifiedProof.environmentId,
            endpoint,
            endpointRuntime: managedTunnelsEnabled
              ? {
                  providerKind: "t3_relay",
                  tunnelName: hostname,
                  connectorToken: environmentCredential,
                  uplinkUrl,
                  e2eeSupported: managedTunnelsEnabled,
                }
              : null,
            relayIssuer: auth.issuer,
            environmentCredential,
            cloudMintPublicKey: env.OPENCONNECT_SIGNING_PUBLIC_KEY_PEM,
          },
          { headers: { "cache-control": "no-store" } },
        ),
        cors,
      );
    }

    // Unlink Environment (`DELETE /v1/client/environment-links/:environmentId`)
    if (request.method === "DELETE" && url.pathname.startsWith("/v1/client/environment-links/")) {
      if (!hasAccountManagementScope) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const environmentId = decodeURIComponent(
        url.pathname.slice("/v1/client/environment-links/".length).replace(/\/tunnel$/u, ""),
      );
      const revRes = await vault.fetch("https://vault.internal/internal/links/revoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ environmentId }),
      });
      const { revoked } = (await revRes.json()) as {
        readonly revoked: VaultEnvironmentLinkRow | null;
      };
      if (
        revoked &&
        revoked.endpointProviderKind === "t3_relay" &&
        revoked.managedTunnelsEnabled &&
        revoked.endpointKey
      ) {
        const edgeStub = getEnvEdgeStub(env, revoked.environmentId, hint);
        await edgeStub.fetch("https://edge.internal/internal/unlink-account", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [INTERNAL_HEADER]: "1",
          },
          body: JSON.stringify({
            userId: principal.userId,
            environmentPublicKey: revoked.environmentPublicKey,
          }),
        });
        const db = indexDbPrimary(env);
        await db
          .prepare(`DELETE FROM endpoints_by_key WHERE endpoint_key = ? AND user_id = ?`)
          .bind(revoked.endpointKey, principal.userId)
          .run();
      }
      return withHeaders(Response.json({ ok: true }), cors);
    }

    // Mobile Devices List (`GET /v2/client/devices` or `GET /v1/client/devices`)
    if (
      request.method === "GET" &&
      (url.pathname === "/v2/client/devices" || url.pathname === "/v1/client/devices")
    ) {
      if (!hasAccountManagementScope) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const listRes = await vault.fetch("https://vault.internal/internal/devices/list");
      return withHeaders(listRes, cors);
    }

    // DPoP-protected Mobile Registration (`/v1/mobile/devices`, `/v1/mobile/devices/:deviceId`, `/v1/mobile/live-activities`)
    if (url.pathname.startsWith("/v1/mobile/")) {
      if (principal.mode !== "openconnect_dpop" || !principal.proofKeyThumbprint) {
        return withHeaders(
          Response.json(
            { code: "auth_invalid", reason: "invalid_dpop" },
            { status: 401, headers: { "www-authenticate": "DPoP" } },
          ),
          cors,
        );
      }
      if (!principal.scope.includes("mobile:registration")) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }
      const mobileDeviceMatch = /^\/v1\/mobile\/devices\/([^/]+)$/u.exec(url.pathname);
      if (
        (request.method === "PUT" && mobileDeviceMatch) ||
        (request.method === "POST" && url.pathname === "/v1/mobile/devices")
      ) {
        const body = (await request.json().catch(() => null)) as {
          readonly deviceId?: string;
          readonly label?: string;
          readonly platform?: string;
          readonly iosMajorVersion?: number;
          readonly androidApiLevel?: number;
          readonly appVersion?: string;
          readonly bundleId?: string;
          readonly apsEnvironment?: "sandbox" | "production";
          readonly pushToken?: string;
          readonly pushToStartToken?: string;
          readonly preferences?: Record<string, unknown>;
        } | null;
        const pathDeviceId = mobileDeviceMatch?.[1] ? decodeURIComponent(mobileDeviceMatch[1]) : "";
        const deviceId =
          pathDeviceId || (typeof body?.deviceId === "string" ? body.deviceId.trim() : "");
        if (
          !body ||
          !deviceId ||
          (pathDeviceId && body.deviceId && body.deviceId !== pathDeviceId) ||
          typeof body.label !== "string" ||
          !body.label.trim() ||
          (body.platform !== "ios" && body.platform !== "android")
        ) {
          return withHeaders(
            Response.json({ error: "invalid_device_payload" }, { status: 400 }),
            cors,
          );
        }
        const prefs = body.preferences ?? {};
        const upsertRes = await vault.fetch("https://vault.internal/internal/devices/upsert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            deviceId,
            label: body.label.trim(),
            platform: body.platform,
            iosMajorVersion: typeof body.iosMajorVersion === "number" ? body.iosMajorVersion : null,
            androidApiLevel: typeof body.androidApiLevel === "number" ? body.androidApiLevel : null,
            appVersion: typeof body.appVersion === "string" ? body.appVersion : null,
            bundleId: typeof body.bundleId === "string" ? body.bundleId : null,
            apsEnvironment:
              body.apsEnvironment === "sandbox" || body.apsEnvironment === "production"
                ? body.apsEnvironment
                : null,
            pushToken: typeof body.pushToken === "string" ? body.pushToken : null,
            pushToStartToken:
              typeof body.pushToStartToken === "string" ? body.pushToStartToken : null,
            preferencesJson: JSON.stringify({
              notificationsEnabled: Boolean(prefs.notificationsEnabled ?? true),
              notifyOnApproval: Boolean(prefs.notifyOnApproval ?? true),
              notifyOnInput: Boolean(prefs.notifyOnInput ?? true),
              notifyOnCompletion: Boolean(prefs.notifyOnCompletion ?? true),
              notifyOnFailure: Boolean(prefs.notifyOnFailure ?? true),
              liveActivitiesEnabled: Boolean(prefs.liveActivitiesEnabled ?? false),
            }),
          }),
        });
        if (upsertRes.status === 403) {
          return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
        }
        return withHeaders(Response.json({ ok: true }), cors);
      }

      if (request.method === "DELETE" && mobileDeviceMatch) {
        const deviceId = decodeURIComponent(mobileDeviceMatch[1]!);
        if (!deviceId) {
          return withHeaders(Response.json({ error: "invalid_device_id" }, { status: 400 }), cors);
        }
        const delRes = await vault.fetch("https://vault.internal/internal/devices/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceId }),
        });
        if (delRes.status === 403) {
          return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
        }
        return withHeaders(Response.json({ ok: true }), cors);
      }

      if (
        (request.method === "PUT" || request.method === "POST") &&
        url.pathname === "/v1/mobile/live-activities"
      ) {
        const body = (await request.json().catch(() => null)) as {
          readonly deviceId?: string;
          readonly activityPushToken?: string;
        } | null;
        const deviceId = typeof body?.deviceId === "string" ? body.deviceId.trim() : "";
        const activityPushToken =
          typeof body?.activityPushToken === "string" ? body.activityPushToken.trim() : "";
        if (!deviceId || !activityPushToken) {
          return withHeaders(
            Response.json({ error: "invalid_live_activity_payload" }, { status: 400 }),
            cors,
          );
        }
        const laRes = await vault.fetch("https://vault.internal/internal/devices/live-activity", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceId, activityPushToken }),
        });
        if (laRes.status === 403) {
          return withHeaders(Response.json({ error: "account_deleted" }, { status: 403 }), cors);
        }
        return withHeaders(Response.json({ ok: true }), cors);
      }
    }

    // DPoP-protected Environment Status & Connect (`/v1/environments/:id/status` & `/connect`)
    const envOpMatch = /^\/v1\/environments\/([^/]+)\/(status|connect)$/u.exec(url.pathname);
    if (request.method === "POST" && envOpMatch) {
      const environmentId = decodeURIComponent(envOpMatch[1]!);
      const op = envOpMatch[2] as "status" | "connect";
      if (principal.mode !== "openconnect_dpop" || !principal.proofKeyThumbprint) {
        return withHeaders(
          Response.json(
            { code: "auth_invalid", reason: "invalid_dpop" },
            { status: 401, headers: { "www-authenticate": "DPoP" } },
          ),
          cors,
        );
      }

      const linkRes = await vault.fetch(
        `https://vault.internal/internal/links/get?environmentId=${encodeURIComponent(environmentId)}`,
      );
      const { link } = (await linkRes.json()) as { readonly link: VaultEnvironmentLinkRow | null };
      if (!link) {
        return withHeaders(
          Response.json(
            { code: "environment_connect_not_authorized", reason: "environment_link_not_found" },
            { status: 403 },
          ),
          cors,
        );
      }

      const edgeStub = getEnvEdgeStub(env, environmentId, hint);
      if (op === "status") {
        if (!principal.scope.includes("environment:status")) {
          return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
        }
        if (
          link.endpointProviderKind !== "t3_relay" ||
          !link.managedTunnelsEnabled ||
          !link.endpointKey
        ) {
          return withHeaders(
            Response.json(
              { code: "environment_status_unsupported", reason: "manual_environment_link" },
              { status: 400 },
            ),
            cors,
          );
        }
        const presenceRes = await edgeStub.fetch(
          `https://edge.internal/internal/presence?endpointKey=${encodeURIComponent(link.endpointKey)}`,
          { headers: { [INTERNAL_HEADER]: "1" } },
        );
        const presence = (await presenceRes.json()) as {
          readonly status: "online" | "offline";
          readonly checkedAt: string;
          readonly descriptor: Record<string, unknown> | null;
        };
        return withHeaders(
          Response.json({
            environmentId,
            endpoint: {
              httpBaseUrl: link.endpointHttpBaseUrl,
              wsBaseUrl: link.endpointWsBaseUrl,
              providerKind: link.endpointProviderKind,
            },
            status: presence.status,
            checkedAt: presence.checkedAt,
            ...(presence.descriptor ? { descriptor: presence.descriptor } : {}),
          }),
          cors,
        );
      }

      if (!principal.scope.includes("environment:connect")) {
        return withHeaders(Response.json({ error: "invalid_scope" }, { status: 403 }), cors);
      }

      if (link.endpointProviderKind !== "t3_relay" || !link.endpointKey) {
        return withHeaders(
          Response.json({ code: "environment_endpoint_unavailable" }, { status: 502 }),
          cors,
        );
      }

      // `connect`: mint relay-signed request proof and forward to environment over `EnvironmentEdgeDO` uplink
      const nowSec = Math.floor(Date.now() / 1_000);
      const nonce = randomBase64Url(16);
      const reqBody = (await request.json().catch(() => ({}))) as {
        readonly deviceId?: string;
        readonly clientProofKeyThumbprint?: string;
        readonly clientKeyThumbprint?: string;
      };
      if (
        (reqBody.clientProofKeyThumbprint !== undefined &&
          reqBody.clientProofKeyThumbprint !== principal.proofKeyThumbprint) ||
        (reqBody.clientKeyThumbprint !== undefined &&
          reqBody.clientKeyThumbprint !== principal.proofKeyThumbprint)
      ) {
        return withHeaders(
          Response.json(
            {
              code: "auth_invalid",
              reason: "invalid_dpop",
              dpopFailureReason: "key_mismatch",
            },
            { status: 401, headers: { "www-authenticate": "DPoP" } },
          ),
          cors,
        );
      }
      const requestedThumbprint = principal.proofKeyThumbprint;
      const proof = await signEd25519Jwt({
        privateKeyPem: env.OPENCONNECT_SIGNING_PRIVATE_KEY_PEM,
        typ: "t3-cloud-mint+jwt",
        payload: {
          iss: auth.issuer,
          aud: `t3-env:${environmentId}`,
          sub: principal.userId,
          jti: randomBase64Url(16),
          iat: nowSec,
          exp: nowSec + 120,
          environmentId,
          clientProofKeyThumbprint: requestedThumbprint,
          cnf: { jkt: requestedThumbprint },
          ...(reqBody.deviceId ? { deviceId: reqBody.deviceId } : {}),
          nonce,
          scope: ["environment:connect"],
        },
      });
      const mintRes = await edgeStub.fetch(
        new Request(
          `https://${link.endpointKey}.${env.OPENCONNECT_ENV_DOMAIN}/api/t3-connect/mint-credential`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ proof }),
          },
        ),
      );
      if (!mintRes.ok) {
        return withHeaders(
          Response.json(
            { code: "environment_endpoint_unavailable", endpointStatus: mintRes.status },
            { status: 502 },
          ),
          cors,
        );
      }
      const minted = (await mintRes.json()) as {
        readonly credential: string;
        readonly expiresAt: string;
        readonly proof: string;
      };
      const verifiedMintResp = await verifyEd25519Jwt<{
        readonly environmentId: string;
        readonly requestNonce: string;
        readonly clientProofKeyThumbprint: string;
        readonly credential: string;
      }>({
        publicKeyPem: link.environmentPublicKey,
        token: minted.proof,
        expectedTyp: "t3-env-mint+jwt",
        expectedIssuer: `t3-env:${environmentId}`,
        expectedAudience: auth.issuer,
      });
      if (
        !verifiedMintResp ||
        verifiedMintResp.environmentId !== environmentId ||
        verifiedMintResp.requestNonce !== nonce ||
        verifiedMintResp.clientProofKeyThumbprint !== requestedThumbprint ||
        verifiedMintResp.credential !== minted.credential
      ) {
        return withHeaders(
          Response.json({ code: "environment_endpoint_unavailable" }, { status: 502 }),
          cors,
        );
      }
      return withHeaders(
        Response.json(
          {
            environmentId,
            endpoint: {
              httpBaseUrl: link.endpointHttpBaseUrl,
              wsBaseUrl: link.endpointWsBaseUrl,
              providerKind: link.endpointProviderKind,
            },
            credential: minted.credential,
            expiresAt: minted.expiresAt,
          },
          { headers: { "cache-control": "no-store" } },
        ),
        cors,
      );
    }

    return withHeaders(new Response("Not Found", { status: 404 }), cors);
  };
}

async function verifyDpopAndConsumeReplay(
  request: Request,
  env: OpenConnectEnv,
  userId: string,
  hint: ReturnType<typeof resolveDoLocationHint>,
  expectedThumbprint?: string,
  expectedAccessToken?: string,
): Promise<
  | { readonly ok: true; readonly thumbprint: string }
  | { readonly ok: false; readonly status: 401 | 403; readonly code: string }
> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const verified = await verifyDpopProofWebCrypto({
    proof: request.headers.get("dpop"),
    method: request.method,
    url: request.url,
    nowEpochSeconds: nowSec,
    ...(expectedThumbprint ? { expectedThumbprint } : {}),
    ...(expectedAccessToken ? { expectedAccessToken } : {}),
  });
  if (!verified.ok) {
    return { ok: false, status: 401, code: verified.code };
  }
  const vault = getUserVaultStub(env, userId, hint);
  const consumeRes = await vault.fetch("https://vault.internal/internal/dpop/consume", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      thumbprint: verified.thumbprint,
      jti: verified.jti,
      expiresAtSeconds: verified.iat + 301,
    }),
  });
  if (consumeRes.status === 403) {
    return { ok: false, status: 403, code: "account_deleted" };
  }
  const { consumed } = (await consumeRes.json()) as { readonly consumed: boolean };
  if (!consumed) {
    return { ok: false, status: 401, code: "replay" };
  }
  return { ok: true, thumbprint: verified.thumbprint };
}

async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<
  { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> } | { readonly ok: false }
> {
  if (request.method === "GET" || request.method === "HEAD" || !request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false };
    }
  }
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

async function handleRelayHookForward(
  request: Request,
  env: OpenConnectEnv,
  hint: ReturnType<typeof resolveDoLocationHint>,
): Promise<Response> {
  const url = new URL(request.url);
  const segments = url.pathname.split("/");
  if (segments.length !== 6) {
    return Response.json({ error: "hook_not_found" }, { status: 404 });
  }
  const [, , , endpointKey, rawHookId, rawToken] = segments;
  if (!endpointKey || !ENDPOINT_KEY_REGEX.test(endpointKey) || !rawHookId || !rawToken) {
    return Response.json({ error: "hook_not_found" }, { status: 404 });
  }
  const boundedBody = await readBoundedBody(request, MAX_WEBHOOK_BODY_BYTES);
  if (!boundedBody.ok) {
    return Response.json({ error: "payload_too_large" }, { status: 413 });
  }
  const db = indexDbPrimary(env);
  const row = await db
    .prepare(`SELECT environment_id, hostname FROM endpoints_by_key WHERE endpoint_key = ?`)
    .bind(endpointKey)
    .first<{ environment_id: string; hostname: string }>();
  if (!row) {
    return Response.json({ error: "hook_not_found" }, { status: 404 });
  }

  const edgeStub = getEnvEdgeStub(env, row.environment_id, hint);
  const targetPath = `/api/hooks/${rawHookId}/${rawToken}${url.search}`;
  const bodyBytes = boundedBody.bytes;
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    const lower = k.toLowerCase();
    if (
      lower !== "host" &&
      lower !== "cookie" &&
      lower !== INTERNAL_HEADER &&
      !lower.startsWith("cf-") &&
      !lower.startsWith("x-forwarded-")
    ) {
      headers[lower] = v;
    }
  });
  const deliveryId = randomBase64Url(16);
  headers["x-t3-relay-delivery-id"] = deliveryId;
  headers["x-t3-relay-received-at"] = new Date().toISOString();

  const forwarded = await edgeStub.fetch(
    new Request(`https://${row.hostname}${targetPath}`, {
      method: request.method,
      headers,
      body:
        request.method === "GET" || request.method === "HEAD"
          ? null
          : (bodyBytes.buffer.slice(
              bodyBytes.byteOffset,
              bodyBytes.byteOffset + bodyBytes.byteLength,
            ) as ArrayBuffer),
    }),
  );
  if (
    forwarded.status === 530 ||
    forwarded.status === 502 ||
    forwarded.status === 503 ||
    forwarded.status === 504
  ) {
    await forwarded.body?.cancel().catch(() => {});
    const holdRes = await edgeStub.fetch("https://edge.internal/internal/hooks/hold", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_HEADER]: "1",
      },
      body: JSON.stringify({
        id: deliveryId,
        endpointKey,
        method: request.method,
        pathWithSearch: targetPath,
        headers,
        bodyBase64: NodeBuffer.Buffer.from(bodyBytes).toString("base64"),
      }),
    });
    const holdData = (await holdRes.json().catch(() => ({ stored: false }))) as {
      readonly stored?: boolean;
    };
    if (!holdRes.ok || !holdData.stored) {
      return Response.json(
        { ok: false, error: "environment_offline" },
        {
          status: 503,
          headers: {
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox; default-src 'none'",
          },
        },
      );
    }
    return Response.json(
      { ok: true, held: true, deliveryId },
      {
        status: 202,
        headers: {
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'",
        },
      },
    );
  }
  return new Response(forwarded.body, {
    status: forwarded.status,
    headers: {
      "content-type": forwarded.headers.get("content-type") ?? "application/json",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
}

export async function pruneExpiredD1Transactions(
  env: OpenConnectEnv,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<void> {
  const db = indexDbPrimary(env);
  await db.batch([
    db.prepare(`DELETE FROM oauth_auth_codes WHERE expires_at <= ?`).bind(nowSeconds),
    db.prepare(`DELETE FROM oauth_device_codes WHERE expires_at <= ?`).bind(nowSeconds),
    db.prepare(`DELETE FROM oauth_provider_states WHERE expires_at <= ?`).bind(nowSeconds),
    db.prepare(`DELETE FROM webauthn_login_challenges WHERE expires_at <= ?`).bind(nowSeconds),
  ]);
}

export default {
  fetch: createOpenConnectFetchHandler(),
  async scheduled(
    _controller: ScheduledController,
    env: OpenConnectEnv,
    _ctx: ExecutionContext,
  ): Promise<void> {
    await pruneExpiredD1Transactions(env);
  },
};
