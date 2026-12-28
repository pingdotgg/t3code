/**
 * Contract of the CabriCode admin dashboard. A superadmin reaches the whole instance; an org's
 * owners and admins reach their own orgs. Anything outside the caller's reach is not found.
 */
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity";
import * as OpenApi from "effect/http-api/OpenApi";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  CabriCodeAuthError,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeOrgRole,
  CabriCodeSharedThreadListPage,
  CabriCodeSharedThreadListQuery,
  CabriCodeValidationError,
} from "./cabricodeCloud.ts";
import { CabriCodeGrantAccessLevel } from "./cabricodeEnvironment.ts";
import { RelayManagedEndpointProviderKind } from "./relay.ts";

// Identity

export const CabriCodeInstanceRole = Schema.Literals(["superadmin", "user"]);
export type CabriCodeInstanceRole = typeof CabriCodeInstanceRole.Type;

/** Who an admin request acts as. Handlers still check the role each operation needs. */
export class CabriCodeAdminPrincipal extends Context.Service<
  CabriCodeAdminPrincipal,
  {
    readonly userId: string;
    readonly email: string;
    readonly instanceRole: CabriCodeInstanceRole;
    /** Every org the caller belongs to, not only those they manage. */
    readonly orgMemberships: ReadonlyArray<{
      readonly orgId: CabriCodeOrgId;
      readonly role: CabriCodeOrgRole;
    }>;
  }
>()("@t3tools/contracts/cabricodeAdmin/CabriCodeAdminPrincipal") {}

export class CabriCodeAdminAuth extends HttpApiMiddleware.Service<
  CabriCodeAdminAuth,
  { provides: CabriCodeAdminPrincipal }
>()("CabriCodeAdminAuth", {
  error: CabriCodeAuthError,
  security: {
    bearer: HttpApiSecurity.http({ scheme: "bearer" }).pipe(
      HttpApiSecurity.annotate(
        OpenApi.Description,
        "Better Auth session JWT. API keys and environment credentials are refused.",
      ),
    ),
  },
}) {}

// Names and addresses are plain strings: one odd stored value must not fail a whole list.

const Cursor = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const PageQuery = {
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(200))),
  cursor: Schema.optional(Cursor),
};
const NextCursor = Schema.NullOr(Cursor);

// Audit logs

export const CabriCodeAuditLog = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Null for what happened to the instance rather than in an org. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  actorUserId: Schema.NullOr(Schema.String),
  /** Null when the server acted by itself, or the account is gone. */
  actorEmail: Schema.NullOr(Schema.String),
  action: Schema.String,
  targetType: Schema.NullOr(Schema.String),
  targetId: Schema.NullOr(Schema.String),
  ipAddress: Schema.NullOr(Schema.String),
  userAgent: Schema.NullOr(Schema.String),
  metadata: Schema.JsonObject,
  createdAt: IsoDateTime,
});
export type CabriCodeAuditLog = typeof CabriCodeAuditLog.Type;

export const CabriCodeAuditLogQuery = Schema.Struct({
  orgId: Schema.optional(CabriCodeOrgId),
  action: Schema.optional(TrimmedNonEmptyString),
  actorUserId: Schema.optional(TrimmedNonEmptyString),
  targetType: Schema.optional(TrimmedNonEmptyString),
  ...PageQuery,
});
export type CabriCodeAuditLogQuery = typeof CabriCodeAuditLogQuery.Type;

/** Newest first. */
export const CabriCodeAuditLogPage = Schema.Struct({
  items: Schema.Array(CabriCodeAuditLog),
  nextCursor: NextCursor,
});
export type CabriCodeAuditLogPage = typeof CabriCodeAuditLogPage.Type;

// Overview

export const CabriCodeAdminOverview = Schema.Struct({
  /** `instance` only for a superadmin who named no org. */
  scope: Schema.Literals(["instance", "org"]),
  counts: Schema.Struct({
    orgs: NonNegativeInt,
    users: NonNegativeInt,
    environments: NonNegativeInt,
    onlineTunnels: NonNegativeInt,
    activeGrants: NonNegativeInt,
    recentAuditEvents: NonNegativeInt,
  }),
  recentAuditLogs: Schema.Array(CabriCodeAuditLog),
});
export type CabriCodeAdminOverview = typeof CabriCodeAdminOverview.Type;

// Organizations, members and invitations

export const CabriCodeAdminOrg = Schema.Struct({
  id: CabriCodeOrgId,
  name: Schema.String,
  slug: Schema.String,
  createdAt: IsoDateTime,
  memberCount: NonNegativeInt,
  environmentCount: NonNegativeInt,
});
export type CabriCodeAdminOrg = typeof CabriCodeAdminOrg.Type;

/** The caller becomes its owner. */
export const CabriCodeAdminOrgCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
});
export type CabriCodeAdminOrgCreateInput = typeof CabriCodeAdminOrgCreateInput.Type;

export const CabriCodeAdminMember = Schema.Struct({
  id: TrimmedNonEmptyString,
  userId: TrimmedNonEmptyString,
  email: Schema.String,
  name: Schema.String,
  banned: Schema.Boolean,
  role: CabriCodeOrgRole,
  joinedAt: IsoDateTime,
});
export type CabriCodeAdminMember = typeof CabriCodeAdminMember.Type;

/** Pending: accepted, rejected and canceled invitations are not listed. */
export const CabriCodeAdminInvitation = Schema.Struct({
  id: TrimmedNonEmptyString,
  email: Schema.String,
  role: CabriCodeOrgRole,
  inviterEmail: Schema.String,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type CabriCodeAdminInvitation = typeof CabriCodeAdminInvitation.Type;

export const CabriCodeAdminInvitationCreateInput = Schema.Struct({
  email: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  role: CabriCodeOrgRole,
});
export type CabriCodeAdminInvitationCreateInput = typeof CabriCodeAdminInvitationCreateInput.Type;

export const CabriCodeAdminInvitationCreated = Schema.Struct({
  invitation: CabriCodeAdminInvitation,
  /** On the web app's origin, which is not the dashboard's: `/accept-invitation?id=...`. */
  invitePath: TrimmedNonEmptyString,
});
export type CabriCodeAdminInvitationCreated = typeof CabriCodeAdminInvitationCreated.Type;

// Users

export const CabriCodeAdminUser = Schema.Struct({
  id: TrimmedNonEmptyString,
  email: Schema.String,
  name: Schema.String,
  instanceRole: CabriCodeInstanceRole,
  banned: Schema.Boolean,
  banReason: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  activeSessionCount: NonNegativeInt,
  orgCount: NonNegativeInt,
});
export type CabriCodeAdminUser = typeof CabriCodeAdminUser.Type;

export const CabriCodeAdminUserQuery = Schema.Struct({
  /** Matches part of the name or the address. */
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
  ...PageQuery,
});
export type CabriCodeAdminUserQuery = typeof CabriCodeAdminUserQuery.Type;

export const CabriCodeAdminUserPage = Schema.Struct({
  items: Schema.Array(CabriCodeAdminUser),
  nextCursor: NextCursor,
});
export type CabriCodeAdminUserPage = typeof CabriCodeAdminUserPage.Type;

export const CabriCodeAdminBanInput = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});
export type CabriCodeAdminBanInput = typeof CabriCodeAdminBanInput.Type;

// Environments and grants

/** One link: an environment linked by two people, or linked again, has several. */
export const CabriCodeAdminEnvironment = Schema.Struct({
  linkId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: Schema.String,
  orgId: CabriCodeOrgId,
  orgName: Schema.String,
  ownerUserId: TrimmedNonEmptyString,
  ownerEmail: Schema.String,
  providerKind: RelayManagedEndpointProviderKind,
  /** Null without a tunnel of ours. */
  hostname: Schema.NullOr(Schema.String),
  /** Its tunnel is connected right now. */
  online: Schema.Boolean,
  activeGrantCount: NonNegativeInt,
  linkedAt: IsoDateTime,
  lastConnectedAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeAdminEnvironment = typeof CabriCodeAdminEnvironment.Type;

export const CabriCodeAdminEnvironmentQuery = Schema.Struct({
  orgId: Schema.optional(CabriCodeOrgId),
  includeRevoked: Schema.optional(Schema.Boolean),
});
export type CabriCodeAdminEnvironmentQuery = typeof CabriCodeAdminEnvironmentQuery.Type;

const UserSubject = { subjectType: Schema.Literal("user"), subjectId: TrimmedNonEmptyString };
/** Everyone who holds exactly this role in the org. */
const RoleSubject = { subjectType: Schema.Literal("role"), subjectId: CabriCodeOrgRole };

export const CabriCodeGrantSubject = Schema.Union([
  Schema.Struct(UserSubject),
  Schema.Struct(RoleSubject),
]);
export type CabriCodeGrantSubject = typeof CabriCodeGrantSubject.Type;

const GrantFields = {
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  accessLevel: CabriCodeGrantAccessLevel,
  /** Null once that account is gone. */
  grantedByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
};

/** An active grant; revoked ones are only in the audit log. */
export const CabriCodeEnvironmentGrant = Schema.Union([
  Schema.Struct({ ...GrantFields, ...UserSubject }),
  Schema.Struct({ ...GrantFields, ...RoleSubject }),
]);
export type CabriCodeEnvironmentGrant = typeof CabriCodeEnvironmentGrant.Type;

/** Replaces the active grant of the same subject, which is how its level changes. */
export const CabriCodeEnvironmentGrantCreateInput = Schema.Union([
  Schema.Struct({ ...UserSubject, accessLevel: CabriCodeGrantAccessLevel }),
  Schema.Struct({ ...RoleSubject, accessLevel: CabriCodeGrantAccessLevel }),
]);
export type CabriCodeEnvironmentGrantCreateInput = typeof CabriCodeEnvironmentGrantCreateInput.Type;

// Endpoints

const OrgParams = { orgId: CabriCodeOrgId };
const MemberParams = { ...OrgParams, memberId: TrimmedNonEmptyString };
const InvitationParams = { ...OrgParams, invitationId: TrimmedNonEmptyString };
const UserParams = { userId: TrimmedNonEmptyString };
const GrantsParams = { ...OrgParams, environmentId: EnvironmentId };
const GrantParams = { ...GrantsParams, grantId: TrimmedNonEmptyString };

const Errors = [CabriCodeForbiddenError, CabriCodeNotFoundError, CabriCodeValidationError] as const;
/** Conflicts keep someone in charge: the last owner, the last superadmin, or oneself. */
const GuardedErrors = [...Errors, CabriCodeConflictError] as const;

const OverviewGroup = HttpApiGroup.make("overview")
  .add(
    HttpApiEndpoint.get("get", "/v1/admin/overview", {
      query: { orgId: Schema.optional(CabriCodeOrgId) },
      success: CabriCodeAdminOverview,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

// Not "orgs": Effect finds handlers by group name alone, and `CabriCodeCloudApi` has that one.
const OrganizationsGroup = HttpApiGroup.make("organizations")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs", {
      success: Schema.Struct({ orgs: Schema.Array(CabriCodeAdminOrg) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/orgs", {
      payload: CabriCodeAdminOrgCreateInput,
      success: CabriCodeAdminOrg,
      error: Errors,
    }),
    HttpApiEndpoint.get("listMembers", "/v1/admin/orgs/:orgId/members", {
      params: OrgParams,
      success: Schema.Struct({ members: Schema.Array(CabriCodeAdminMember) }),
      error: Errors,
    }),
    HttpApiEndpoint.patch("setMemberRole", "/v1/admin/orgs/:orgId/members/:memberId/role", {
      params: MemberParams,
      payload: CabriCodeAdminMember.mapFields(Struct.pick(["role"])),
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("removeMember", "/v1/admin/orgs/:orgId/members/:memberId", {
      params: MemberParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.get("listInvitations", "/v1/admin/orgs/:orgId/invitations", {
      params: OrgParams,
      success: Schema.Struct({ invitations: Schema.Array(CabriCodeAdminInvitation) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("invite", "/v1/admin/orgs/:orgId/invitations", {
      params: OrgParams,
      payload: CabriCodeAdminInvitationCreateInput,
      success: CabriCodeAdminInvitationCreated,
      // The invitee is already a member.
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("cancelInvitation", "/v1/admin/orgs/:orgId/invitations/:invitationId", {
      params: InvitationParams,
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Superadmin only. */
const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/users", {
      query: CabriCodeAdminUserQuery,
      success: CabriCodeAdminUserPage,
      error: Errors,
    }),
    HttpApiEndpoint.patch("setRole", "/v1/admin/users/:userId/role", {
      params: UserParams,
      payload: Schema.Struct({ role: CabriCodeInstanceRole }),
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("ban", "/v1/admin/users/:userId/ban", {
      params: UserParams,
      payload: CabriCodeAdminBanInput,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("unban", "/v1/admin/users/:userId/unban", {
      params: UserParams,
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
    HttpApiEndpoint.post("revokeSessions", "/v1/admin/users/:userId/revoke-sessions", {
      params: UserParams,
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

const EnvironmentsGroup = HttpApiGroup.make("environments")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/environments", {
      query: CabriCodeAdminEnvironmentQuery,
      success: Schema.Struct({ environments: Schema.Array(CabriCodeAdminEnvironment) }),
      error: Errors,
    }),
    // Every active link of it in the orgs the caller manages, whoever made them.
    HttpApiEndpoint.delete("unlink", "/v1/admin/environments/:environmentId", {
      params: { environmentId: EnvironmentId },
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Whoever linked the machine may list and revoke its grants without managing the org. */
const GrantsGroup = HttpApiGroup.make("grants")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs/:orgId/environments/:environmentId/grants", {
      params: GrantsParams,
      success: Schema.Struct({ grants: Schema.Array(CabriCodeEnvironmentGrant) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/environments/:environmentId/grants", {
      params: GrantsParams,
      payload: CabriCodeEnvironmentGrantCreateInput,
      success: CabriCodeEnvironmentGrant,
      // Several machines are linked under the id, so it does not say which one to open.
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete(
      "revoke",
      "/v1/admin/orgs/:orgId/environments/:environmentId/grants/:grantId",
      { params: GrantParams, success: HttpApiSchema.NoContent, error: Errors },
    ),
  )
  .middleware(CabriCodeAdminAuth);

const AuditLogsGroup = HttpApiGroup.make("auditLogs")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/audit-logs", {
      query: CabriCodeAuditLogQuery,
      success: CabriCodeAuditLogPage,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Their metadata only: administering an org does not open the conversations through this API. */
const SharedThreadSnapshotsGroup = HttpApiGroup.make("sharedThreadSnapshots")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/shared-threads", {
      query: Schema.Struct({
        orgId: Schema.optional(CabriCodeOrgId),
        ...CabriCodeSharedThreadListQuery.fields,
      }),
      success: CabriCodeSharedThreadListPage,
      error: Errors,
    }),
    HttpApiEndpoint.delete("revoke", "/v1/admin/shared-threads/:snapshotId", {
      params: { snapshotId: TrimmedNonEmptyString },
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

export const CabriCodeAdminApi = HttpApi.make("CabriCodeAdminApi").add(
  OverviewGroup,
  OrganizationsGroup,
  UsersGroup,
  EnvironmentsGroup,
  GrantsGroup,
  AuditLogsGroup,
  SharedThreadSnapshotsGroup,
);
export type CabriCodeAdminApi = typeof CabriCodeAdminApi;
