import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import {
  PolicyActor,
  PolicyAdminAccess,
  PolicyBadRequest,
  PolicyForbidden,
  PolicyHttpApi,
  PolicyInternalError,
  PolicyPreconditionFailed,
  PolicyReadAccess,
  PolicyRequestErrors,
  PolicyUnauthorized,
} from "./api.ts";
import { CLERK_ORG_ADMIN_ROLE, type ClerkTokenVerifier } from "./clerkAuth.ts";
import { timingSafeEqual, type SecretCryptoError } from "./crypto.ts";
import type { PolicyValidationError } from "./policyResolution.ts";
import {
  PolicyControlPlane,
  type PolicyConflictError,
  type PolicyStoreError,
  type PutSecretInput,
} from "./service.ts";

export interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  /** Verifies a signed-in user's Clerk token; an organization admin may manage that organization. */
  readonly verifyClerkToken: ClerkTokenVerifier;
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-org scoped tokens; a token listed here can only access its own `orgId`. */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /** Explicit browser CORS allowlist; omits `Access-Control-Allow-Origin` for unlisted origins. */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
}

const corsHeaders = (
  origin: string | undefined,
  allowedOrigins: ReadonlyArray<string> | undefined,
): Record<string, string> => {
  const base: Record<string, string> = {
    "access-control-allow-methods": "GET, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, if-match, if-none-match, x-actor",
    "access-control-expose-headers": "etag, x-policy-version",
  };
  if (origin && allowedOrigins?.includes(origin)) {
    base["access-control-allow-origin"] = origin;
    base.vary = "Origin";
  }
  return base;
};

const layerCors = (allowedOrigins: ReadonlyArray<string> | undefined) =>
  HttpRouter.middleware(
    Effect.fnUntraced(function* <E, R>(
      httpEffect: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        E,
        HttpServerRequest.HttpServerRequest | R
      >,
    ) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const headers = corsHeaders(request.headers.origin, allowedOrigins);
      if (request.method === "OPTIONS") return HttpServerResponse.empty({ status: 204, headers });
      return HttpServerResponse.setHeaders(yield* httpEffect, headers);
    }),
    { global: true },
  );

const layerNotFoundRoute = HttpRouter.add(
  "*",
  "/*",
  HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 }),
);

interface AuthPrincipal {
  /** "none": a real Clerk user who is not an admin of the organization in their token. */
  readonly level: "none" | "read" | "admin";
  readonly scopedOrgId: string | null;
  readonly identity: string;
}

const resolveAuthPrincipal = Effect.fn("PolicyHttp.resolveAuthPrincipal")(function* (
  token: string,
  auth: PolicyHttpAuthConfig,
): Effect.fn.Return<AuthPrincipal | null> {
  if (!token) return null;
  if (
    auth.readToken !== undefined &&
    (yield* timingSafeEqual(token, Redacted.value(auth.readToken)))
  ) {
    return { level: "read", scopedOrgId: null, identity: "read-token" };
  }
  if (auth.orgTokens !== undefined) {
    for (const [orgId, scoped] of Object.entries(auth.orgTokens)) {
      if (
        scoped.admin !== undefined &&
        (yield* timingSafeEqual(token, Redacted.value(scoped.admin)))
      ) {
        return { level: "admin", scopedOrgId: orgId, identity: `org-admin:${orgId}` };
      }
      if (
        scoped.read !== undefined &&
        (yield* timingSafeEqual(token, Redacted.value(scoped.read)))
      ) {
        return { level: "read", scopedOrgId: orgId, identity: `org-read:${orgId}` };
      }
    }
  }
  const claims = yield* auth
    .verifyClerkToken(token)
    .pipe(Effect.catchTags({ ClerkTokenRejected: () => Effect.succeed(null) }));
  if (claims === null) return null;
  const identity = `clerk:${claims.userId}`;
  // The organization comes from the token, never from the request, so an admin of one
  // organization cannot reach another by changing the URL.
  return claims.orgId !== null && claims.orgRole === CLERK_ORG_ADMIN_ROLE
    ? { level: "admin", scopedOrgId: claims.orgId, identity }
    : { level: "none", scopedOrgId: claims.orgId, identity };
});

const sanitizeActorLabel = (identity: string, raw: string | undefined): string => {
  const trimmed = raw
    ?.trim()
    .replace(/[^A-Za-z0-9_.@-]/g, "")
    .slice(0, 64);
  return trimmed ? `${identity}(${trimmed})` : identity;
};

const makeOrgAccess = (auth: PolicyHttpAuthConfig, level: AuthPrincipal["level"]) => ({
  bearer: Effect.fn("PolicyHttp.orgAccess")(function* <A, E, R>(
    httpEffect: Effect.Effect<A, E, R>,
    { credential }: { readonly credential: Redacted.Redacted<string> },
  ) {
    const { params } = yield* HttpRouter.RouteContext;
    const orgId = params.orgId;
    if (orgId === undefined || orgId.trim().length === 0) {
      return yield* new PolicyBadRequest({ error: "Malformed orgId path segment" });
    }
    const principal = yield* resolveAuthPrincipal(Redacted.value(credential).trim(), auth);
    if (principal === null) return yield* new PolicyUnauthorized({ error: "Unauthorized" });
    if (
      principal.level === "none" ||
      (level === "admin" && principal.level !== "admin") ||
      (principal.scopedOrgId !== null && principal.scopedOrgId !== orgId)
    ) {
      return yield* new PolicyForbidden({ error: "Forbidden" });
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* httpEffect.pipe(
      Effect.provideService(
        PolicyActor,
        sanitizeActorLabel(principal.identity, request.headers["x-actor"]),
      ),
    );
  }),
});

const layerOrgAccess = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    Layer.succeed(PolicyReadAccess, makeOrgAccess(auth, "read")),
    Layer.succeed(PolicyAdminAccess, makeOrgAccess(auth, "admin")),
  );

const INVALID_JSON = "Invalid JSON request body";
const INVALID_SECRET =
  'Invalid secret payload: provide kind="encrypted" with non-empty value or kind="reference" with providerRef.';

const layerRequestErrors = HttpApiMiddleware.layerSchemaErrorTransform(
  PolicyRequestErrors,
  (error, { endpoint }) => {
    if (error.kind !== "Payload") return Effect.fail(error);
    // HttpApi reports a body that is not JSON as a root InvalidValue; shape mismatches nest deeper.
    const unparseable = error.cause.issue._tag === "InvalidValue";
    return Effect.fail(
      new PolicyBadRequest({
        error: endpoint.identifier === "putSecret" && !unparseable ? INVALID_SECRET : INVALID_JSON,
      }),
    );
  },
);

const toHttpError = (
  error: PolicyValidationError | PolicyConflictError | SecretCryptoError | PolicyStoreError,
) => {
  switch (error._tag) {
    case "PolicyValidationError":
      return new PolicyBadRequest({ error: error.message });
    case "PolicyConflictError":
      return new PolicyPreconditionFailed({ error: error.message });
    default:
      return new PolicyInternalError({ error: error.message });
  }
};

const requireUserIdSegment = (userId: string) =>
  userId.trim().length === 0
    ? Effect.fail(new PolicyBadRequest({ error: "Malformed userId path segment" }))
    : Effect.succeed(userId);

const optionalUserId = (raw: string | null | undefined) => {
  if (raw === null || raw === undefined) return Effect.succeed(null);
  const trimmed = raw.trim();
  return trimmed.length === 0
    ? Effect.fail(new PolicyBadRequest({ error: "userId must be non-empty when specified" }))
    : Effect.succeed(trimmed);
};

const layerHealthApi = HttpApiBuilder.group(PolicyHttpApi, "health", (handlers) =>
  handlers.handle("health", () => Effect.succeed({ ok: true })),
);

const layerOrgsApi = HttpApiBuilder.group(
  PolicyHttpApi,
  "orgs",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* PolicyControlPlane;
    return handlers
      .handle(
        "getPolicy",
        Effect.fn("PolicyHttp.getPolicy")(function* ({ params, headers }) {
          const stored = yield* service
            .getOrgPolicy(params.orgId)
            .pipe(Effect.mapError(toHttpError));
          if (stored === null) return yield* new HttpApiError.NotFound();
          const versionHeaders = { etag: stored.etag, "x-policy-version": stored.version };
          if (headers["if-none-match"]?.trim() === stored.etag) {
            return HttpApiSchema.withHeaders({ body: undefined, headers: versionHeaders });
          }
          return HttpApiSchema.withHeaders({
            body: stored.document,
            headers: { ...versionHeaders, "cache-control": "no-cache" },
          });
        }),
      )
      .handle(
        "putPolicy",
        Effect.fn("PolicyHttp.putPolicy")(function* ({ params, headers, payload }) {
          const ifMatch = headers["if-match"]?.trim();
          const ifNoneMatch = headers["if-none-match"]?.trim();
          const expectedEtag =
            ifMatch && ifMatch.length > 0 ? ifMatch : ifNoneMatch === "*" ? null : undefined;
          const stored = yield* service
            .putOrgPolicy({
              orgId: params.orgId,
              document: payload,
              actor: yield* PolicyActor,
              expectedEtag,
            })
            .pipe(Effect.mapError(toHttpError));
          return HttpApiSchema.withHeaders({
            body: stored,
            headers: { etag: stored.etag, "x-policy-version": stored.version },
          });
        }),
      )
      .handle(
        "getUserSettings",
        Effect.fn("PolicyHttp.getUserSettings")(function* ({ params }) {
          const userId = yield* requireUserIdSegment(params.userId);
          const settings = yield* service
            .getUserSettings(params.orgId, userId)
            .pipe(Effect.mapError(toHttpError));
          return { orgId: params.orgId, userId, settings: settings ?? {} };
        }),
      )
      .handle(
        "putUserSettings",
        Effect.fn("PolicyHttp.putUserSettings")(function* ({ params, payload }) {
          const userId = yield* requireUserIdSegment(params.userId);
          const settings = yield* service
            .putUserSettings({
              orgId: params.orgId,
              userId,
              settings: payload,
              actor: yield* PolicyActor,
            })
            .pipe(Effect.mapError(toHttpError));
          return { orgId: params.orgId, userId, settings };
        }),
      )
      .handle(
        "getEffectiveConfig",
        Effect.fn("PolicyHttp.getEffectiveConfig")(function* ({ params }) {
          const userId = yield* requireUserIdSegment(params.userId);
          return yield* service
            .getEffectiveConfig(params.orgId, userId)
            .pipe(Effect.mapError(toHttpError));
        }),
      )
      .handle(
        "listSecrets",
        Effect.fn("PolicyHttp.listSecrets")(function* ({ params, query }) {
          const userId = yield* optionalUserId(query.userId);
          const secrets = yield* service
            .listSecrets(params.orgId, userId)
            .pipe(Effect.mapError(toHttpError));
          return { secrets };
        }),
      )
      .handle(
        "putSecret",
        Effect.fn("PolicyHttp.putSecret")(function* ({ params, query, payload }) {
          const queryUserId = yield* optionalUserId(query.userId);
          const userId = yield* optionalUserId(payload.userId ?? queryUserId);
          const actor = yield* PolicyActor;
          const input: PutSecretInput =
            payload.kind === "reference"
              ? {
                  orgId: params.orgId,
                  userId,
                  name: payload.name,
                  kind: "reference",
                  providerRef: payload.providerRef,
                  actor,
                }
              : {
                  orgId: params.orgId,
                  userId,
                  name: payload.name,
                  kind: "encrypted",
                  value: Redacted.make(payload.value),
                  actor,
                };
          const secret = yield* service.putSecret(input).pipe(Effect.mapError(toHttpError));
          return { secret };
        }),
      )
      .handle(
        "deleteSecret",
        Effect.fn("PolicyHttp.deleteSecret")(function* ({ params, query }) {
          const userId = yield* optionalUserId(query.userId);
          if (!query.name) {
            return yield* new PolicyBadRequest({ error: "name query parameter is required" });
          }
          const removed = yield* service
            .deleteSecret({
              orgId: params.orgId,
              userId,
              name: query.name,
              actor: yield* PolicyActor,
            })
            .pipe(Effect.mapError(toHttpError));
          return { removed };
        }),
      )
      .handle(
        "listAuditLog",
        Effect.fn("PolicyHttp.listAuditLog")(function* ({ params, query }) {
          const limit = Number(query.limit ?? 50);
          const entries = yield* service
            .listAuditLog(params.orgId, Number.isFinite(limit) ? limit : 50)
            .pipe(Effect.mapError(toHttpError));
          return { entries };
        }),
      );
  }),
);

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Policy API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Policy API does not serve file responses");
  }),
});

/** The policy service's routes, CORS, and fallback 404, ready for `HttpRouter.toHttpEffect`. */
export const layer = (auth: PolicyHttpAuthConfig) =>
  Layer.merge(
    HttpApiBuilder.layer(PolicyHttpApi).pipe(
      Layer.provide([
        layerHealthApi,
        layerOrgsApi.pipe(Layer.provide([layerOrgAccess(auth), layerRequestErrors])),
      ]),
      Layer.provide([
        Etag.layerWeak,
        layerHttpPlatformNotSupported,
        layerCors(auth.allowedOrigins),
      ]),
    ),
    layerNotFoundRoute,
  );
