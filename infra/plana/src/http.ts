import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { ManagedPolicyDocument } from "@t3tools/contracts";
import {
  CLERK_ORG_ADMIN_ROLE,
  PolicyAccessLevel,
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
} from "@t3tools/contracts";
import { verifyPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Http from "alchemy/Http";
import * as Clock from "effect/Clock";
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

import type { ClerkTokenVerifier } from "./clerkAuth.ts";
import { mintSandboxBackupCredentials, verifySandboxBackupToken } from "./sandboxBackup.ts";
import * as PolicyControlPlane from "./service.ts";

type ReadPolicyOverlay = (input: {
  readonly orgId: string;
  readonly document: ManagedPolicyDocument;
}) => Effect.Effect<ManagedPolicyDocument>;

export interface PolicyHttpBackupConfig {
  readonly tokenKey: Redacted.Redacted<string>;
  readonly getParentCredentials: Effect.Effect<Cloudflare.R2.S3CredentialsValue>;
}

export interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  /** Verifies a signed-in user's Clerk token; an organization admin may manage that organization. */
  readonly verifyClerkToken: ClerkTokenVerifier;
  /** Shared HMAC key for verifying per-org/per-user sandbox policy tokens minted by the relay. */
  readonly policySigningKey?: Redacted.Redacted<string> | undefined;
  /** Static token with read access to every organization's policy (`PLANA_POLICY_READ_TOKEN`). */
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-organization read/admin tokens (`PLANA_POLICY_ORG_TOKENS`). */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /**
   * Optional policy overlay applied only to read-level callers (sandboxes), never to org admins.
   * Keeps platform-managed gateway routing/tokens out of the admin UI and stored org documents.
   */
  readonly overlayReadPolicy?: ReadPolicyOverlay | undefined;
  /** Enables `GET /v1/sandbox-backup-credentials` for sandbox boot restores/backups. */
  readonly backup?: PolicyHttpBackupConfig | undefined;
}

const encoder = new TextEncoder();

const tokensEqual = Effect.fn("PolicyHttp.tokensEqual")(function* (left: string, right: string) {
  const [leftDigest, rightDigest] = yield* Effect.promise(() =>
    Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(left)),
      crypto.subtle.digest("SHA-256", encoder.encode(right)),
    ]),
  );
  const a = new Uint8Array(leftDigest);
  const b = new Uint8Array(rightDigest);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
});

// Any origin, like the relay: every route needs a bearer token and none reads cookies. Desktop
// strips its `Origin` on remote requests, so an origin allowlist would refuse it.
const layerCors = HttpRouter.middleware(
  HttpMiddleware.cors({
    allowedMethods: ["GET", "PUT", "OPTIONS"],
    allowedHeaders: [
      "authorization",
      "b3",
      "content-type",
      "if-match",
      "if-none-match",
      "traceparent",
      "x-actor",
    ],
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
): Effect.fn.Return<AuthPrincipal | null> {
  if (!token) return null;
  if (auth.policySigningKey !== undefined) {
    const verified = yield* verifyPolicyReadToken(auth.policySigningKey, token);
    if (verified !== undefined) {
      return {
        level: "read",
        scopedOrgId: verified.orgId,
        identity: `sandbox-policy:${verified.orgId}:${verified.userId}`,
      };
    }
  }
  if (auth.readToken !== undefined && (yield* tokensEqual(token, Redacted.value(auth.readToken)))) {
    return { level: "read", scopedOrgId: null, identity: "read-token" };
  }
  for (const [orgId, scoped] of Object.entries(auth.orgTokens ?? {})) {
    if (scoped.admin !== undefined && (yield* tokensEqual(token, Redacted.value(scoped.admin)))) {
      return { level: "admin", scopedOrgId: orgId, identity: `org-admin:${orgId}` };
    }
    if (scoped.read !== undefined && (yield* tokensEqual(token, Redacted.value(scoped.read)))) {
      return { level: "read", scopedOrgId: orgId, identity: `org-read:${orgId}` };
    }
  }
  const claims = yield* auth.verifyClerkToken(token).pipe(
    Effect.catchTags({
      ClerkTokenRejected: (error) =>
        (error.cause === "verify_token_timed_out"
          ? Effect.logWarning("Clerk token verification timed out")
          : Effect.void
        ).pipe(Effect.as(null)),
    }),
  );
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

const makeOrgAccess = (auth: PolicyHttpAuthConfig, level: PolicyAccessLevel["Service"]) => ({
  bearer: Effect.fn("PolicyHttp.orgAccess")(function* <A, E, R>(
    httpEffect: Effect.Effect<A, E, R>,
    { credential }: { readonly credential: Redacted.Redacted<string> },
  ) {
    const { params } = yield* HttpRouter.RouteContext;
    const orgId = params.orgId;
    if (orgId === undefined || orgId.trim().length === 0 || orgId.length > 128) {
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
      Effect.provideService(PolicyAccessLevel, principal.level),
    );
  }),
});

const layerOrgAccess = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    Layer.succeed(PolicyReadAccess, makeOrgAccess(auth, "read")),
    Layer.succeed(PolicyAdminAccess, makeOrgAccess(auth, "admin")),
  );

const INVALID_JSON = "Invalid JSON request body";

const layerRequestErrors = HttpApiMiddleware.layerSchemaErrorTransform(
  PolicyRequestErrors,
  (error) => {
    if (error.kind !== "Payload") return Effect.fail(error);
    return Effect.fail(new PolicyBadRequest({ error: INVALID_JSON }));
  },
);

// Cloudflare weakens the ETag of a response it compresses, so browsers send our tag back as W/"…".
const opaqueEtag = (header: string | undefined) => header?.trim().replace(/^W\/(?=")/, "");

const toHttpError = (
  error:
    | PolicyControlPlane.PolicyValidationError
    | PolicyControlPlane.PolicyConflictError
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
      return handlers
        .handle(
          "getPolicy",
          Effect.fn("PolicyHttp.getPolicy")(function* ({ params, headers }) {
            const stored = yield* service
              .getOrgPolicy(params.orgId)
              .pipe(Effect.catch(toHttpError));
            const accessLevel = yield* PolicyAccessLevel;
            const document =
              accessLevel === "read" && overlayReadPolicy !== undefined
                ? yield* overlayReadPolicy({ orgId: params.orgId, document: stored.document })
                : stored.document;
            const etag =
              document === stored.document
                ? stored.etag
                : yield* PolicyControlPlane.computePolicyEtag(document);
            const versionHeaders = { etag, "x-policy-version": stored.version };
            if (opaqueEtag(headers["if-none-match"]) === etag) {
              return HttpApiSchema.withHeaders({ body: undefined, headers: versionHeaders });
            }
            return HttpApiSchema.withHeaders({
              body: document,
              headers: { ...versionHeaders, "cache-control": "private, no-store" },
            });
          }),
        )
        .handle(
          "putPolicy",
          Effect.fn("PolicyHttp.putPolicy")(function* ({ params, headers, payload }) {
            const expectedEtag =
              headers["if-match"] !== undefined
                ? headers["if-match"].trim() === "*"
                  ? "*"
                  : (opaqueEtag(headers["if-match"]) ?? "")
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

/** Serves R2 prefix-scoped credentials for sandbox boot restores and Litestream backups. */
const layerSandboxBackupCredentialsRoute = (backup: PolicyHttpBackupConfig | undefined) =>
  HttpRouter.add(
    "GET",
    "/v1/sandbox-backup-credentials",
    Effect.gen(function* () {
      if (backup === undefined) {
        return HttpServerResponse.text("backups are not configured", { status: 503 });
      }
      const request = yield* HttpServerRequest.HttpServerRequest;
      const environmentId = yield* verifySandboxBackupToken(
        backup.tokenKey,
        request.headers.authorization ?? "",
      );
      if (environmentId === undefined) {
        return HttpServerResponse.text("unknown sandbox", { status: 403 });
      }
      const s3 = yield* backup.getParentCredentials;
      const now = yield* Clock.currentTimeMillis;
      const payload = yield* mintSandboxBackupCredentials(s3, `${environmentId}/`, now);
      return yield* HttpServerResponse.json(payload, {
        headers: { "cache-control": "private, no-store" },
      });
    }),
  );

/** The policy service's routes, CORS, and fallback 404, ready for `HttpRouter.toHttpEffect`. */
export const layer = (auth: PolicyHttpAuthConfig) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(PolicyHttpApi).pipe(
      Layer.provide([
        layerHealthApi,
        layerOrgsApi(auth.overlayReadPolicy).pipe(
          Layer.provide([layerOrgAccess(auth), layerRequestErrors]),
        ),
      ]),
      Layer.provide([Http.Platform, layerCors]),
    ),
    layerSandboxBackupCredentialsRoute(auth.backup),
    layerNotFoundRoute,
  );
