import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import {
  PolicyAccessLevel,
  PolicyActor,
  PolicyAdminAccess,
  PolicyBadRequest,
  PolicyForbidden,
  CLERK_ORG_ADMIN_ROLE,
  PolicyHttpApi,
  PolicyInternalError,
  PolicyPreconditionFailed,
  PolicyReadAccess,
  PolicyRequestErrors,
  PolicyUnauthorized,
} from "@t3tools/contracts/plana-policy";
import type { ClerkTokenVerifier } from "./clerkAuth.ts";
import * as PolicyCrypto from "./crypto.ts";
import * as PolicyControlPlane from "./service.ts";

interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

type ReadPolicyOverlay = (input: {
  readonly orgId: string;
  readonly document: ManagedPolicyDocument;
}) => Effect.Effect<ManagedPolicyDocument>;

export interface PolicyHttpAuthConfig {
  /** Verifies a signed-in user's Clerk token; an organization admin may manage that organization. */
  readonly verifyClerkToken: ClerkTokenVerifier;
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-org scoped tokens; a token listed here can only access its own `orgId`. */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /**
   * Optional policy overlay applied only to read-level callers (sandboxes), never to org admins.
   * Keeps platform-managed gateway routing/tokens out of the admin UI and stored org documents.
   */
  readonly overlayReadPolicy?: ReadPolicyOverlay | undefined;
}

// Any origin, like the relay: every route needs a bearer token and none reads cookies. Desktop
// strips its `Origin` on remote requests, so an origin allowlist would refuse it.
const layerCors = HttpRouter.middleware(
  HttpMiddleware.cors({
    allowedMethods: ["GET", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type", "if-match", "if-none-match", "x-actor"],
    exposedHeaders: ["etag", "x-policy-version"],
    maxAge: 86_400,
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
  crypto: PolicyCrypto.PolicyCrypto["Service"],
): Effect.fn.Return<AuthPrincipal | null> {
  if (!token) return null;
  if (
    auth.readToken !== undefined &&
    (yield* crypto.tokensEqual(token, Redacted.value(auth.readToken)))
  ) {
    return { level: "read", scopedOrgId: null, identity: "read-token" };
  }
  for (const [orgId, scoped] of Object.entries(auth.orgTokens ?? {})) {
    if (
      scoped.admin !== undefined &&
      (yield* crypto.tokensEqual(token, Redacted.value(scoped.admin)))
    ) {
      return { level: "admin", scopedOrgId: orgId, identity: `org-admin:${orgId}` };
    }
    if (
      scoped.read !== undefined &&
      (yield* crypto.tokensEqual(token, Redacted.value(scoped.read)))
    ) {
      return { level: "read", scopedOrgId: orgId, identity: `org-read:${orgId}` };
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

const makeOrgAccess = (
  auth: PolicyHttpAuthConfig,
  level: PolicyAccessLevel["Service"],
  crypto: PolicyCrypto.PolicyCrypto["Service"],
) => ({
  bearer: Effect.fn("PolicyHttp.orgAccess")(function* <A, E, R>(
    httpEffect: Effect.Effect<A, E, R>,
    { credential }: { readonly credential: Redacted.Redacted<string> },
  ) {
    const { params } = yield* HttpRouter.RouteContext;
    const orgId = params.orgId;
    // `org_id` is varchar(128); a longer id would fail in Postgres as a 500.
    if (orgId === undefined || orgId.trim().length === 0 || orgId.length > 128) {
      return yield* new PolicyBadRequest({ error: "Malformed orgId path segment" });
    }
    const principal = yield* resolveAuthPrincipal(Redacted.value(credential).trim(), auth, crypto);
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
      Effect.provideService(PolicyAccessLevel, principal.level),
    );
  }),
});

const layerOrgAccess = (auth: PolicyHttpAuthConfig) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const crypto = yield* PolicyCrypto.PolicyCrypto;
      return Layer.mergeAll(
        Layer.succeed(PolicyReadAccess, makeOrgAccess(auth, "read", crypto)),
        Layer.succeed(PolicyAdminAccess, makeOrgAccess(auth, "admin", crypto)),
      );
    }),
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

// Cloudflare weakens the ETag of a response it compresses, so browsers send our tag back as W/"…".
const opaqueEtag = (header: string | undefined) => header?.trim().replace(/^W\//, "");

const toHttpError = (
  error:
    | PolicyControlPlane.PolicyValidationError
    | PolicyControlPlane.PolicyConflictError
    | PolicyCrypto.SecretCryptoError
    | PolicyControlPlane.PolicyStoreError,
) => {
  switch (error._tag) {
    case "PolicyValidationError":
      return Effect.fail(new PolicyBadRequest({ error: error.message }));
    case "PolicyConflictError":
      return Effect.fail(new PolicyPreconditionFailed({ error: error.message }));
    default:
      // The 500 body says only what failed; the log keeps the cause.
      return Effect.logError(error).pipe(
        Effect.andThen(Effect.fail(new PolicyInternalError({ error: error.message }))),
      );
  }
};

const layerHealthApi = HttpApiBuilder.group(PolicyHttpApi, "health", (handlers) =>
  handlers.handle("health", () => Effect.succeed({ ok: true })),
);

const layerOrgsApi = (overlayReadPolicy?: ReadPolicyOverlay) =>
  HttpApiBuilder.group(
    PolicyHttpApi,
    "orgs",
    Effect.fnUntraced(function* (handlers) {
      const service = yield* PolicyControlPlane.PolicyControlPlane;
      const crypto = yield* PolicyCrypto.PolicyCrypto;
      return handlers
        .handle(
          "getPolicy",
          Effect.fn("PolicyHttp.getPolicy")(function* ({ params, headers }) {
            const stored = yield* PolicyControlPlane.getOrStartOrgPolicy(
              params.orgId,
              yield* PolicyActor,
            ).pipe(
              // Already present at runtime; keeps it out of the per-request type.
              Effect.provideService(PolicyControlPlane.PolicyControlPlane, service),
              Effect.catch(toHttpError),
            );
            const accessLevel = yield* PolicyAccessLevel;
            const document =
              accessLevel === "read" && overlayReadPolicy !== undefined
                ? yield* overlayReadPolicy({ orgId: params.orgId, document: stored.document })
                : stored.document;
            const etag =
              document === stored.document ? stored.etag : yield* crypto.policyEtag(document);
            const versionHeaders = { etag, "x-policy-version": stored.version };
            if (opaqueEtag(headers["if-none-match"]) === etag) {
              return HttpApiSchema.withHeaders({ body: undefined, headers: versionHeaders });
            }
            return HttpApiSchema.withHeaders({
              body: document,
              headers: { ...versionHeaders, "cache-control": "no-cache" },
            });
          }),
        )
        .handle(
          "putPolicy",
          Effect.fn("PolicyHttp.putPolicy")(function* ({ params, headers, payload }) {
            const expectedEtag =
              headers["if-match"] !== undefined
                ? (opaqueEtag(headers["if-match"]) ?? "")
                : headers["if-none-match"]?.trim() === "*"
                  ? null
                  : undefined;
            const stored = yield* service
              .putOrgPolicy({
                orgId: params.orgId,
                document: payload,
                actor: yield* PolicyActor,
                expectedEtag,
              })
              .pipe(Effect.catch(toHttpError));
            return HttpApiSchema.withHeaders({
              body: stored,
              headers: { etag: stored.etag, "x-policy-version": stored.version },
            });
          }),
        )
        .handle(
          "listSecrets",
          Effect.fn("PolicyHttp.listSecrets")(function* ({ params }) {
            const secrets = yield* service
              .listSecrets(params.orgId)
              .pipe(Effect.catch(toHttpError));
            return { secrets };
          }),
        )
        .handle(
          "putSecret",
          Effect.fn("PolicyHttp.putSecret")(function* ({ params, payload }) {
            const secret = yield* service
              .putSecret({ ...payload, orgId: params.orgId, actor: yield* PolicyActor })
              .pipe(Effect.catch(toHttpError));
            return { secret };
          }),
        )
        .handle(
          "deleteSecret",
          Effect.fn("PolicyHttp.deleteSecret")(function* ({ params, query }) {
            if (!query.name) {
              return yield* new PolicyBadRequest({ error: "name query parameter is required" });
            }
            const removed = yield* service
              .deleteSecret({
                orgId: params.orgId,
                name: query.name,
                actor: yield* PolicyActor,
              })
              .pipe(Effect.catch(toHttpError));
            return { removed };
          }),
        )
        .handle(
          "listAuditLog",
          Effect.fn("PolicyHttp.listAuditLog")(function* ({ params, query }) {
            const limit = query.limit?.trim() ? Number(query.limit) : Number.NaN;
            const entries = yield* service
              .listAuditLog(params.orgId, Number.isFinite(limit) ? limit : undefined)
              .pipe(Effect.catch(toHttpError));
            return { entries };
          }),
        );
    }),
  );

/** The policy service's routes, CORS, and fallback 404, ready for `HttpRouter.toHttpEffect`. */
export const layer = (auth: PolicyHttpAuthConfig) =>
  Layer.merge(
    HttpApiBuilder.layer(PolicyHttpApi).pipe(
      Layer.provide([
        layerHealthApi,
        layerOrgsApi(auth.overlayReadPolicy).pipe(
          Layer.provide([layerOrgAccess(auth), layerRequestErrors]),
        ),
      ]),
      Layer.provide([Http.Platform, layerCors]),
    ),
    layerNotFoundRoute,
  );
