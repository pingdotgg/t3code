import { SecretReference } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { timingSafeEqual } from "./crypto.ts";
import { PolicyControlPlane, type PutSecretInput } from "./service.ts";

export interface OrgScopedTokens {
  readonly read?: Redacted.Redacted<string> | undefined;
  readonly admin?: Redacted.Redacted<string> | undefined;
}

export interface PolicyHttpAuthConfig {
  readonly adminToken: Redacted.Redacted<string>;
  readonly readToken?: Redacted.Redacted<string> | undefined;
  /** Per-org scoped tokens; a token listed here can only access its own `orgId`. */
  readonly orgTokens?: Readonly<Record<string, OrgScopedTokens>> | undefined;
  /** Explicit browser CORS allowlist; omits `Access-Control-Allow-Origin` for unlisted origins. */
  readonly allowedOrigins?: ReadonlyArray<string> | undefined;
}

const buildCorsHeaders = (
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

const makeResponders = (corsHeaders: Record<string, string>) => ({
  json: (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
    HttpServerResponse.jsonUnsafe(body, {
      status,
      headers: { ...corsHeaders, ...extraHeaders },
    }),
  empty: (status: number, extraHeaders?: Record<string, string>) =>
    HttpServerResponse.empty({ status, headers: { ...corsHeaders, ...extraHeaders } }),
});

const bearerTokenOf = (authorization: string | undefined): string | undefined => {
  if (!authorization) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim();
};

const PutSecretBodySchema = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("encrypted"),
    value: Schema.String.check(Schema.isMinLength(1)),
    userId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("reference"),
    providerRef: SecretReference,
    userId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
const decodePutSecretBodyExit = Schema.decodeUnknownExit(PutSecretBodySchema, {
  onExcessProperty: "error",
});

interface AuthPrincipal {
  readonly level: "read" | "admin";
  readonly scopedOrgId: string | null;
  readonly identity: string;
}

const resolveAuthPrincipal = Effect.fn("PolicyHttp.resolveAuthPrincipal")(function* (
  authorization: string | undefined,
  auth: PolicyHttpAuthConfig,
): Effect.fn.Return<AuthPrincipal | null> {
  const token = bearerTokenOf(authorization);
  if (!token) return null;
  if (yield* timingSafeEqual(token, Redacted.value(auth.adminToken))) {
    return { level: "admin", scopedOrgId: null, identity: "super-admin" };
  }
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
  return null;
});

const sanitizeActorLabel = (identity: string, raw: string | undefined): string => {
  const trimmed = raw
    ?.trim()
    .replace(/[^A-Za-z0-9_.@-]/g, "")
    .slice(0, 64);
  return trimmed ? `${identity}(${trimmed})` : identity;
};

const decodeUriSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const parseOptionalUserId = (
  raw: string | null | undefined,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } => {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false };
  return { ok: true, value: trimmed };
};

/** HTTP router for org policies (ETag/304), synced user settings, effective previews, and write-only secrets. */
export const makePolicyHttpHandler = Effect.fn("makePolicyHttpHandler")(
  function* (auth: PolicyHttpAuthConfig) {
    const request = yield* HttpServerRequest;
    const service = yield* PolicyControlPlane;
    const { json, empty } = makeResponders(
      buildCorsHeaders(request.headers.origin, auth.allowedOrigins),
    );

    if (request.method === "OPTIONS") return empty(204);

    const url = new URL(request.url, "https://policy.plana.local");
    const segments = url.pathname.split("/").filter(Boolean);
    const principal = yield* resolveAuthPrincipal(request.headers.authorization, auth);

    const requireRead = (orgId: string) => {
      if (principal === null) return json({ error: "Unauthorized" }, 401);
      if (principal.scopedOrgId !== null && principal.scopedOrgId !== orgId) {
        return json({ error: "Forbidden" }, 403);
      }
      return null;
    };
    const requireAdmin = (orgId: string) => {
      if (principal === null) return json({ error: "Unauthorized" }, 401);
      if (
        principal.level !== "admin" ||
        (principal.scopedOrgId !== null && principal.scopedOrgId !== orgId)
      ) {
        return json({ error: "Forbidden" }, 403);
      }
      return null;
    };

    if (segments.length === 1 && segments[0] === "health") {
      return json({ ok: true });
    }

    // /v1/orgs/:orgId/...
    if (segments[0] !== "v1" || segments[1] !== "orgs" || !segments[2]) {
      return json({ error: "Not found" }, 404);
    }
    const orgId = decodeUriSegment(segments[2]);
    if (orgId === null || orgId.trim().length === 0) {
      return json({ error: "Malformed orgId path segment" }, 400);
    }
    const actor = sanitizeActorLabel(
      principal?.identity ?? "anonymous",
      request.headers["x-actor"],
    );
    const resource = segments[3];

    // GET /v1/orgs/:orgId/policy (compatible with T3 Server `T3CODE_POLICY_URL`)
    if (resource === "policy" && segments.length === 4) {
      if (request.method === "GET") {
        const denied = requireRead(orgId);
        if (denied) return denied;
        const stored = yield* service.getOrgPolicy(orgId);
        if (stored === null) return empty(404);
        const ifNoneMatch = request.headers["if-none-match"];
        if (ifNoneMatch && ifNoneMatch.trim() === stored.etag) {
          return empty(304, {
            etag: stored.etag,
            "x-policy-version": String(stored.version),
          });
        }
        return json(stored.document, 200, {
          etag: stored.etag,
          "x-policy-version": String(stored.version),
          "cache-control": "no-cache",
        });
      }
      if (request.method === "PUT") {
        const denied = requireAdmin(orgId);
        if (denied) return denied;
        const body = yield* request.json;
        const ifMatch = request.headers["if-match"]?.trim();
        const ifNoneMatch = request.headers["if-none-match"]?.trim();
        const expectedEtag =
          ifMatch && ifMatch.length > 0 ? ifMatch : ifNoneMatch === "*" ? null : undefined;
        const stored = yield* service.putOrgPolicy({ orgId, document: body, actor, expectedEtag });
        return json(stored, 200, {
          etag: stored.etag,
          "x-policy-version": String(stored.version),
        });
      }
    }

    // GET|PUT /v1/orgs/:orgId/users/:userId/settings
    if (
      resource === "users" &&
      segments[4] &&
      segments[5] === "settings" &&
      segments.length === 6
    ) {
      const userId = decodeUriSegment(segments[4]);
      if (userId === null || userId.trim().length === 0) {
        return json({ error: "Malformed userId path segment" }, 400);
      }
      if (request.method === "GET") {
        const denied = requireRead(orgId);
        if (denied) return denied;
        const settings = yield* service.getUserSettings(orgId, userId);
        return json({ orgId, userId, settings: settings ?? {} });
      }
      if (request.method === "PUT") {
        const denied = requireAdmin(orgId);
        if (denied) return denied;
        const body = yield* request.json;
        const saved = yield* service.putUserSettings({ orgId, userId, settings: body, actor });
        return json({ orgId, userId, settings: saved });
      }
    }

    // GET /v1/orgs/:orgId/effective/:userId
    if (
      resource === "effective" &&
      segments[4] &&
      segments.length === 5 &&
      request.method === "GET"
    ) {
      const denied = requireRead(orgId);
      if (denied) return denied;
      const userId = decodeUriSegment(segments[4]);
      if (userId === null || userId.trim().length === 0) {
        return json({ error: "Malformed userId path segment" }, 400);
      }
      const effective = yield* service.getEffectiveConfig(orgId, userId);
      return json(effective);
    }

    // GET|PUT|DELETE /v1/orgs/:orgId/secrets(?userId=...)
    if (resource === "secrets" && segments.length === 4) {
      const queryUserId = parseOptionalUserId(url.searchParams.get("userId"));
      if (!queryUserId.ok) {
        return json({ error: "userId must be non-empty when specified" }, 400);
      }
      if (request.method === "GET") {
        const denied = requireAdmin(orgId);
        if (denied) return denied;
        const secrets = yield* service.listSecrets(orgId, queryUserId.value);
        return json({ secrets });
      }
      if (request.method === "PUT") {
        const denied = requireAdmin(orgId);
        if (denied) return denied;
        const rawBody = yield* request.json;
        const decoded = decodePutSecretBodyExit(rawBody);
        if (Exit.isFailure(decoded)) {
          return json(
            {
              error:
                'Invalid secret payload: provide kind="encrypted" with non-empty value or kind="reference" with providerRef.',
            },
            400,
          );
        }
        const body = decoded.value;
        const bodyUserId = parseOptionalUserId(body.userId ?? queryUserId.value);
        if (!bodyUserId.ok) {
          return json({ error: "userId must be non-empty when specified" }, 400);
        }
        const input: PutSecretInput =
          body.kind === "reference"
            ? {
                orgId,
                userId: bodyUserId.value,
                name: body.name,
                kind: "reference",
                providerRef: body.providerRef,
                actor,
              }
            : {
                orgId,
                userId: bodyUserId.value,
                name: body.name,
                kind: "encrypted",
                value: Redacted.make(body.value),
                actor,
              };
        const saved = yield* service.putSecret(input);
        return json({ secret: saved });
      }
      if (request.method === "DELETE") {
        const denied = requireAdmin(orgId);
        if (denied) return denied;
        const name = url.searchParams.get("name");
        if (!name) return json({ error: "name query parameter is required" }, 400);
        const removed = yield* service.deleteSecret({
          orgId,
          userId: queryUserId.value,
          name,
          actor,
        });
        return json({ removed });
      }
    }

    // GET /v1/orgs/:orgId/audit
    if (resource === "audit" && segments.length === 4 && request.method === "GET") {
      const denied = requireAdmin(orgId);
      if (denied) return denied;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const entries = yield* service.listAuditLog(orgId, Number.isFinite(limit) ? limit : 50);
      return json({ entries });
    }

    return json({ error: "Not found" }, 404);
  },
  (effect, auth) => {
    const fail = Effect.fn("PolicyHttp.errorResponse")(function* (error: string, status: number) {
      const request = yield* HttpServerRequest;
      return makeResponders(buildCorsHeaders(request.headers.origin, auth.allowedOrigins)).json(
        { error },
        status,
      );
    });
    return effect.pipe(
      Effect.catchTags({
        PolicyValidationError: (err) => fail(err.message, 400),
        PolicyConflictError: (err) => fail(err.message, 412),
        SecretCryptoError: (err) => fail(err.message, 500),
        PolicyStoreError: (err) => fail(err.message, 500),
        HttpServerError: () => fail("Invalid JSON request body", 400),
      }),
    );
  },
);
