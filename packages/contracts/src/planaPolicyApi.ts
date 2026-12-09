import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";

import { ManagedPolicyDocument } from "./managedPolicy.ts";
import { SecretReference } from "./secretReference.ts";

/** Clerk's built-in organization admin role key. */
export const CLERK_ORG_ADMIN_ROLE = "org:admin";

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
  "@t3tools/contracts/planaPolicyApi/PolicyActor",
) {}

/** Whether the authenticated caller holds read-only (sandbox) or org-admin access. */
export class PolicyAccessLevel extends Context.Service<PolicyAccessLevel, "read" | "admin">()(
  "@t3tools/contracts/planaPolicyApi/PolicyAccessLevel",
) {}

const orgAccess = {
  error: [PolicyBadRequest, PolicyUnauthorized, PolicyForbidden],
  security: { bearer: HttpApiSecurity.bearer },
} as const;

/** The read token, this org's scoped tokens, or a Clerk admin of this org. */
export class PolicyReadAccess extends HttpApiMiddleware.Service<
  PolicyReadAccess,
  { provides: PolicyActor | PolicyAccessLevel }
>()("PolicyReadAccess", orgAccess) {}

/** This org's scoped admin token, or a Clerk admin of this org. */
export class PolicyAdminAccess extends HttpApiMiddleware.Service<
  PolicyAdminAccess,
  { provides: PolicyActor | PolicyAccessLevel }
>()("PolicyAdminAccess", orgAccess) {}

/** Renders request decoding failures as the API's `{ error }` 400 body. */
export class PolicyRequestErrors extends HttpApiMiddleware.Service<PolicyRequestErrors>()(
  "PolicyRequestErrors",
  { error: PolicyBadRequest },
) {}

/** The `getPolicy` path for an org, the path its sandboxes poll through `T3CODE_POLICY_URL`. */
export const orgPolicyPath = (orgId: string) => `/v1/orgs/${encodeURIComponent(orgId)}/policy`;

const StoredOrgPolicy = Schema.Struct({
  orgId: Schema.String,
  version: Schema.Number,
  etag: Schema.String,
  document: ManagedPolicyDocument,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});
export type StoredOrgPolicy = typeof StoredOrgPolicy.Type;

const SecretMetadata = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["encrypted", "reference"]),
  providerRef: Schema.NullOr(SecretReference),
  keyVersion: Schema.Number,
  updatedBy: Schema.String,
  updatedAt: Schema.String,
});
export type SecretMetadata = typeof SecretMetadata.Type;

// Plain strings: rows written before user scopes were dropped may carry other values.
const AuditLogEntry = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  scope: Schema.String,
  action: Schema.String,
  key: Schema.String,
  actor: Schema.String,
  summary: Schema.String,
  createdAt: Schema.String,
});
export type AuditLogEntry = typeof AuditLogEntry.Type;

const OrgParams = { orgId: Schema.String };
const serviceErrors = [PolicyBadRequest, PolicyPreconditionFailed, PolicyInternalError];

const PolicyVersionHeaders = { etag: Schema.String, "x-policy-version": Schema.FiniteFromString };

export const PutSecretPayload = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("encrypted"),
    value: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
  }),
  Schema.Struct({
    name: Schema.String,
    kind: Schema.Literal("reference"),
    providerRef: SecretReference,
  }),
]);
export type PutSecretPayload = typeof PutSecretPayload.Type;

const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("health", "/health", { success: Schema.Struct({ ok: Schema.Boolean }) }),
);

const OrgsGroup = HttpApiGroup.make("orgs")
  .add(
    // `T3CODE_POLICY_URL` target (`orgPolicyPath`); see apps/server/src/policy/ManagedPolicy.ts.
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
      error: serviceErrors,
    }).middleware(PolicyReadAccess),
    HttpApiEndpoint.put("putPolicy", "/v1/orgs/:orgId/policy", {
      params: OrgParams,
      headers: {
        "if-match": Schema.optional(Schema.String),
        "if-none-match": Schema.optional(Schema.String),
      },
      payload: Schema.Json,
      success: HttpApiSchema.WithHeaders(StoredOrgPolicy, PolicyVersionHeaders),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.get("listSecrets", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      success: Schema.Struct({ secrets: Schema.Array(SecretMetadata) }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.put("putSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      payload: PutSecretPayload,
      success: Schema.Struct({ secret: SecretMetadata }),
      error: serviceErrors,
    })
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
      .middleware(PolicyAdminAccess),
    HttpApiEndpoint.delete("deleteSecret", "/v1/orgs/:orgId/secrets", {
      params: OrgParams,
      query: { name: Schema.optional(Schema.String) },
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
    HttpApiEndpoint.get("listAuditLog", "/v1/orgs/:orgId/audit", {
      params: OrgParams,
      query: { limit: Schema.optional(Schema.String) },
      success: Schema.Struct({ entries: Schema.Array(AuditLogEntry) }),
      error: serviceErrors,
    }).middleware(PolicyAdminAccess),
  )
  .middleware(PolicyRequestErrors);

/** Org policies (ETag/304), write-only org secrets, and the audit log. */
export const PolicyHttpApi = HttpApi.make("PlanaPolicyApi").add(HealthGroup, OrgsGroup);
