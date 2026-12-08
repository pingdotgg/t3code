import { ManagedPolicyDocument, SecretReference } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";

export class PolicyBadRequest extends Schema.Error<PolicyBadRequest>("PolicyBadRequest")(
  { error: Schema.String },
  { httpApiStatus: 400 },
) {}

export class PolicyUnauthorized extends Schema.Error<PolicyUnauthorized>("PolicyUnauthorized")(
  { error: Schema.String },
  { httpApiStatus: 401 },
) {}

export class PolicyForbidden extends Schema.Error<PolicyForbidden>("PolicyForbidden")(
  { error: Schema.String },
  { httpApiStatus: 403 },
) {}

export class PolicyPreconditionFailed extends Schema.Error<PolicyPreconditionFailed>(
  "PolicyPreconditionFailed",
)({ error: Schema.String }, { httpApiStatus: 412 }) {}

export class PolicyInternalError extends Schema.Error<PolicyInternalError>("PolicyInternalError")(
  { error: Schema.String },
  { httpApiStatus: 500 },
) {}

/** The audit label for the authenticated caller: its token identity plus any `x-actor` hint. */
export class PolicyActor extends Context.Service<PolicyActor, string>()(
  "t3code-plana-policy/api/PolicyActor",
) {}

const orgAccess = {
  error: [PolicyBadRequest, PolicyUnauthorized, PolicyForbidden],
  security: { bearer: HttpApiSecurity.bearer },
} as const;

/** The read token, this org's scoped tokens, or a Clerk admin of this org. */
export class PolicyReadAccess extends HttpApiMiddleware.Service<
  PolicyReadAccess,
  { provides: PolicyActor }
>()("PolicyReadAccess", orgAccess) {}

/** This org's scoped admin token, or a Clerk admin of this org. */
export class PolicyAdminAccess extends HttpApiMiddleware.Service<
  PolicyAdminAccess,
  { provides: PolicyActor }
>()("PolicyAdminAccess", orgAccess) {}

/** Renders request decoding failures as the API's `{ error }` 400 body. */
export class PolicyRequestErrors extends HttpApiMiddleware.Service<PolicyRequestErrors>()(
  "PolicyRequestErrors",
  { error: PolicyBadRequest },
) {}

/** The policy API's production host, served by `worker.ts`. */
export const POLICY_PROD_DOMAIN = "policy.planasolutions.ai";

/** The production `getPolicy` URL for an org, the value its sandboxes get as `T3CODE_POLICY_URL`. */
export const prodOrgPolicyUrl = (orgId: string) =>
  `https://${POLICY_PROD_DOMAIN}/v1/orgs/${encodeURIComponent(orgId)}/policy`;

const OrgParams = { orgId: Schema.String };
const UserParams = { orgId: Schema.String, userId: Schema.String };
const UserScopeQuery = { userId: Schema.optional(Schema.String) };
const serviceErrors = [PolicyBadRequest, PolicyPreconditionFailed, PolicyInternalError];

const PolicyVersionHeaders = { etag: Schema.String, "x-policy-version": Schema.FiniteFromString };

export const PutSecretPayload = Schema.Union([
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

const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("health", "/health", { success: Schema.Struct({ ok: Schema.Boolean }) }),
);

const OrgsGroup = HttpApiGroup.make("orgs")
  .add(
    // `T3CODE_POLICY_URL` target (`prodOrgPolicyUrl`); see apps/server/src/policy/ManagedPolicy.ts.
    HttpApiEndpoint.get("getPolicy", "/v1/orgs/:orgId/policy", {
      params: OrgParams,
      headers: { "if-none-match": Schema.optional(Schema.String) },
      success: [
        HttpApiSchema.WithHeaders(ManagedPolicyDocument, {
          ...PolicyVersionHeaders,
          "cache-control": Schema.String,
        }),
        HttpApiSchema.WithHeaders(HttpApiSchema.Empty(304), PolicyVersionHeaders),
      ],
      error: [HttpApiError.NotFoundNoContent, ...serviceErrors],
    }).middleware(PolicyReadAccess),
    HttpApiEndpoint.put("putPolicy", "/v1/orgs/:orgId/policy", {
      params: OrgParams,
      headers: {
        "if-match": Schema.optional(Schema.String),
        "if-none-match": Schema.optional(Schema.String),
      },
      payload: Schema.Json,
      success: HttpApiSchema.WithHeaders(Schema.Unknown, PolicyVersionHeaders),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.get("getUserSettings", "/v1/orgs/:orgId/users/:userId/settings", {
      params: UserParams,
      success: Schema.Struct({
        orgId: Schema.String,
        userId: Schema.String,
        settings: Schema.Unknown,
      }),
      error: serviceErrors,
    }).middleware(PolicyReadAccess),
    HttpApiEndpoint.put("putUserSettings", "/v1/orgs/:orgId/users/:userId/settings", {
      params: UserParams,
      payload: Schema.Json,
      success: Schema.Struct({
        orgId: Schema.String,
        userId: Schema.String,
        settings: Schema.Unknown,
      }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.get("getEffectiveConfig", "/v1/orgs/:orgId/effective/:userId", {
      params: UserParams,
      success: Schema.Unknown,
      error: serviceErrors,
    }).middleware(PolicyReadAccess),
    HttpApiEndpoint.get("listSecrets", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: UserScopeQuery,
      success: Schema.Struct({ secrets: Schema.Array(Schema.Unknown) }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.put("putSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: UserScopeQuery,
      payload: PutSecretPayload,
      success: Schema.Struct({ secret: Schema.Unknown }),
      error: serviceErrors,
    })
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
      .middleware(PolicyAdminAccess),
    HttpApiEndpoint.delete("deleteSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: { ...UserScopeQuery, name: Schema.optional(Schema.String) },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.get("listAuditLog", "/v1/orgs/:orgId/audit", {
      params: OrgParams,
      query: { limit: Schema.optional(Schema.String) },
      success: Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
  )
  .middleware(PolicyRequestErrors);

/** Org policies (ETag/304), synced user settings, effective previews, write-only secrets, and the audit log. */
export const PolicyHttpApi = HttpApi.make("PlanaPolicyApi").add(HealthGroup, OrgsGroup);
