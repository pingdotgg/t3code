import { sql as drizzleSql } from "drizzle-orm";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as Headers from "effect/http/Headers";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import { encodeOAuthScope } from "@t3tools/shared/oauthScope";
import * as HttpObservability from "@t3tools/shared/httpObservability";

import {
  RelayApi,
  RelayAgentActivityPublishProofExpiredError,
  RelayAgentActivityPublishProofInvalidError,
  RelayAgentActivityPublishRateLimitedError,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayAccessTokenType,
  RelayDpopClientAuth,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
  RelayAuthInvalidError,
  type RelayAuthInvalidReason,
  type RelayDpopFailureReason,
  RelayEnvironmentAuth,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentLinkFailedError,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentLinkUnavailableError,
  RelayEnvironmentLinkLimitExceededError,
  RelayEnvironmentPrincipal,
  type RelayEnvironmentConnectRequest,
  type RelayManagedEndpointOrigin,
  RelayManagedEndpointRecoveryProofPayload,
  type RelayDpopAccessTokenScope,
  RelayInternalError,
  RelayHostRequestConflictError,
  RelayHostRequestInvalidError,
  RelayHostRequestNotFoundError,
  RelayHostRequestRateLimitedError,
  RelayMobileDeviceNotRegisteredError,
} from "@t3tools/contracts/relay";
import {
  normalizeRelayIssuer,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";

import * as DeliveryAttempts from "../agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "../agentActivity/AgentActivityRows.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as LiveActivities from "../agentActivity/LiveActivities.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as RelayConfiguration from "../Config.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import { isAgentActivityPublish, makePublishShedder } from "../agentActivity/publishShedding.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as MobileRegistrations from "../agentActivity/MobileRegistrations.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import { withSpanAttributes } from "../observability.ts";
import { isRelayHookPath, redactRelayHookUrl } from "../hooks/HookForwarder.ts";
import * as RelayDb from "../db.ts";

// Delegated IDs exceed the router's default 100-character limit; match the environment server.
export const RELAY_HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

const appendRelayCredentialResponseHeaders = HttpEffect.appendPreResponseHandler(
  (_request, response) =>
    Effect.succeed(
      HttpServerResponse.setHeaders(response, {
        "cache-control": "no-store",
        pragma: "no-cache",
      }),
    ),
);

// T3 Code hosts never retry sooner than Retry-After, so during a Cloudflare
// rate limit they wait out the pause instead of retrying into it.
const appendCloudflareRetryAfter = (error: unknown) => {
  const retryAfterMillis = ManagedEndpointProvider.cloudflareRetryAfterMillis(error);
  if (retryAfterMillis === undefined) return Effect.void;
  const seconds = String(Math.max(1, Math.ceil(retryAfterMillis / 1000)));
  return HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "retry-after", seconds)),
  );
};

const appendRelayDpopChallengeHeader = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    response.status === 401
      ? HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")
      : response,
  ),
);

const appendRelayTraceContextResponseHeader = Effect.gen(function* () {
  const span = yield* Effect.currentParentSpan;
  if (span._tag !== "Span") {
    return;
  }
  const traceparent = HttpTraceContext.toHeaders(span).traceparent;
  if (traceparent === undefined) {
    return;
  }
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "traceparent", traceparent)),
  );
}).pipe(Effect.ignore);

const relayCorsMiddleware = HttpMiddleware.cors({
  allowedMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["authorization", "b3", "traceparent", "content-type", "dpop"],
  exposedHeaders: ["traceparent", "www-authenticate"],
  maxAge: 86_400,
});

export const layerCors = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    httpEffect: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      HttpServerRequest.HttpServerRequest | R
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (isRelayHookPath(request.url)) {
      return yield* httpEffect;
    }
    return yield* relayCorsMiddleware(httpEffect);
  }),
  { global: true },
);

export const layerNotFoundRoute = HttpRouter.add(
  "*",
  "/*",
  HttpServerResponse.empty({ status: 404 }),
);

export const layerDocsRedirectRoute = HttpRouter.add(
  "GET",
  "/",
  HttpServerResponse.redirect("/docs"),
);

// Finish before the mobile client's 10 s timeout so request cancellation cannot discard unexported spans.
const RELAY_REQUEST_DEADLINE_MS = 9_000;
/** Allow body reading, upstream wait, and inbox hold; an API-sized deadline would drop held webhooks. */
const RELAY_HOOK_REQUEST_DEADLINE_MS = 25_000;

const relayRequestDeadline = <E, R>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
  deadlineMs = RELAY_REQUEST_DEADLINE_MS,
) =>
  httpEffect.pipe(
    Effect.timeoutOption(Duration.millis(deadlineMs)),
    Effect.flatMap(
      Option.match({
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* Effect.logError("relay request exceeded deadline", {
            "http.method": request.method,
            "http.url": request.url,
            "relay.request.deadline_ms": deadlineMs,
          });
          yield* Effect.annotateCurrentSpan({
            "relay.request.deadline_exceeded": true,
          });
          return HttpServerResponse.jsonUnsafe(
            { error: "relay_request_deadline_exceeded" },
            { status: 504 },
          );
        }),
        onSome: Effect.succeed,
      }),
    ),
  );

// Shared by every request in the isolate.
const shedSlowPublishes = makePublishShedder();

const publishShedResponse = Effect.gen(function* () {
  yield* Effect.annotateCurrentSpan({ "relay.agent_activity.shed": true });
  const retryAfterSeconds = AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds;
  return yield* HttpServerResponse.schemaJson(RelayAgentActivityPublishRateLimitedError)(
    new RelayAgentActivityPublishRateLimitedError({
      code: "agent_activity_publish_rate_limited",
      retryAfterSeconds,
      traceId: yield* currentTraceId,
    }),
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );
}).pipe(Effect.orDie);

const PRIVATE_REQUEST_HEADER =
  /^(user-agent|cf-connecting-ip|cf-connecting-ipv6|cf-pseudo-ipv4|x-forwarded-for|x-real-ip|true-client-ip|forwarded)$/i;
const SENDER_TRACE_HEADER = /^(traceparent|tracestate|b3|x-b3-.*)$/i;

// Where the request entered Cloudflare's network. The Worker runs near its
// database, not at this edge, so these are the only way to split relay
// latency by where users are.
const annotateRelayEdgeLocation = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const cf: unknown = request.source instanceof Request ? Reflect.get(request.source, "cf") : null;
  if (typeof cf !== "object" || cf === null) return;
  const attributes: Record<string, string> = {};
  for (const key of ["colo", "country", "continent"] as const) {
    const value: unknown = Reflect.get(cf, key);
    if (typeof value === "string" && value) attributes[`relay.edge.${key}`] = value;
  }
  yield* Effect.annotateCurrentSpan(attributes);
});

// The method-named server span is created below; this wrapper must not add another span.
const traceRelayHttpRequest = Effect.fnUntraced(function* <E, R>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const isHook = isRelayHookPath(request.url);
  // The span sees a copy of the request without the caller's address or user agent: the edge
  // location above is enough to tell where users are. Hook URLs carry a secret token, so their
  // copy is redacted too, and a webhook sender's trace context is dropped so it cannot pick the
  // trace our relay and environment spans land in. The route still receives the original.
  const spanRequest = request.modify({
    remoteAddress: Option.none(),
    headers: Headers.removeMany(
      request.headers,
      Object.keys(request.headers).filter(
        (name) => PRIVATE_REQUEST_HEADER.test(name) || (isHook && SENDER_TRACE_HEADER.test(name)),
      ),
    ),
    ...(isHook ? { url: redactRelayHookUrl(request.url) } : {}),
  });
  const respond = relayRequestDeadline(
    httpEffect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
    isHook ? RELAY_HOOK_REQUEST_DEADLINE_MS : RELAY_REQUEST_DEADLINE_MS,
  );
  return yield* HttpMiddleware.tracer(
    annotateRelayEdgeLocation.pipe(
      Effect.andThen(appendRelayTraceContextResponseHeader),
      Effect.andThen(
        isAgentActivityPublish(request) ? shedSlowPublishes(respond, publishShedResponse) : respond,
      ),
    ),
  ).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, spanRequest),
    Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => false),
    // HttpMiddleware finalizes its span on the dispatcher; do not close a request-scoped exporter first.
    Effect.ensuring(Effect.yieldNow),
  );
});

const layerWebhookHeaderRedaction = Layer.effect(
  Headers.CurrentRedactedNames,
  Effect.map(Headers.CurrentRedactedNames, (names) => [
    ...names,
    /signature/i,
    /token/i,
    /secret/i,
    /key/i,
    /auth/i,
  ]),
);

export const traceRelayHttpRequestWith = <E, R, LayerError, LayerRequirements>(
  httpEffect: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
  tracerLayer: Layer.Layer<never, LayerError, LayerRequirements>,
) =>
  traceRelayHttpRequest(httpEffect).pipe(
    Effect.provide(
      Layer.merge(
        tracerLayer,
        layerWebhookHeaderRedaction.pipe(Layer.provide(HttpObservability.layer)),
      ),
    ),
  );

export const withoutCapturedParentSpan = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.withFiber((fiber) => {
    const context = fiber.context;
    // HttpApiBuilder captures its build context for route handlers; an event parent would outlive export.
    fiber.setContext(Context.omit(Tracer.ParentSpan)(context));
    return effect.pipe(Effect.ensuring(Effect.sync(() => fiber.setContext(context))));
  });

export const layerClientAuth = Layer.effect(
  RelayClientAuth,
  Effect.gen(function* () {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    return {
      clientBearer: Effect.fn("relay.auth.client.bearer")(function* (httpEffect, { credential }) {
        const token = readHttpAuthorizationCredential(credential);
        const verified = yield* verifyRelayClientBearerToken(config, identityProvider, token).pipe(
          Effect.tapError((error) =>
            Effect.annotateCurrentSpan(
              "relay.auth.clerk_verification_failure",
              clerkVerificationFailureReason(error.cause),
            ),
          ),
          Effect.catch(() => relayAuthInvalidError("invalid_bearer")),
        );
        if (!verified.sub) {
          yield* Effect.annotateCurrentSpan({
            "relay.auth.clerk_verification_failure": "missing_subject",
          });
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": verified.mode,
          "relay.auth.subject": verified.sub,
        });

        return yield* httpEffect.pipe(
          withSpanAttributes({ "user.id": verified.sub }),
          Effect.provideService(RelayClientPrincipal, {
            userId: verified.sub,
            token,
          }),
        );
      }),
    };
  }),
);

export const layerEnvironmentAuth = Layer.effect(
  RelayEnvironmentAuth,
  Effect.gen(function* () {
    const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
    return {
      environmentBearer: Effect.fn("relay.auth.environment.bearer")(function* (
        httpEffect,
        { credential },
      ) {
        const token = readHttpAuthorizationCredential(credential);
        const principal = yield* credentials.authenticate(token).pipe(
          Effect.catchTags({
            EnvironmentCredentialAuthenticatePersistenceError: () =>
              relayInternalErrorResponse("persistence_failed"),
          }),
        );
        if (principal._tag === "None") {
          return yield* relayAuthInvalidError("not_authorized");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "environment_credential",
        });
        return yield* httpEffect.pipe(
          withSpanAttributes({
            "relay.environment_id": principal.value.environmentId,
          }),
          Effect.provideService(RelayEnvironmentPrincipal, principal.value),
        );
      }),
    };
  }),
);

export const layerDpopClientAuth = Layer.effect(
  RelayDpopClientAuth,
  Effect.gen(function* () {
    const relayTokens = yield* RelayTokens.RelayTokens;
    return {
      relayDpop: Effect.fn("relay.auth.dpop_client")(function* (httpEffect, { credential }) {
        yield* appendRelayDpopChallengeHeader;
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!isDpopAuthorizationHeader(request.headers.authorization)) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        const token = readHttpAuthorizationCredential(credential);
        const verified = yield* relayTokens.verifyDpopAccessToken({ token });
        if (!verified) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "dpop",
          "relay.auth.subject": verified.sub,
        });
        return yield* httpEffect.pipe(
          withSpanAttributes({ "user.id": verified.sub }),
          Effect.provideService(RelayClientPrincipal, {
            userId: verified.sub,
            token,
            proofKeyThumbprint: verified.cnf.jkt,
            dpopScopes: verified.scope,
          }),
        );
      }),
    };
  }),
);

function isDpopAuthorizationHeader(value: string | undefined): boolean {
  return /^DPoP +/iu.test(value ?? "");
}

function readHttpAuthorizationCredential(credential: Redacted.Redacted<string>): string {
  // Effect beta.73 leaves the scheme separator in decoded HTTP credentials.
  return Redacted.value(credential).trimStart();
}

export const layerMetadataApi = HttpApiBuilder.group(
  RelayApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const settings = yield* RelayConfiguration.RelayConfiguration;
    const issuer = normalizeRelayIssuer(settings.relayIssuer);
    const scopes = [
      RelayEnvironmentConnectScope,
      RelayEnvironmentStatusScope,
      RelayMobileRegistrationScope,
    ] as const;
    const cloudMint = yield* CloudMintSigner.CloudMintSigner;
    return handlers
      .handle(
        "cloudMintKeys",
        Effect.fn("relay.api.cloudMintKeys")(function* () {
          // A cached list could hide a successor or a retirement past a signing cutover.
          yield* appendRelayCredentialResponseHeaders;
          return { manifests: yield* cloudMint.manifests };
        }),
      )
      .handle("authorizationServer", () =>
        Effect.succeed({
          issuer,
          token_endpoint: `${issuer}/v1/client/dpop-token`,
          grant_types_supported: ["urn:ietf:params:oauth:grant-type:token-exchange"],
          token_endpoint_auth_methods_supported: ["none"],
          dpop_signing_alg_values_supported: ["ES256"],
          scopes_supported: scopes,
        }),
      )
      .handle("protectedResource", () =>
        Effect.succeed({
          resource: issuer,
          authorization_servers: [issuer],
          scopes_supported: scopes,
          dpop_bound_access_tokens_required: true,
          dpop_signing_alg_values_supported: ["ES256"],
        }),
      );
  }),
);

export const layerHealthApi = HttpApiBuilder.group(
  RelayApi,
  "health",
  Effect.fnUntraced(function* (handlers) {
    const db = yield* RelayDb.RelayDb;
    return handlers.handle(
      "health",
      Effect.fn("relay.api.health")(
        function* () {
          yield* db.execute(drizzleSql`SELECT 1`);
          return { ok: true, service: "relay" as const };
        },
        Effect.catch(() => relayInternalErrorResponse("database_unavailable")),
      ),
    );
  }),
);

/** The revoked link's tunnel, or false when that link is gone. */
const revokeEnvironmentLinkRecord = Effect.fn("relay.api.client.revokeEnvironmentLinkRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly linkedAt: string;
  }) {
    const transactions = yield* RelayDb.RelayTransactions;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    return yield* transactions.withTransaction(
      Effect.gen(function* () {
        if (!(yield* links.revokeForUser(input))) return false;
        yield* credentials.revokeForEnvironmentPublicKey({
          environmentId: input.environmentId,
          environmentPublicKey: input.environmentPublicKey,
        });
        // With the revocation, because a restarting host can renew the link with a new tunnel up
        // to then. After it, a renewal removes its own.
        return { tunnel: yield* managedEndpointProvider.prepareDeprovision(input) };
      }),
    );
  },
);

export const unlinkEnvironmentRecord = Effect.fn("relay.api.client.unlinkEnvironmentRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly managedEndpointNamespace?: string | undefined;
    /** The link the user saw. One made since then stays. */
    readonly linkedAt?: string | undefined;
  }) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const key = { userId: input.userId, environmentId: input.environmentId };
    let deprovisionTarget = yield* managedEndpointProvider.prepareDeprovision(key);
    const link = yield* links.getForUser(key);
    // Also with no link: one being made right now already has its tunnel.
    if (input.linkedAt !== undefined && link?.linkedAt !== input.linkedAt) return false;
    if (link !== null) {
      const revoked = yield* revokeEnvironmentLinkRecord({ ...link, userId: input.userId });
      // Unlinked or linked again since it was read, by a request that owns its tunnel now.
      if (revoked === false) return false;
      deprovisionTarget = revoked.tunnel;
    }
    // Cleared before teardown, which can fail: a later link under another key shares this inbox.
    const endpointKey =
      deprovisionTarget && input.managedEndpointNamespace
        ? HeldHooks.endpointKeyForTunnelName(
            input.managedEndpointNamespace,
            deprovisionTarget.tunnelName,
          )
        : null;
    if (endpointKey !== null) {
      const inbox = yield* HookInbox.HookInbox;
      yield* inbox.clear({ endpointKey }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not clear held webhook requests", {
            environmentId: input.environmentId,
            errorTag: error._tag,
          }),
        ),
      );
    }
    // Deprovision after revocation commits; retry even if already revoked to finish failed Cloudflare cleanup.
    // Forced: an online host keeps its connector up, and Cloudflare refuses to delete its tunnel.
    const deprovisioned = yield* managedEndpointProvider.deprovision({
      ...key,
      target: deprovisionTarget,
      forceDisconnect: true,
    });
    const tunnelId = deprovisionTarget?.tunnelId;
    if (!deprovisioned && tunnelId) {
      const retryTarget = yield* managedEndpointProvider.prepareDeprovision(key);
      // A new tunnel belongs to a link being made right now, which is not saved yet.
      if (retryTarget?.tunnelId === tunnelId && (yield* links.getForUser(key)) === null) {
        yield* managedEndpointProvider.deprovision({
          ...key,
          target: retryTarget,
          forceDisconnect: true,
        });
      }
    }
    return link !== null;
  },
);

type EnvironmentTunnelRecoveryProofInput = {
  readonly proof: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
} & (
  | {
      readonly action: "register";
      readonly tunnelId: string;
      readonly origin: RelayManagedEndpointOrigin;
    }
  | { readonly action: "recover"; readonly origin: RelayManagedEndpointOrigin }
);

export const verifyEnvironmentTunnelRecoveryProof = Effect.fn(
  "relay.api.server.verifyEnvironmentTunnelRecoveryProof",
)(function* (input: EnvironmentTunnelRecoveryProofInput) {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const verified = yield* verifyRelayJwt(RelayManagedEndpointRecoveryProofPayload, {
    publicKey: input.environmentPublicKey,
    token: input.proof,
    typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
    issuer: `t3-env:${input.environmentId}`,
    audience: normalizeRelayIssuer(config.relayIssuer),
  }).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- auth failure; the response must not say why the proof was rejected
    Effect.mapError(() => new HttpApiError.Unauthorized({})),
  );

  if (
    verified.environmentId !== input.environmentId ||
    verified.sub !== input.environmentId ||
    verified.cloudUserId !== input.userId ||
    verified.action !== input.action
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  if (input.action === "register") {
    if (
      verified.action !== "register" ||
      verified.tunnelId !== input.tunnelId ||
      verified.origin.localHttpHost !== input.origin.localHttpHost ||
      verified.origin.localHttpPort !== input.origin.localHttpPort
    ) {
      return yield* new HttpApiError.Unauthorized({});
    }
    return { dnsMissing: false };
  }
  if (
    verified.action !== "recover" ||
    verified.origin.localHttpHost !== input.origin.localHttpHost ||
    verified.origin.localHttpPort !== input.origin.localHttpPort
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  return { dnsMissing: verified.dnsMissing === true };
});

/** Whether the machine's link stands with its tunnel turned off, which must not read as removed. */
const isTunnelOff = (
  link: EnvironmentLinks.RelayLinkedEnvironmentRecord | null,
  environmentPublicKey: string,
) =>
  link?.environmentPublicKey === environmentPublicKey &&
  link.directAccess &&
  link.endpoint.providerKind !== "cloudflare_tunnel";

export const registerEnvironmentTunnelRecovery = Effect.fn(
  "relay.api.server.registerEnvironmentTunnelRecovery",
)(function* (input: {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly tunnelId: string;
  readonly origin: RelayManagedEndpointOrigin;
}) {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const link = yield* links.getForUser({
    userId: input.userId,
    environmentId: input.environmentId,
  });
  if (isTunnelOff(link, input.environmentPublicKey)) return { status: "tunnel_off" as const };
  if (
    link === null ||
    link.environmentPublicKey !== input.environmentPublicKey ||
    link.endpoint.providerKind !== "cloudflare_tunnel"
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }
  const status = yield* managedEndpointProvider.reconcileOrigin({
    userId: input.userId,
    environmentId: input.environmentId,
    tunnelId: input.tunnelId,
    origin: input.origin,
    endpoint: link.endpoint,
  });
  if (status === "recovery_required") {
    return { status };
  }
  if (!(yield* allocations.enableRecovery(input))) {
    if (isTunnelOff(yield* links.getForUser(input), input.environmentPublicKey)) {
      return { status: "tunnel_off" as const };
    }
    return yield* new HttpApiError.Unauthorized({});
  }
  return { status };
});

export const recoverEnvironmentTunnelRecord = Effect.fn(
  "relay.api.server.recoverEnvironmentTunnelRecord",
)(function* (input: {
  readonly userId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly origin: RelayManagedEndpointOrigin;
  readonly dnsMissing: boolean;
}) {
  yield* Effect.annotateCurrentSpan({ "relay.managed_endpoint.dns_missing": input.dnsMissing });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const link = yield* links.getForUser({
    userId: input.userId,
    environmentId: input.environmentId,
  });
  if (link !== null && isTunnelOff(link, input.environmentPublicKey)) {
    return { endpoint: link.endpoint, endpointRuntime: null };
  }
  if (
    link === null ||
    link.environmentPublicKey !== input.environmentPublicKey ||
    link.endpoint.providerKind !== "cloudflare_tunnel"
  ) {
    return yield* new HttpApiError.Unauthorized({});
  }

  const owner = { userId: input.userId, environmentId: input.environmentId };
  // The tunnel can be turned off, or its machine unlinked, while it is recovered.
  const discardIfOff = Effect.gen(function* () {
    const target = yield* managedEndpointProvider.prepareDeprovision(owner);
    if (target === null) return;
    const current = yield* links.getForUser(owner);
    if (current?.endpoint.providerKind === "cloudflare_tunnel") return;
    // Forced, because its host may still be connected to it, and nothing else uses it.
    yield* managedEndpointProvider.deprovision({ ...owner, target, forceDisconnect: true });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Failed to clean up a tunnel after its managed link was removed", {
        ...owner,
        cause,
      }),
    ),
  );
  const recovered = yield* managedEndpointProvider
    .provision({
      ...owner,
      origin: input.origin,
      // Reuse trusts the stored DNS record; a full provision restores it on the same tunnel.
      reuseReadyTunnel: !input.dnsMissing,
    })
    .pipe(Effect.tapError(() => discardIfOff));
  const recoveredTunnelId = recovered.runtime.tunnelId;
  if (
    recoveredTunnelId === undefined ||
    recovered.endpoint.httpBaseUrl !== link.endpoint.httpBaseUrl ||
    recovered.endpoint.wsBaseUrl !== link.endpoint.wsBaseUrl
  ) {
    if (recoveredTunnelId !== undefined) {
      yield* managedEndpointProvider
        .release({
          userId: input.userId,
          environmentId: input.environmentId,
          expectedTunnelId: recoveredTunnelId,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to clean up a tunnel with a mismatched endpoint", {
              userId: input.userId,
              environmentId: input.environmentId,
              tunnelId: recoveredTunnelId,
              cause,
            }),
          ),
        );
    }
    return yield* new HttpApiError.Unauthorized({});
  }

  const enabled = yield* allocations.enableRecovery({
    userId: input.userId,
    environmentId: input.environmentId,
    tunnelId: recoveredTunnelId,
    environmentPublicKey: input.environmentPublicKey,
    origin: input.origin,
  });
  if (!enabled) {
    yield* discardIfOff;
    const current = yield* links.getForUser(owner);
    if (current !== null && isTunnelOff(current, input.environmentPublicKey)) {
      return { endpoint: current.endpoint, endpointRuntime: null };
    }
    return yield* new HttpApiError.Unauthorized({});
  }
  return {
    endpoint: recovered.endpoint,
    endpointRuntime: recovered.runtime,
  };
});

export const layerMobileApi = HttpApiBuilder.group(
  RelayApi,
  "mobile",
  Effect.fnUntraced(function* (handlers) {
    const registrations = yield* MobileRegistrations.MobileRegistrations;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    return handlers
      .handle(
        "registerDevice",
        Effect.fn("relay.api.mobile.registerDevice")(function* (args) {
          const { payload } = args;
          const { userId, token } = yield* RelayClientPrincipal;
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.registerDevice({ userId, payload });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      )
      .handle(
        "registerLiveActivity",
        Effect.fn("relay.api.mobile.registerLiveActivity")(
          function* (args) {
            const { payload } = args;
            const { userId, token } = yield* RelayClientPrincipal;
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
            yield* requireDpopThumbprint(proofKeyThumbprint, {
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            return yield* registrations.registerLiveActivity({ userId, payload });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags({
            LiveActivityDeviceNotRegisteredError: (_error, traceId) =>
              new RelayMobileDeviceNotRegisteredError({
                code: "mobile_device_not_registered",
                traceId,
              }),
          }),
        ),
      )
      .handle(
        "getAgentActivitySnapshot",
        Effect.fn("relay.api.mobile.getAgentActivitySnapshot")(function* () {
          const { userId, token } = yield* RelayClientPrincipal;
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.getAgentActivitySnapshot({ userId });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      )
      .handle(
        "unregisterDevice",
        Effect.fn("relay.api.mobile.unregisterDevice")(function* (args) {
          const { params } = args;
          const { userId, token } = yield* RelayClientPrincipal;
          const proofKeyThumbprint = yield* requireDpopPrincipalScope("mobile:registration");
          yield* requireDpopThumbprint(proofKeyThumbprint, {
            expectedAccessToken: token,
          }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
          return yield* registrations.unregisterDevice({ userId, deviceId: params.deviceId });
        }, mapRelayCommonApiErrors("invalid_dpop")),
      );
  }),
);

const environmentLinkErrorCases = {
  EnvironmentLinkCountExceeded: (
    _error: EnvironmentLinker.EnvironmentLinkCountExceeded,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "too_many_environments",
      traceId,
    }),
  EnvironmentLinkProofExpired: (
    _error: EnvironmentLinker.EnvironmentLinkProofExpired,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofExpiredError({
      code: "environment_link_proof_expired",
      traceId,
    }),
  EnvironmentLinkProofInvalid: (
    linkError: EnvironmentLinker.EnvironmentLinkProofInvalid,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofInvalidError({
      code: "environment_link_proof_invalid",
      reason: linkError.reason,
      traceId,
    }),
  ManagedEndpointProvisioningNotConfigured: (
    _error: ManagedEndpointProvider.ManagedEndpointProvisioningNotConfigured,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_not_configured",
      traceId,
    }),
  ManagedEndpointProvisioningFailed: (
    error: ManagedEndpointProvider.ManagedEndpointProvisioningFailed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_provisioning_failed",
      provisioningStage: error.stage,
      traceId,
    }),
  ManagedEndpointOriginNotAllowed: (
    _error: ManagedEndpointProvider.ManagedEndpointOriginNotAllowed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkProofInvalidError({
      code: "environment_link_proof_invalid",
      reason: "origin_not_allowed",
      traceId,
    }),
  ManagedEndpointDeprovisioningFailed: (
    _error: ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkUnavailableError({
      code: "environment_link_unavailable",
      reason: "managed_endpoint_provisioning_failed",
      traceId,
    }),
  ManagedTunnelLimitExceeded: (
    limitError: ManagedTunnelLimits.ManagedTunnelLimitExceeded,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkLimitExceededError({
      code: "environment_link_limit_exceeded",
      maxTunnels: limitError.maxTunnels,
      traceId,
    }),
  EnvironmentLinkUpsertPersistenceError: (
    _error: EnvironmentLinks.EnvironmentLinkUpsertPersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "link_persistence_failed",
      traceId,
    }),
  EnvironmentCredentialCreatePersistenceError: (
    _error: EnvironmentCredentials.EnvironmentCredentialCreatePersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "credential_persistence_failed",
      traceId,
    }),
  DpopProofReplayPersistenceError: (
    _error: DpopProofs.DpopProofReplayPersistenceError,
    traceId: string,
  ) =>
    new RelayEnvironmentLinkFailedError({
      code: "environment_link_failed",
      reason: "replay_persistence_failed",
      traceId,
    }),
} as const;

const hostRequestErrorCases = {
  HostRequestInvalid: (error: HostRequests.HostRequestInvalid, traceId: string) =>
    new RelayHostRequestInvalidError({
      code: "host_request_invalid",
      reason: error.reason,
      traceId,
    }),
  HostRequestNotFound: (_error: HostRequests.HostRequestNotFound, traceId: string) =>
    new RelayHostRequestNotFoundError({ code: "host_request_not_found", traceId }),
  HostRequestConflict: (error: HostRequests.HostRequestConflict, traceId: string) =>
    new RelayHostRequestConflictError({
      code: "host_request_conflict",
      status: error.status,
      traceId,
    }),
  HostRequestRateLimited: (_error: HostRequests.HostRequestRateLimited, traceId: string) =>
    new RelayHostRequestRateLimitedError({ code: "host_request_rate_limited", traceId }),
  HostRequestPersistenceError: (
    _error: HostRequests.HostRequestPersistenceError,
    traceId: string,
  ) =>
    new RelayInternalError({
      code: "internal_error",
      reason: "persistence_failed",
      traceId,
    }),
} as const;

const clientHostRequestErrorCases = {
  ...hostRequestErrorCases,
  HostRequestDirectoryError: (_error: HostRequests.HostRequestDirectoryError, traceId: string) =>
    new RelayInternalError({
      code: "internal_error",
      reason: "upstream_unavailable",
      traceId,
    }),
} as const;

/** What the relay saw of the caller's network. Never the address itself. */
const observedHostNetwork = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const cf: unknown = request.source instanceof Request ? Reflect.get(request.source, "cf") : null;
  if (typeof cf !== "object" || cf === null) return null;
  const read = (key: string) => {
    const value: unknown = Reflect.get(cf, key);
    return typeof value === "string" && value.length > 0 ? value.slice(0, 128) : null;
  };
  return { country: read("country"), city: read("city"), asOrganization: read("asOrganization") };
});

export const layerHostEnrollmentApi = HttpApiBuilder.group(
  RelayApi,
  "hostEnrollment",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const hostRequests = yield* HostRequests.HostRequests;
    const rateLimiter = yield* HostRequests.HostRequestRateLimiter;
    return handlers
      .handle(
        "createHostRequest",
        Effect.fn("relay.api.host.createHostRequest")(
          function* ({ payload }) {
            yield* appendRelayCredentialResponseHeaders;
            const request = yield* HttpServerRequest.HttpServerRequest;
            const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
            if (!(yield* rateLimiter.allowCreate(clientIp))) {
              yield* HttpEffect.appendPreResponseHandler((_request, response) =>
                Effect.succeed(
                  HttpServerResponse.setHeader(
                    response,
                    "retry-after",
                    String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
                  ),
                ),
              );
              return yield* new HostRequests.HostRequestRateLimited({});
            }
            return yield* hostRequests.create({
              clientIp,
              proof: payload.proof,
              observed: yield* observedHostNetwork,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "pollHostRequest",
        Effect.fn("relay.api.host.pollHostRequest")(
          function* ({ params, payload }) {
            yield* appendRelayCredentialResponseHeaders;
            return yield* hostRequests.poll({
              requestId: params.requestId,
              proof: payload.proof,
              observed: yield* observedHostNetwork,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "cancelHostRequest",
        Effect.fn("relay.api.host.cancelHostRequest")(
          function* ({ params, payload }) {
            return yield* hostRequests.cancel({
              requestId: params.requestId,
              proof: payload.proof,
            });
          },
          mapErrorTags(hostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "linkHostRequest",
        Effect.fn("relay.api.host.linkHostRequest")(
          function* ({ params, payload }) {
            yield* appendRelayCredentialResponseHeaders;
            const result = yield* hostRequests.link({
              requestId: params.requestId,
              proof: payload.proof,
            });
            return {
              ok: true,
              ...result,
              relayIssuer: config.relayIssuer,
              cloudMintPublicKey: config.cloudMintPublicKey,
            };
          },
          Effect.tapError(appendCloudflareRetryAfter),
          mapErrorTags({ ...environmentLinkErrorCases, ...hostRequestErrorCases }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      );
  }),
);

export const layerClientApi = HttpApiBuilder.group(
  RelayApi,
  "client",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const random = yield* SecureRandom.SecureRandom;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const linker = yield* EnvironmentLinker.EnvironmentLinker;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const devices = yield* Devices.Devices;
    const t3Chat = yield* T3ChatAccounts.T3ChatAccounts;
    const tunnelLimits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    const hostRequests = yield* HostRequests.HostRequests;
    return handlers
      .handle(
        "listHostRequests",
        Effect.fn("relay.api.client.listHostRequests")(
          function* () {
            const { userId } = yield* RelayClientPrincipal;
            return { requests: yield* hostRequests.list(userId) };
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "approveHostRequest",
        Effect.fn("relay.api.client.approveHostRequest")(
          function* ({ params, payload }) {
            const { userId } = yield* RelayClientPrincipal;
            return yield* hostRequests.approve({
              userId,
              requestId: params.requestId,
              hostKeyThumbprint: payload.hostKeyThumbprint,
            });
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "rejectHostRequest",
        Effect.fn("relay.api.client.rejectHostRequest")(
          function* ({ params }) {
            const { userId } = yield* RelayClientPrincipal;
            return yield* hostRequests.reject({ userId, requestId: params.requestId });
          },
          mapErrorTags(clientHostRequestErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "listEnvironments",
        Effect.fn("relay.api.client.listEnvironments")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          const environments = yield* links.listForUser({ userId });
          return {
            environments: environments.filter(
              ({ endpoint, directAccess }) =>
                endpoint.providerKind === "cloudflare_tunnel" || !directAccess,
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listEnvironmentsV2",
        Effect.fn("relay.api.client.listEnvironmentsV2")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          return { environments: yield* links.listForUser({ userId }) };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "turnOffEnvironmentTunnel",
        Effect.fn("relay.api.client.turnOffEnvironmentTunnel")(function* ({ params }) {
          const { userId } = yield* RelayClientPrincipal;
          const ok = yield* turnOffEnvironmentTunnelRecord({
            userId,
            environmentId: params.environmentId,
          }).pipe(
            Effect.catchTags({
              ManagedEndpointDeprovisioningFailed: () =>
                relayInternalErrorResponse("upstream_unavailable"),
            }),
          );
          return { ok };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listDevices",
        Effect.fn("relay.api.client.listDevices")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const registered = yield* devices.listForUser({ userId });
          return {
            devices: registered.flatMap((device) =>
              device.platform === "ios" && device.iosMajorVersion !== null
                ? [{ ...device, platform: "ios" as const, iosMajorVersion: device.iosMajorVersion }]
                : [],
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listDevicesV2",
        Effect.fn("relay.api.client.listDevicesV2")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          return { devices: yield* devices.listForUser({ userId }) };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "linkEnvironment",
        Effect.fn("relay.api.client.linkEnvironment")(
          function* (args) {
            const { payload } = args;
            yield* appendRelayCredentialResponseHeaders;
            const { userId } = yield* RelayClientPrincipal;
            const result = yield* linker.link({ userId, request: payload });
            return {
              ok: true,
              cloudUserId: userId,
              environmentId: result.environmentId,
              endpoint: result.endpoint,
              endpointRuntime: result.endpointRuntime,
              relayIssuer: config.relayIssuer,
              environmentCredential: result.environmentCredential,
              cloudMintPublicKey: config.cloudMintPublicKey,
              directAccess: result.directAccess,
              ...(result.tunnelLimitReached === undefined
                ? {}
                : { tunnelLimitReached: result.tunnelLimitReached }),
            };
          },
          Effect.tapError(appendCloudflareRetryAfter),
          mapErrorTags(environmentLinkErrorCases),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "handOverEnvironmentTunnel",
        Effect.fn("relay.api.client.handOverEnvironmentTunnel")(function* ({ params, payload }) {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const linked = yield* links.getWithAllocationForUser({
            userId,
            environmentId: params.environmentId,
          });
          if (!linked?.link.directAccess) return { ok: false };
          const tunnelId = linked.allocation?.tunnelId;
          if (!tunnelId) return { ok: true };
          const now = yield* DateTime.now;
          const expiresAt = DateTime.addDuration(now, RelayTokens.TUNNEL_HANDOVER_TTL);
          const handover = yield* relayTokens
            .issueTunnelHandover({
              userId,
              from: params.environmentId,
              tunnelId,
              to: payload.to,
              jti: yield* random.uuidV4(),
              issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
              expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          return { ok: true, handover };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "createEnvironmentLinkChallenge",
        Effect.fn("relay.api.client.createEnvironmentLinkChallenge")(function* (args) {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const now = yield* DateTime.now;
          const expiresAt = DateTime.add(now, { minutes: 5 });
          const jti = yield* random.uuidV4();
          const challenge = yield* relayTokens
            .issueLinkChallenge({
              userId,
              request: args.payload,
              jti,
              issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
              expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          return { challenge, expiresAt: DateTime.formatIso(expiresAt), directAccess: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "unlinkEnvironment",
        Effect.fn("relay.api.client.unlinkEnvironment")(function* (args) {
          const { params, query } = args;
          const { userId } = yield* RelayClientPrincipal;
          const unlinked = yield* unlinkEnvironmentRecord({
            userId,
            environmentId: params.environmentId,
            managedEndpointNamespace: config.managedEndpointNamespace,
            linkedAt: query.linkedAt,
          }).pipe(
            Effect.catchTags({
              SqlError: () => relayInternalErrorResponse("internal_error"),
              ManagedEndpointDeprovisioningFailed: () =>
                relayInternalErrorResponse("upstream_unavailable"),
            }),
          );
          return { ok: unlinked };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "releaseEnvironmentTunnel",
        Effect.fn("relay.api.client.releaseEnvironmentTunnel")(function* (args) {
          const { params } = args;
          const { userId } = yield* RelayClientPrincipal;
          // False means concurrent provisioning retained the tunnel; the caller must keep its runtime config.
          const released = yield* managedEndpointProvider
            .release({
              userId,
              environmentId: params.environmentId,
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")));
          return { ok: released };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "getT3ChatLink",
        Effect.fn("relay.api.client.getT3ChatLink")(function* () {
          yield* appendRelayCredentialResponseHeaders;
          const { userId } = yield* RelayClientPrincipal;
          const link = t3Chat.available
            ? yield* t3Chat
                .getLink({ userId })
                .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")))
            : null;
          const maxTunnelsOverride = yield* tunnelLimits
            .getOverride({ userId })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          return {
            available: t3Chat.available,
            link,
            ...(maxTunnelsOverride === null ? {} : { maxTunnelsOverride }),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "createT3ChatLinkRequest",
        Effect.fn("relay.api.client.createT3ChatLinkRequest")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          const url = yield* t3Chat.createLinkUrl({ userId }).pipe(
            Effect.catchTags({
              T3ChatNotConfigured: () => relayInternalErrorResponse("internal_error"),
              ClerkUserLookupFailed: () => relayInternalErrorResponse("upstream_unavailable"),
            }),
          );
          return { url };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "unlinkT3Chat",
        Effect.fn("relay.api.client.unlinkT3Chat")(function* () {
          const { userId } = yield* RelayClientPrincipal;
          yield* t3Chat
            .unlink({ userId })
            .pipe(Effect.catch(() => relayInternalErrorResponse("upstream_unavailable")));
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      );
  }),
);

export const layerTokenApi = HttpApiBuilder.group(
  RelayApi,
  "token",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    const random = yield* SecureRandom.SecureRandom;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    const relayTokens = yield* RelayTokens.RelayTokens;
    return handlers.handle(
      "exchangeDpopAccessToken",
      Effect.fn("relay.api.token.exchangeDpopAccessToken")(function* (args) {
        yield* appendRelayCredentialResponseHeaders;
        const issuer = normalizeRelayIssuer(config.relayIssuer);
        const requestedScopes = relayTokens.resolveDpopAccessTokenScopes({
          clientId: args.payload.client_id,
          scope: args.payload.scope,
        });
        yield* Effect.annotateCurrentSpan({
          "relay.auth.mode": "clerk_bearer_token_exchange",
          "relay.oauth.client_id": args.payload.client_id,
          "relay.oauth.scopes": args.payload.scope,
        });
        if (args.payload.resource !== issuer || requestedScopes === null) {
          return yield* new HttpApiError.Unauthorized({});
        }

        const verified = yield* verifyClerkBearerToken(
          identityProvider,
          args.payload.subject_token,
        ).pipe(Effect.catch(() => relayAuthInvalidError("invalid_bearer")));
        if (!verified.sub || !hasExpectedClerkAudience(verified.aud, config.clerkJwtAudience)) {
          return yield* relayAuthInvalidError("invalid_bearer");
        }
        const proofKeyThumbprint = yield* requireDpopProof().pipe(
          Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs),
        );
        const now = yield* DateTime.now;
        const expiresAt = DateTime.addDuration(now, RelayTokens.RELAY_DPOP_ACCESS_TOKEN_TTL);
        const jti = yield* random.uuidV4();
        return {
          access_token: yield* relayTokens
            .issueDpopAccessToken({
              userId: verified.sub,
              proofKeyThumbprint,
              jti,
              issuedAtEpochSeconds: Math.floor(now.epochMilliseconds / 1_000),
              expiresAtEpochSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
              clientId: args.payload.client_id,
              scopes: requestedScopes,
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error"))),
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP" as const,
          expires_in: Duration.toSeconds(RelayTokens.RELAY_DPOP_ACCESS_TOKEN_TTL),
          scope: encodeOAuthScope(requestedScopes),
        };
      }, mapRelayCommonApiErrors("invalid_dpop")),
    );
  }),
);

const environmentConnectErrorCases = {
  EnvironmentConnectNotAuthorized: (
    error: EnvironmentConnector.EnvironmentConnectNotAuthorized,
    traceId: string,
  ) =>
    new RelayEnvironmentConnectNotAuthorizedError({
      code: "environment_connect_not_authorized",
      reason: error.reason,
      traceId,
    }),
  EnvironmentMintRequestFailed: (
    error: EnvironmentConnector.EnvironmentMintRequestFailed,
    traceId: string,
  ) =>
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      ...(error.endpointFailure ? { endpointFailure: error.endpointFailure } : {}),
      ...(error.endpointStatus ? { endpointStatus: error.endpointStatus } : {}),
      traceId,
    }),
  EnvironmentMintRequestTimedOut: (
    _error: EnvironmentConnector.EnvironmentMintRequestTimedOut,
    traceId: string,
  ) =>
    new RelayEnvironmentEndpointTimedOutError({
      code: "environment_endpoint_timed_out",
      traceId,
    }),
  EnvironmentMintResponseInvalid: (
    _error: EnvironmentConnector.EnvironmentMintResponseInvalid,
    traceId: string,
  ) =>
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_response_invalid",
      traceId,
    }),
} as const;

export const layerDpopClientApi = HttpApiBuilder.group(
  RelayApi,
  "dpopClient",
  Effect.fnUntraced(function* (handlers) {
    const connector = yield* EnvironmentConnector.EnvironmentConnector;
    const proofLimiter = yield* EnvironmentConnector.ConnectProofRateLimiter;
    const dpopProofs = yield* DpopProofs.DpopProofReplay;
    const requireConnectClient = Effect.fnUntraced(function* () {
      const { userId, token } = yield* RelayClientPrincipal;
      const proofKeyThumbprint = yield* requireDpopPrincipalScope("environment:connect");
      const clientProofKeyThumbprint = yield* requireDpopThumbprint(proofKeyThumbprint, {
        expectedAccessToken: token,
      }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
      return { userId, clientProofKeyThumbprint };
    });
    const connectInput = Effect.fnUntraced(function* (args: {
      readonly params: { readonly environmentId: string };
      readonly payload: RelayEnvironmentConnectRequest;
    }) {
      const client = yield* requireConnectClient();
      if (resolveConnectClientKeyThumbprint(args.payload) !== client.clientProofKeyThumbprint) {
        return yield* new HttpApiError.Unauthorized({});
      }
      return {
        ...client,
        environmentId: args.params.environmentId,
        ...(args.payload.deviceId ? { deviceId: args.payload.deviceId } : {}),
      };
    });
    return handlers
      .handle(
        "createConnectGrant",
        Effect.fn("relay.api.dpopClient.createConnectGrant")(
          function* (args) {
            yield* appendRelayCredentialResponseHeaders;
            return yield* connector.grant(yield* connectInput(args));
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags(environmentConnectErrorCases),
        ),
      )
      .handle(
        "verifyConnectGrant",
        Effect.fn("relay.api.dpopClient.verifyConnectGrant")(
          function* ({ params, payload }) {
            const client = yield* requireConnectClient();
            yield* connector.verifyGrant({
              ...client,
              environmentId: params.environmentId,
              answer: payload,
            });
            return { ok: true };
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags(environmentConnectErrorCases),
        ),
      )
      .handle(
        "connectEnvironment",
        Effect.fn("relay.api.dpopClient.connectEnvironment")(
          function* (args) {
            yield* appendRelayCredentialResponseHeaders;
            const { userId, token } = yield* RelayClientPrincipal;
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("environment:connect");
            const requestedThumbprint = resolveConnectClientKeyThumbprint(args.payload);
            if (!requestedThumbprint || requestedThumbprint !== proofKeyThumbprint) {
              return yield* new HttpApiError.Unauthorized({});
            }
            // The connector spends the proof once the machine answers.
            const clientProof = yield* verifyDpopRequest({
              expectedThumbprint: proofKeyThumbprint,
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            if (!(yield* proofLimiter.allow(`${clientProof.thumbprint}:${clientProof.jti}`))) {
              return yield* new DpopProofs.DpopProofRejected({ code: "replayed" });
            }
            return yield* connector.connect({
              userId,
              environmentId: args.params.environmentId,
              clientProof,
              ...(args.payload.deviceId ? { deviceId: args.payload.deviceId } : {}),
            });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags(environmentConnectErrorCases),
        ),
      )
      .handle(
        "getEnvironmentStatus",
        Effect.fn("relay.api.dpopClient.getEnvironmentStatus")(
          function* (args) {
            const { params } = args;
            const { userId, token } = yield* RelayClientPrincipal;
            const proofKeyThumbprint = yield* requireDpopPrincipalScope("environment:status");
            yield* requireDpopThumbprint(proofKeyThumbprint, {
              expectedAccessToken: token,
            }).pipe(Effect.provideService(DpopProofs.DpopProofReplay, dpopProofs));
            return yield* connector.status({
              userId,
              environmentId: params.environmentId,
            });
          },
          mapRelayCommonApiErrors("invalid_dpop"),
          mapErrorTags(environmentConnectErrorCases),
        ),
      );
  }),
);

/**
 * Frees an environment's tunnel and keeps its link. False when its host does not accept devices
 * without a tunnel, or when the link is gone.
 */
const turnOffEnvironmentTunnelRecord = Effect.fn("relay.api.turnOffEnvironmentTunnelRecord")(
  function* ({
    fromHost = false,
    ...input
  }: {
    readonly userId: string;
    readonly environmentId: string;
    readonly fromHost?: boolean;
  }) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    // The link changes first: the limit stops counting its tunnel and the host cannot recover it.
    // Repeating the call finishes a teardown that failed.
    if (!(yield* links.setTunnel({ ...input, fromHost, endpoint: null }))) return false;
    if (!(yield* managedEndpointProvider.deprovision({ ...input, forceDisconnect: true }))) {
      return yield* new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
        ...input,
        stage: "claim-deprovision",
        cause: "the tunnel changed while it was being turned off",
      });
    }
    return true;
  },
);

/** False once that tunnel is off, also when the owner has since given the machine a new one. */
const isHandoverPending = Effect.fnUntraced(function* (handover: RelayTokens.TunnelHandover) {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const from = yield* links.getWithAllocationForUser({
    userId: handover.userId,
    environmentId: handover.from,
  });
  return from?.allocation?.tunnelId === handover.tunnelId;
});

const turnOnEnvironmentTunnelRecord = Effect.fn("relay.api.turnOnEnvironmentTunnelRecord")(
  function* (input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly origin: RelayManagedEndpointOrigin;
    readonly handover?: string | undefined;
  }) {
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
    const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
    const link = yield* links.getForUser(input);
    if (
      link === null ||
      link.environmentPublicKey !== input.environmentPublicKey ||
      !link.directAccess
    ) {
      return yield* new HttpApiError.Unauthorized({});
    }
    const key = { userId: input.userId, environmentId: input.environmentId };
    const relayTokens = yield* RelayTokens.RelayTokens;
    const handover =
      input.handover === undefined
        ? undefined
        : yield* relayTokens.verifyTunnelHandover({
            token: input.handover,
            to: input.environmentId,
          });
    if (handover === null || (handover !== undefined && handover.userId !== input.userId)) {
      return yield* new HttpApiError.Unauthorized({});
    }
    const provisioned = yield* managedEndpointProvider.provision({
      ...key,
      origin: input.origin,
      insteadOf:
        handover !== undefined && (yield* isHandoverPending(handover)) ? handover.from : undefined,
    });
    if (!(yield* links.setTunnel({ ...key, endpoint: provisioned.endpoint }))) {
      // Unlinked meanwhile, so nothing would ever use this tunnel.
      yield* managedEndpointProvider.deprovision({ ...key, forceDisconnect: true });
      return yield* new HttpApiError.Unauthorized({});
    }
    const { tunnelId } = provisioned.runtime;
    const enabled =
      tunnelId !== undefined &&
      (yield* allocations.enableRecovery({
        ...key,
        tunnelId,
        environmentPublicKey: input.environmentPublicKey,
        origin: input.origin,
      }));
    if (!enabled) {
      const current = (yield* links.getWithAllocationForUser(key))?.allocation?.tunnelId;
      // Turned off meanwhile, so the link must not name a tunnel that is gone. A relink keeps its own.
      if ((!current || current === tunnelId) && !(yield* turnOffEnvironmentTunnelRecord(key))) {
        return yield* new HttpApiError.Unauthorized({});
      }
      return { endpoint: provisioned.endpoint, endpointRuntime: null };
    }
    return { endpoint: provisioned.endpoint, endpointRuntime: provisioned.runtime };
  },
);

export const layerServerApi = HttpApiBuilder.group(
  RelayApi,
  "server",
  Effect.fnUntraced(function* (handlers) {
    const publisher = yield* AgentActivityPublisher.AgentActivityPublisher;
    const publishRateLimiter = yield* AgentActivityPublisher.AgentActivityPublishRateLimiter;
    const publishSignatures = yield* EnvironmentPublishSignatures.EnvironmentPublishSignatures;
    const heldHooks = yield* HeldHooks.HeldHooks;
    const requireOwnEnvironment =
      /* Request instrumentation already owns the span; keep this helper in that context. */
      Effect.fnUntraced(function* (environmentId: string) {
        const principal = yield* RelayEnvironmentPrincipal;
        if (principal.environmentId !== environmentId) {
          return yield* new HttpApiError.Unauthorized({});
        }
      });
    const activityHandlers = handlers.handle(
      "publishAgentActivity",
      Effect.fn("relay.api.server.publishAgentActivity")(
        function* (args) {
          const { params, payload } = args;
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* new HttpApiError.Unauthorized({});
          }
          if (!(yield* publishRateLimiter.allow(params.environmentId))) {
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(
                HttpServerResponse.setHeader(
                  response,
                  "retry-after",
                  String(AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds),
                ),
              ),
            );
            return yield* new AgentActivityPublisher.AgentActivityPublishRateLimited({});
          }
          const proof = yield* publishSignatures.verify({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            threadId: params.threadId,
            request: payload,
          });
          return yield* publisher.publish({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            threadId: params.threadId,
            state: payload.state,
            proofJti: proof.jti,
          });
        },
        mapErrorTags({
          AgentActivityPublishReplayed: (_error, traceId) =>
            new RelayAgentActivityPublishProofInvalidError({
              code: "agent_activity_publish_proof_invalid",
              reason: "replayed_nonce",
              traceId,
            }),
          AgentActivityPublishRateLimited: (_error, traceId) =>
            new RelayAgentActivityPublishRateLimitedError({
              code: "agent_activity_publish_rate_limited",
              retryAfterSeconds:
                AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
              traceId,
            }),
          EnvironmentPublishSignatureExpired: (_error, traceId) =>
            new RelayAgentActivityPublishProofExpiredError({
              code: "agent_activity_publish_proof_expired",
              traceId,
            }),
          EnvironmentPublishSignatureInvalid: (_error, traceId) =>
            new RelayAgentActivityPublishProofInvalidError({
              code: "agent_activity_publish_proof_invalid",
              reason: "invalid_signature_or_payload",
              traceId,
            }),
          ApnsDeliveryJobQueuePayloadInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobLiveActivityAggregateMissing: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobLiveActivityNotificationUnexpected: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobPushNotificationMissing: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobPushNotificationAggregateUnexpected: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobCreatedAtInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobExpiresAtInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobTimeWindowInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobTimeWindowTooLong: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobSignatureInvalid: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobExpired: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryJobClaimInFlight: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "internal_error",
              traceId,
            }),
          ApnsDeliveryQueueSendError: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "upstream_unavailable",
              traceId,
            }),
          FcmDeliveryError: (_error, traceId) =>
            new RelayInternalError({
              code: "internal_error",
              reason: "upstream_unavailable",
              traceId,
            }),
        }),
        mapRelayCommonApiErrors("not_authorized"),
      ),
    );

    return activityHandlers
      .handle(
        "registerManagedEndpointRecovery",
        Effect.fn("relay.api.server.registerManagedEndpointRecovery")(
          function* ({ params, payload }) {
            const principal = yield* RelayEnvironmentPrincipal;
            if (principal.environmentId !== params.environmentId) {
              return yield* new HttpApiError.Unauthorized({});
            }
            yield* verifyEnvironmentTunnelRecoveryProof({
              action: "register",
              proof: payload.proof,
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              tunnelId: payload.tunnelId,
              origin: payload.origin,
            });
            yield* appendRelayCredentialResponseHeaders;
            return yield* registerEnvironmentTunnelRecovery({
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              tunnelId: payload.tunnelId,
              origin: payload.origin,
            });
          },
          Effect.tapError(appendCloudflareRetryAfter),
          Effect.catchTags({
            ManagedEndpointOriginNotAllowed: () => Effect.fail(new HttpApiError.Unauthorized({})),
            ManagedEndpointProvisioningNotConfigured: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointProvisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedTunnelLimitExceeded: () => relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "recoverManagedEndpoint",
        Effect.fn("relay.api.server.recoverManagedEndpoint")(
          function* ({ params, payload }) {
            const principal = yield* RelayEnvironmentPrincipal;
            if (principal.environmentId !== params.environmentId) {
              return yield* new HttpApiError.Unauthorized({});
            }
            const { dnsMissing } = yield* verifyEnvironmentTunnelRecoveryProof({
              action: "recover",
              proof: payload.proof,
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              origin: payload.origin,
            });
            yield* appendRelayCredentialResponseHeaders;
            return yield* recoverEnvironmentTunnelRecord({
              userId: payload.cloudUserId,
              environmentId: params.environmentId,
              environmentPublicKey: principal.environmentPublicKey,
              origin: payload.origin,
              dnsMissing,
            });
          },
          Effect.tapError(appendCloudflareRetryAfter),
          Effect.catchTags({
            ManagedEndpointOriginNotAllowed: () => Effect.fail(new HttpApiError.Unauthorized({})),
            ManagedEndpointProvisioningNotConfigured: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointProvisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedTunnelLimitExceeded: () => relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "setTunnel",
        Effect.fn("relay.api.server.setTunnel")(
          function* ({ params, payload }) {
            yield* requireOwnEnvironment(params.environmentId);
            const principal = yield* RelayEnvironmentPrincipal;
            const key = { userId: payload.cloudUserId, environmentId: params.environmentId };
            yield* verifyEnvironmentTunnelRecoveryProof({
              action: "recover",
              proof: payload.proof,
              ...key,
              environmentPublicKey: principal.environmentPublicKey,
              origin: payload.origin,
            });
            yield* appendRelayCredentialResponseHeaders;
            if (payload.enabled) {
              return yield* turnOnEnvironmentTunnelRecord({
                ...key,
                environmentPublicKey: principal.environmentPublicKey,
                origin: payload.origin,
                handover: payload.handover,
              });
            }
            const links = yield* EnvironmentLinks.EnvironmentLinks;
            const link = yield* links.getForUser(key);
            if (
              link?.environmentPublicKey !== principal.environmentPublicKey ||
              !(yield* turnOffEnvironmentTunnelRecord({ ...key, fromHost: true }))
            ) {
              return yield* new HttpApiError.Unauthorized({});
            }
            return { endpoint: link.endpoint, endpointRuntime: null };
          },
          Effect.tapError(appendCloudflareRetryAfter),
          Effect.catchTags({
            ManagedEndpointOriginNotAllowed: () => Effect.fail(new HttpApiError.Unauthorized({})),
            ManagedEndpointProvisioningNotConfigured: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointProvisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ManagedEndpointDeprovisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapErrorTags({
            ManagedTunnelLimitExceeded: environmentLinkErrorCases.ManagedTunnelLimitExceeded,
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "completeTunnelHandover",
        Effect.fn("relay.api.server.completeTunnelHandover")(
          function* ({ params, payload }) {
            yield* requireOwnEnvironment(params.environmentId);
            const principal = yield* RelayEnvironmentPrincipal;
            const links = yield* EnvironmentLinks.EnvironmentLinks;
            const relayTokens = yield* RelayTokens.RelayTokens;
            const handover = yield* relayTokens.verifyTunnelHandover({
              token: payload.handover,
              to: params.environmentId,
            });
            if (handover === null) return yield* new HttpApiError.Unauthorized({});
            const { userId, from } = handover;
            const link = yield* links.getForUser({ userId, environmentId: params.environmentId });
            // The old tunnel can be the only way back to its machine, so this one must be on.
            if (
              link?.environmentPublicKey !== principal.environmentPublicKey ||
              link.endpoint.providerKind !== "cloudflare_tunnel"
            ) {
              return yield* new HttpApiError.Unauthorized({});
            }
            if (!(yield* isHandoverPending(handover))) return { ok: true };
            return { ok: yield* turnOffEnvironmentTunnelRecord({ userId, environmentId: from }) };
          },
          Effect.catchTags({
            ManagedEndpointDeprovisioningFailed: () =>
              relayInternalErrorResponse("upstream_unavailable"),
          }),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "publishRoutes",
        Effect.fn("relay.api.server.publishRoutes")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          const links = yield* EnvironmentLinks.EnvironmentLinks;
          const saved = yield* links.saveRoutes({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            routes: payload.routes,
          });
          return { ok: saved };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "updateLinkPreferences",
        Effect.fn("relay.api.server.updateLinkPreferences")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          yield* heldHooks.setHoldWhileOffline({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            holdWebhooksWhileOffline: payload.holdWebhooksWhileOffline,
          });
          return payload;
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "updateLiveActivityPreference",
        Effect.fn("relay.api.server.updateLiveActivityPreference")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          const links = yield* EnvironmentLinks.EnvironmentLinks;
          const ok = yield* links.updateLiveActivityPreference({
            userId: payload.cloudUserId,
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
            liveActivitiesEnabled: payload.liveActivitiesEnabled,
          });
          return { ok };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "mintKeyReadiness",
        Effect.fn("relay.api.server.mintKeyReadiness")(function* ({ params, payload }) {
          yield* requireOwnEnvironment(params.environmentId);
          yield* Effect.annotateCurrentSpan({
            "relay.environment_id": params.environmentId,
            "relay.mint_key.generation": payload.generation,
            "relay.mint_key.verifiable": payload.keys.length,
          });
          yield* appendRelayCredentialResponseHeaders;
          // The relay holds one mint key, so there is nothing to retire yet.
          return { manifests: [] };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "wakeHeldHooks",
        Effect.fn("relay.api.server.wakeHeldHooks")(function* ({ params }) {
          yield* requireOwnEnvironment(params.environmentId);
          const principal = yield* RelayEnvironmentPrincipal;
          const pending = yield* heldHooks.wake({
            environmentId: params.environmentId,
            environmentPublicKey: principal.environmentPublicKey,
          });
          return { pending };
        }, mapRelayCommonApiErrors("not_authorized")),
      );
  }),
);

class ClerkTokenVerificationFailed extends Schema.TaggedError<ClerkTokenVerificationFailed>()(
  "ClerkTokenVerificationFailed",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Clerk token verification failed";
  }
}

const isHttpUnauthorized = Schema.is(HttpApiError.Unauthorized);
const isDpopProofRejected = Schema.is(DpopProofs.DpopProofRejected);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const RelayCommonPersistenceError = Schema.Union([
  Devices.DeviceRegistrationPersistenceError,
  Devices.DeviceUnregistrationPersistenceError,
  Devices.DeviceListPersistenceError,
  LiveActivities.LiveActivityRegistrationPersistenceError,
  EnvironmentLinks.EnvironmentLinkListPersistenceError,
  EnvironmentLinks.EnvironmentLinkLookupPersistenceError,
  EnvironmentLinks.EnvironmentLinkRevokePersistenceError,
  ManagedEndpointAllocations.ManagedEndpointAllocationPersistenceError,
  EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError,
  EnvironmentCredentials.EnvironmentCredentialRevokePersistenceError,
  DpopProofs.DpopProofReplayPersistenceError,
  LiveActivities.LiveActivityTargetListPersistenceError,
  LiveActivities.LiveActivityEnvironmentTargetListPersistenceError,
  AgentActivityRows.AgentActivityRowUpsertPersistenceError,
  AgentActivityRows.AgentActivityRowListPersistenceError,
  LiveActivities.LiveActivityDeliveryMarkPersistenceError,
  DeliveryAttempts.DeliveryAttemptRecordPersistenceError,
  EnvironmentLinks.EnvironmentLinkEnvironmentLookupPersistenceError,
  HookInbox.HookInboxError,
]);
type RelayCommonPersistenceError = typeof RelayCommonPersistenceError.Type;
const isRelayCommonPersistenceError = Schema.is(RelayCommonPersistenceError);

type MapRelayCommonApiError<E> =
  | Exclude<
      E,
      HttpApiError.Unauthorized | DpopProofs.DpopProofRejected | RelayCommonPersistenceError
    >
  | (Extract<E, HttpApiError.Unauthorized> extends never ? never : RelayAuthInvalidError)
  | (Extract<E, DpopProofs.DpopProofRejected> extends never ? never : RelayAuthInvalidError)
  | (Extract<E, RelayCommonPersistenceError> extends never ? never : RelayInternalError);

export function relayDpopFailureReason(
  code: DpopProofs.DpopProofFailureCode,
): RelayDpopFailureReason {
  switch (code) {
    case "time_window":
      return "time_window";
    case "key_mismatch":
      return "key_mismatch";
    case "method_mismatch":
    case "url_mismatch":
      return "request_mismatch";
    case "access_token_hash_mismatch":
      return "token_mismatch";
    case "replayed":
      return "replay";
    case "missing_proof":
    case "malformed_proof":
    case "invalid_signature":
    case "invalid_proof":
      return "invalid_proof";
  }
}

function relayInternalErrorResponse(reason: RelayInternalError["reason"]) {
  return currentTraceId.pipe(
    Effect.flatMap((traceId) =>
      Effect.fail(new RelayInternalError({ code: "internal_error", reason, traceId })),
    ),
  );
}

function mapRelayCommonApiErrors(authReason: RelayAuthInvalidReason) {
  const mapError = Effect.fnUntraced(function* <E>(error: E) {
    const traceId = yield* currentTraceId;
    if (isDpopProofRejected(error)) {
      yield* Effect.annotateCurrentSpan({
        "relay.dpop.failure_code": error.code,
      });
      return yield* Effect.fail(
        new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: authReason,
          ...(authReason === "invalid_dpop"
            ? { dpopFailureReason: relayDpopFailureReason(error.code) }
            : {}),
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }
    if (isHttpUnauthorized(error)) {
      if (authReason === "invalid_dpop") {
        yield* Effect.annotateCurrentSpan({
          "relay.dpop.failure_code": "invalid_proof",
        });
      }
      return yield* Effect.fail(
        new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: authReason,
          ...(authReason === "invalid_dpop" ? { dpopFailureReason: "invalid_proof" } : {}),
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }
    if (isRelayCommonPersistenceError(error)) {
      return yield* Effect.fail(
        new RelayInternalError({
          code: "internal_error",
          reason: "persistence_failed",
          traceId,
        }) as MapRelayCommonApiError<E>,
      );
    }

    return yield* Effect.fail(error as MapRelayCommonApiError<E>);
  });

  return <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, MapRelayCommonApiError<E>, R> => effect.pipe(Effect.catch(mapError));
}

type TaggedErrorTag<E> = Extract<E, { readonly _tag: string }>["_tag"];

type MapErrorTagCases<E> = {
  readonly [K in TaggedErrorTag<E>]+?: (
    error: Extract<E, { readonly _tag: K }>,
    traceId: string,
  ) => unknown;
};

type MappedTagError<Cases> = Cases[keyof Cases] extends (
  ...args: ReadonlyArray<never>
) => infer Error
  ? Error
  : never;

type CatchTagCases<E, Cases> = {
  readonly [K in TaggedErrorTag<E>]+?: (
    error: Extract<E, { readonly _tag: K }>,
  ) => Effect.Effect<never, MappedTagError<Cases>>;
} & (unknown extends E ? {} : { readonly [K in Exclude<keyof Cases, TaggedErrorTag<E>>]: never });

function mapErrorTags<
  E,
  Cases extends MapErrorTagCases<E> &
    (unknown extends E ? {} : { readonly [K in Exclude<keyof Cases, TaggedErrorTag<E>>]: never }),
>(cases: Cases) {
  const catchCases = Record.map(
    cases as Record.ReadonlyRecord<
      string,
      (error: never, traceId: string) => MappedTagError<Cases>
    >,
    (makeError) => (error: never) =>
      currentTraceId.pipe(Effect.flatMap((traceId) => Effect.fail(makeError(error, traceId)))),
  ) as CatchTagCases<E, Cases>;

  return <A, R>(
    self: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, { readonly _tag: keyof Cases }> | MappedTagError<Cases>, R> =>
    // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- catchTags cannot infer the mapped error union from a Record.map'd case table
    Effect.catchTags(self, catchCases) as Effect.Effect<
      A,
      Exclude<E, { readonly _tag: keyof Cases }> | MappedTagError<Cases>,
      R
    >;
}

function resolveConnectClientKeyThumbprint(payload: RelayEnvironmentConnectRequest): string | null {
  const requestedThumbprint = payload.clientKeyThumbprint ?? payload.clientProofKeyThumbprint;
  if (!requestedThumbprint) {
    return null;
  }
  if (
    payload.clientKeyThumbprint &&
    payload.clientProofKeyThumbprint &&
    payload.clientKeyThumbprint !== payload.clientProofKeyThumbprint
  ) {
    return null;
  }
  return requestedThumbprint;
}

function safeAuthFailureReason(value: string): string {
  return /^[a-z0-9._-]+$/i.test(value) ? value : "unknown";
}

function clerkVerificationFailureReason(cause: unknown): string {
  if (
    cause instanceof Error &&
    (cause.message.startsWith("Invalid JWT audience claim ") ||
      cause.message.startsWith("Invalid JWT audience claim array "))
  ) {
    return "audience_mismatch";
  }
  if (typeof cause === "object" && cause !== null && "reason" in cause) {
    const reason = (cause as { readonly reason?: unknown }).reason;
    if (typeof reason === "string" && reason.length > 0) {
      return safeAuthFailureReason(reason);
    }
  }
  if (cause instanceof Error && cause.name) {
    return safeAuthFailureReason(cause.name);
  }
  return "unknown";
}

function hasExpectedClerkAudience(audience: unknown, expectedAudience: string): boolean {
  return typeof audience === "string"
    ? audience === expectedAudience
    : Array.isArray(audience) &&
        audience.some((entry) => typeof entry === "string" && entry === expectedAudience);
}

function verifyClerkBearerToken(
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return identityProvider.verifySessionToken(token).pipe(
    Effect.mapError((error) => new ClerkTokenVerificationFailed({ cause: error.cause })),
    Effect.withSpan("verify_clerk_bearer_token", {
      attributes: { "relay.auth.token_length": token.length },
    }),
  );
}

function verifyClerkOAuthBearerToken(
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return identityProvider
    .verifyOAuthToken(token)
    .pipe(Effect.mapError((error) => new ClerkTokenVerificationFailed({ cause: error.cause })));
}

export function verifyRelayClientBearerToken(
  config: RelayConfiguration.RelayConfiguration["Service"],
  identityProvider: IdentityProvider.IdentityProvider["Service"],
  token: string,
) {
  return verifyClerkBearerToken(identityProvider, token).pipe(
    Effect.flatMap((verified) =>
      verified.sub && hasExpectedClerkAudience(verified.aud, config.clerkJwtAudience)
        ? Effect.succeed({ sub: verified.sub, mode: "clerk_session_bearer" as const })
        : Effect.fail(new ClerkTokenVerificationFailed({ cause: "missing_relay_audience" })),
    ),
    Effect.catch(() =>
      verifyClerkOAuthBearerToken(identityProvider, token).pipe(
        Effect.map((verified) => ({ ...verified, mode: "clerk_oauth_bearer" as const })),
      ),
    ),
  );
}

const requireDpopPrincipalScope = Effect.fn("relay.api.require_dpop_principal_scope")(function* (
  scope: RelayDpopAccessTokenScope,
) {
  yield* Effect.annotateCurrentSpan({ "relay.dpop.required_scope": scope });
  const principal = yield* RelayClientPrincipal;
  if (!principal.proofKeyThumbprint || !principal.dpopScopes?.includes(scope)) {
    return yield* new HttpApiError.Unauthorized({});
  }
  return principal.proofKeyThumbprint;
});

const verifyDpopRequest = Effect.fn("relay.api.verify_dpop_request")(function* (expected: {
  readonly expectedThumbprint: string;
  readonly expectedAccessToken: string;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verify({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    ...expected,
  });
});

const requireDpopThumbprint = Effect.fn("relay.api.require_dpop_thumbprint")(function* (
  expectedThumbprint: string,
  options?: {
    readonly expectedAccessToken?: string;
  },
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verifyAndConsume({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    expectedThumbprint,
    ...(options?.expectedAccessToken ? { expectedAccessToken: options.expectedAccessToken } : {}),
  });
});

const requireDpopProof = Effect.fn("relay.api.require_dpop_proof")(function* (options?: {
  readonly expectedAccessToken?: string;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const now = yield* DateTime.now;
  const url = HttpServerRequest.toURL(request);
  if (url._tag === "None") {
    return yield* new HttpApiError.Unauthorized({});
  }
  const dpopProofs = yield* DpopProofs.DpopProofReplay;
  return yield* dpopProofs.verifyAndConsume({
    proof: request.headers.dpop,
    method: request.method,
    url: url.value.href,
    now,
    ...(options?.expectedAccessToken ? { expectedAccessToken: options.expectedAccessToken } : {}),
  });
});

const relayAuthInvalidError = Effect.fnUntraced(function* (reason: RelayAuthInvalidReason) {
  const traceId = yield* currentTraceId;
  yield* Effect.annotateCurrentSpan({
    "relay.trace_id": traceId,
    "relay.error.outbound_tag": "RelayAuthInvalidError",
    "relay.error.outbound_reason": reason,
  });
  return yield* new RelayAuthInvalidError({ code: "auth_invalid", reason, traceId });
});
