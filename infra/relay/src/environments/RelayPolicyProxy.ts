import { ManagedPolicyDocument } from "@t3tools/contracts";
import { orgPolicyPath } from "@t3tools/contracts";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export type RelayHostPolicyResult =
  | { readonly _tag: "Loaded"; readonly document: ManagedPolicyDocument; readonly etag?: string }
  | { readonly _tag: "NotModified"; readonly etag?: string }
  | { readonly _tag: "NotFound" };

export class RelayPolicyProxyError extends Schema.TaggedError<RelayPolicyProxyError>()(
  "RelayPolicyProxyError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class RelayPolicyProxy extends Context.Service<
  RelayPolicyProxy,
  {
    readonly getForUser: (input: {
      readonly userId: string;
      readonly ifNoneMatch?: string | undefined;
    }) => Effect.Effect<RelayHostPolicyResult, RelayPolicyProxyError>;
    readonly invalidate: (userId: string) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/RelayPolicyProxy") {}

export const layerNoop = Layer.succeed(
  RelayPolicyProxy,
  RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(() =>
      Effect.succeed({ _tag: "NotFound" as const }),
    ),
    invalidate: Effect.fn("RelayPolicyProxy.invalidate")(() => Effect.void),
  }),
);

const ClerkOrgMembershipsSchema = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        organization: Schema.Struct({
          id: Schema.String.check(Schema.isNonEmpty()),
        }),
      }),
    ),
  }),
);
const decodeClerkOrgMemberships = Schema.decodeUnknownExit(ClerkOrgMembershipsSchema);
const decodePolicyDocument = Schema.decodeUnknownExit(
  Schema.fromJsonString(ManagedPolicyDocument),
  { onExcessProperty: "error" },
);

const ORG_CACHE_TTL_MS = 30_000;

/**
 * Live relay-vouched policy proxy: resolves `userId -> orgId` (cached briefly so org switches
 * apply live), mints a read-only HMAC policy token scoped to `{ orgId, userId }`, and proxies
 * the policy read through the `PlanaPolicyApi` Worker binding (preserving `If-None-Match`/`ETag`/`304`).
 */
export const makeLive = (options: {
  readonly policySigningKey: Redacted.Redacted<string>;
  readonly policyBaseUrl: string;
  readonly policyClient: HttpClient.HttpClient;
  readonly resolveOrgId: (userId: string) => Effect.Effect<string | null, RelayPolicyProxyError>;
}): RelayPolicyProxy["Service"] => {
  const orgCache = new Map<string, { readonly orgId: string | null; readonly expiresAt: number }>();

  const cachedOrgId = Effect.fn("RelayPolicyProxy.resolveOrgId")(function* (userId: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = orgCache.get(userId);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.orgId;
    }
    const orgId = yield* options.resolveOrgId(userId);
    orgCache.set(userId, { orgId, expiresAt: now + ORG_CACHE_TTL_MS });
    return orgId;
  });

  return RelayPolicyProxy.of({
    getForUser: Effect.fn("RelayPolicyProxy.getForUser")(function* ({ userId, ifNoneMatch }) {
      const orgId = yield* cachedOrgId(userId);
      if (orgId === null) return { _tag: "NotFound" };

      const token = yield* signPolicyReadToken(options.policySigningKey, { orgId, userId });
      const url = new URL(orgPolicyPath(orgId), options.policyBaseUrl).href;
      let request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.bearerToken(token),
      );
      if (ifNoneMatch !== undefined && ifNoneMatch.trim().length > 0) {
        request = HttpClientRequest.setHeader(request, "if-none-match", ifNoneMatch);
      }

      const response = yield* options.policyClient
        .execute(request)
        .pipe(
          Effect.mapError(
            (cause) =>
              new RelayPolicyProxyError({ reason: "policy service request failed", cause }),
          ),
        );
      const etag = response.headers.etag ?? undefined;
      if (response.status === 304) {
        return { _tag: "NotModified", ...(etag === undefined ? {} : { etag }) };
      }
      if (response.status === 404) {
        return { _tag: "NotFound" };
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new RelayPolicyProxyError({
          reason: `policy service returned HTTP ${response.status}`,
        });
      }
      const bodyText = yield* response.text.pipe(
        Effect.mapError(
          (cause) =>
            new RelayPolicyProxyError({ reason: "failed reading policy service response", cause }),
        ),
      );
      const decoded = decodePolicyDocument(bodyText);
      if (Exit.isFailure(decoded)) {
        return yield* new RelayPolicyProxyError({
          reason: "policy service returned invalid ManagedPolicyDocument",
          cause: decoded.cause,
        });
      }
      return {
        _tag: "Loaded",
        document: decoded.value,
        ...(etag === undefined ? {} : { etag }),
      };
    }),
    invalidate: Effect.fn("RelayPolicyProxy.invalidate")((userId: string) =>
      Effect.sync(() => {
        orgCache.delete(userId);
      }),
    ),
  });
};

/** Fetches all current Clerk organization ids for a user via Clerk's Backend API. */
export const makeClerkOrgMembershipsResolver = (input: {
  readonly clerkSecretKey: string;
  readonly httpClient: HttpClient.HttpClient;
}): ((userId: string) => Effect.Effect<ReadonlyArray<string>, RelayPolicyProxyError>) =>
  Effect.fn("RelayPolicyProxy.resolveClerkOrgMemberships")(function* (userId: string) {
    const request = HttpClientRequest.get(
      `https://api.clerk.com/v1/users/${encodeURIComponent(userId)}/organization_memberships?limit=100`,
    ).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
      HttpClientRequest.bearerToken(input.clerkSecretKey),
    );
    const response = yield* input.httpClient
      .execute(request)
      .pipe(
        Effect.mapError(
          (cause) =>
            new RelayPolicyProxyError({ reason: "clerk org membership lookup failed", cause }),
        ),
      );
    if (response.status === 404) return [];
    if (response.status < 200 || response.status >= 300) {
      return yield* new RelayPolicyProxyError({
        reason: `clerk org membership lookup returned HTTP ${response.status}`,
      });
    }
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new RelayPolicyProxyError({ reason: "failed reading clerk org memberships", cause }),
      ),
    );
    const decoded = decodeClerkOrgMemberships(text);
    if (Exit.isFailure(decoded)) return [];
    return decoded.value.data.map((entry) => entry.organization.id);
  });

/** Resolves a Clerk user's active organization id via Clerk's Backend API. */
export const makeClerkOrgResolver = (input: {
  readonly clerkSecretKey: string;
  readonly httpClient: HttpClient.HttpClient;
}): ((userId: string) => Effect.Effect<string | null, RelayPolicyProxyError>) => {
  const resolveMemberships = makeClerkOrgMembershipsResolver(input);
  return Effect.fn("RelayPolicyProxy.resolveClerkOrgId")(function* (userId: string) {
    const memberships = yield* resolveMemberships(userId);
    return memberships[0] ?? null;
  });
};
