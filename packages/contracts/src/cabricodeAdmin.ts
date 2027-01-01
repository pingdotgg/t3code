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

import { McpServerName } from "./agentTools.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import {
  CABRICODE_ORG_SKILL_CONTENT_MAX_BYTES,
  CABRICODE_ORG_SKILL_SLUG,
  CabriCodeAuthError,
  CabriCodeBudgetScopeType,
  CabriCodeBudgetSpend,
  CabriCodeChatOpsProvider,
  CabriCodeConflictError,
  CabriCodeDispatchModel,
  CabriCodeDispatchPromptTemplate,
  CabriCodeDispatchProvider,
  CabriCodeDispatchStatus,
  CabriCodeForbiddenError,
  CabriCodeGuestPolicy,
  CabriCodeHandoff,
  CabriCodeHandoffStatus,
  CabriCodeIssueDispatch,
  CabriCodeIssueScope,
  CabriCodeIssueScopeCreateInput,
  CabriCodeIssueScopeKey,
  CabriCodeNewPassword,
  CabriCodeNotFoundError,
  CabriCodeModelIdentifier,
  CabriCodeOrgId,
  CabriCodeOrgRole,
  CabriCodeOrgTheme,
  CabriCodeOrgThemeId,
  CabriCodeOrgSkill,
  CabriCodeOrgSkillKind,
  CabriCodeOrgSkillModelPolicy,
  CabriCodeRateLimitError,
  CabriCodeSandbox,
  CabriCodeSandboxConfig,
  CabriCodeSandboxDriver,
  CabriCodeSandboxName,
  CabriCodeSandboxStatus,
  CabriCodeSharedThreadListPage,
  CabriCodeSharedThreadListQuery,
  CabriCodeThemeDefinition,
  type CabriCodeSignInFacts,
  CabriCodeUtcDay,
  CabriCodeUtcMonth,
  CabriCodeValidationError,
  CabriCodeWorkspaceDefaults,
  ORG_THEME_LABEL_MAX_LENGTH,
} from "./cabricodeCloud.ts";
import { CabriCodeGrantAccessLevel } from "./cabricodeEnvironment.ts";
import { IssueCreateInput, IssueStateCategory } from "./issue.ts";
import { ManagedPolicyDocument, ManagedPolicySetting } from "./managedPolicy.ts";
import { ProviderDriverKind } from "./providerInstance.ts";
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
    /** Null for a compliance token. */
    readonly signIn: CabriCodeSignInFacts | null;
  }
>()("@t3tools/contracts/cabricodeAdmin/CabriCodeAdminPrincipal") {}

export class CabriCodeAdminAuth extends HttpApiMiddleware.Service<
  CabriCodeAdminAuth,
  { provides: CabriCodeAdminPrincipal }
>()("CabriCodeAdminAuth", {
  // Forbidden when an org's sign-in rules refuse the session.
  error: [CabriCodeAuthError, CabriCodeForbiddenError],
  security: {
    bearer: HttpApiSecurity.http({ scheme: "bearer" }).pipe(
      HttpApiSecurity.annotate(
        OpenApi.Description,
        "Better Auth session JWT. API keys and environment credentials are refused.",
      ),
    ),
  },
}) {}

/** What a compliance token may read. Nothing can be changed with one. */
export const CabriCodeAdminTokenScope = Schema.Literals([
  "audit:read",
  "environments:read",
  "members:read",
  "policies:read",
  "usage:read",
]);
export type CabriCodeAdminTokenScope = typeof CabriCodeAdminTokenScope.Type;

export const CABRICODE_ADMIN_TOKEN_PREFIX = "cabri_adm_";

/** On an endpoint: the scope a compliance token needs for it. Without one, tokens are refused. */
export class CabriCodeAdminTokenAccess extends Context.Service<
  CabriCodeAdminTokenAccess,
  CabriCodeAdminTokenScope
>()("@t3tools/contracts/cabricodeAdmin/CabriCodeAdminTokenAccess") {}

/** Only for endpoints that read, each annotated with `CabriCodeAdminTokenAccess`. */
export class CabriCodeAdminReadAuth extends HttpApiMiddleware.Service<
  CabriCodeAdminReadAuth,
  { provides: CabriCodeAdminPrincipal }
>()("CabriCodeAdminReadAuth", {
  error: [CabriCodeAuthError, CabriCodeForbiddenError],
  security: {
    bearer: HttpApiSecurity.http({ scheme: "bearer" }).pipe(
      HttpApiSecurity.annotate(
        OpenApi.Description,
        "Better Auth session JWT, or a compliance token with the endpoint's scope.",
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
const Email = TrimmedNonEmptyString.check(Schema.isMaxLength(320));
const ShortName = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const REASON_MAX_LENGTH = 500;
const Deleted = Schema.Struct({ deleted: Schema.Literal(true) });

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

const AuditLogFilters = {
  orgId: Schema.optional(CabriCodeOrgId),
  action: Schema.optional(TrimmedNonEmptyString),
  actorUserId: Schema.optional(TrimmedNonEmptyString),
  targetType: Schema.optional(TrimmedNonEmptyString),
  /** Inclusive. */
  since: Schema.optional(IsoDateTime),
  /** Exclusive, so that consecutive periods share no entry. */
  until: Schema.optional(IsoDateTime),
};

export const CabriCodeAuditLogQuery = Schema.Struct({ ...AuditLogFilters, ...PageQuery });
export type CabriCodeAuditLogQuery = typeof CabriCodeAuditLogQuery.Type;

/** How many entries one export holds: the newest that match. */
export const CABRICODE_AUDIT_EXPORT_MAX_ROWS = 10_000;
/** A response header, `true` when more entries matched than the export holds. */
export const CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER = "x-cabricode-export-truncated";

export const CabriCodeAuditLogExportQuery = Schema.Struct({
  format: Schema.Literals(["csv", "json"]),
  ...AuditLogFilters,
});
export type CabriCodeAuditLogExportQuery = typeof CabriCodeAuditLogExportQuery.Type;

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
  suspendedAt: Schema.NullOr(IsoDateTime),
  suspendedReason: Schema.NullOr(Schema.String),
});
export type CabriCodeAdminOrg = typeof CabriCodeAdminOrg.Type;

export const CabriCodeAdminOrgSuspendInput = Schema.Struct({
  reason: Schema.optional(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(REASON_MAX_LENGTH))),
  ),
});
export type CabriCodeAdminOrgSuspendInput = typeof CabriCodeAdminOrgSuspendInput.Type;

/** The caller becomes its owner. */
export const CabriCodeAdminOrgCreateInput = Schema.Struct({
  name: ShortName,
});
export type CabriCodeAdminOrgCreateInput = typeof CabriCodeAdminOrgCreateInput.Type;

/** A grant lasts at most a year. */
const GrantHours = PositiveInt.check(Schema.isLessThanOrEqualTo(8_760));

/**
 * `allowlist` leaves people no MCP servers in CabriCode but those of the org's catalog, and
 * `unrestricted` adds the catalog to their own. Machines follow it once it is published.
 */
export const CabriCodeMcpPolicyMode = Schema.Literals(["unrestricted", "allowlist"]);
export type CabriCodeMcpPolicyMode = typeof CabriCodeMcpPolicyMode.Type;

const OrgSettingsFields = {
  /** Off also closes the links that exist, until it is on again. */
  allowPublicShareLinks: Schema.Boolean,
  /** The longest a new public link may last; null is no limit. */
  maxShareLinkDays: Schema.NullOr(Schema.Literals([1, 7, 30])),
  /** The longest a new grant may last. Once set, a grant has to expire. */
  defaultGrantMaxHours: Schema.NullOr(GrantHours),
  /** Off refuses the API keys of members and viewers, but not of owners, admins and superadmins. */
  allowMemberApiKeys: Schema.Boolean,
  /** Lets the org's machines report daily usage totals. Off refuses them and keeps what is there. */
  usageReportingEnabled: Schema.Boolean,
  mcpPolicyMode: CabriCodeMcpPolicyMode,
  ...CabriCodeGuestPolicy.fields,
  /** Refuses the org to people who sign in with a password until they set up an authenticator. */
  requireMfaForPasswordUsers: Schema.Boolean,
  /** The oldest sign-in the org accepts, in days; null is no limit of its own. */
  sessionMaxAgeDays: Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(90))),
  /**
   * Nobody runs anything on a machine through a grant: new `operate` and `admin` grants are refused,
   * and those that exist open nothing until it is off again. Owners and `connect` grants are spared.
   */
  enforceSandboxOnlySharing: Schema.Boolean,
};

export const CabriCodeOrgSettings = Schema.Struct({
  ...OrgSettingsFields,
  /** Null while the org has the defaults. */
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeOrgSettings = typeof CabriCodeOrgSettings.Type;

/** What is left out stays as it is. */
export const CabriCodeOrgSettingsUpdateInput = Schema.Struct({
  allowPublicShareLinks: Schema.optional(OrgSettingsFields.allowPublicShareLinks),
  maxShareLinkDays: Schema.optional(OrgSettingsFields.maxShareLinkDays),
  defaultGrantMaxHours: Schema.optional(OrgSettingsFields.defaultGrantMaxHours),
  allowMemberApiKeys: Schema.optional(OrgSettingsFields.allowMemberApiKeys),
  usageReportingEnabled: Schema.optional(OrgSettingsFields.usageReportingEnabled),
  mcpPolicyMode: Schema.optional(OrgSettingsFields.mcpPolicyMode),
  allowGuestLinks: Schema.optional(OrgSettingsFields.allowGuestLinks),
  maxGuestLinksPerEnv: Schema.optional(OrgSettingsFields.maxGuestLinksPerEnv),
  maxGuestLinkHours: Schema.optional(OrgSettingsFields.maxGuestLinkHours),
  maxGuestPermission: Schema.optional(OrgSettingsFields.maxGuestPermission),
  requireMfaForPasswordUsers: Schema.optional(OrgSettingsFields.requireMfaForPasswordUsers),
  sessionMaxAgeDays: Schema.optional(OrgSettingsFields.sessionMaxAgeDays),
  enforceSandboxOnlySharing: Schema.optional(OrgSettingsFields.enforceSandboxOnlySharing),
});
export type CabriCodeOrgSettingsUpdateInput = typeof CabriCodeOrgSettingsUpdateInput.Type;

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
  email: Email,
  role: CabriCodeOrgRole,
});
export type CabriCodeAdminInvitationCreateInput = typeof CabriCodeAdminInvitationCreateInput.Type;

export const CabriCodeAdminInvitationCreated = Schema.Struct({
  invitation: CabriCodeAdminInvitation,
  /** On the web app's origin, which is not the dashboard's: `/accept-invitation?id=...`. */
  invitePath: TrimmedNonEmptyString,
});
export type CabriCodeAdminInvitationCreated = typeof CabriCodeAdminInvitationCreated.Type;

// Teams

/** Says who to ask. Neither role lets anyone manage the team or reach more than the other. */
export const CabriCodeTeamRole = Schema.Literals(["lead", "member"]);
export type CabriCodeTeamRole = typeof CabriCodeTeamRole.Type;

const TeamDescription = Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500)));

export const CabriCodeAdminTeam = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  name: Schema.String,
  /** Unique in the org. */
  slug: Schema.String,
  description: Schema.NullOr(Schema.String),
  memberCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminTeam = typeof CabriCodeAdminTeam.Type;

export const CabriCodeAdminTeamCreateInput = Schema.Struct({
  name: ShortName,
  /** Stored in kebab case: `Web Platform` becomes `web-platform`. Absent, the name makes it. */
  slug: Schema.optional(ShortName),
  description: Schema.optional(TeamDescription),
});
export type CabriCodeAdminTeamCreateInput = typeof CabriCodeAdminTeamCreateInput.Type;

/** What is left out stays as it is, so another name keeps the slug. */
export const CabriCodeAdminTeamUpdateInput = Schema.Struct({
  name: Schema.optional(ShortName),
  slug: Schema.optional(ShortName),
  description: Schema.optional(TeamDescription),
});
export type CabriCodeAdminTeamUpdateInput = typeof CabriCodeAdminTeamUpdateInput.Type;

export const CabriCodeAdminTeamMember = Schema.Struct({
  userId: TrimmedNonEmptyString,
  email: Schema.String,
  name: Schema.String,
  banned: Schema.Boolean,
  orgRole: CabriCodeOrgRole,
  role: CabriCodeTeamRole,
  addedAt: IsoDateTime,
});
export type CabriCodeAdminTeamMember = typeof CabriCodeAdminTeamMember.Type;

/** Only someone who is in the org already. */
export const CabriCodeAdminTeamMemberAddInput = Schema.Struct({
  userId: TrimmedNonEmptyString,
  /** `member` when absent. */
  role: Schema.optional(CabriCodeTeamRole),
});
export type CabriCodeAdminTeamMemberAddInput = typeof CabriCodeAdminTeamMemberAddInput.Type;

export const CabriCodeAdminTeamMemberUpdateInput = Schema.Struct({ role: CabriCodeTeamRole });
export type CabriCodeAdminTeamMemberUpdateInput = typeof CabriCodeAdminTeamMemberUpdateInput.Type;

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
  /** Absent from a server older than the dashboard. */
  mfaEnabled: Schema.optionalKey(Schema.Boolean),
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
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(REASON_MAX_LENGTH))),
});
export type CabriCodeAdminBanInput = typeof CabriCodeAdminBanInput.Type;

export const CabriCodeAdminUserCreateInput = Schema.Struct({
  email: Email,
  name: ShortName,
  password: CabriCodeNewPassword,
  /** Joins this org, as `role`. Without one they belong to no org until somebody adds them. */
  orgId: Schema.optional(Schema.NullOr(CabriCodeOrgId)),
  role: Schema.optional(Schema.Literals(["owner", "admin", "member"])),
});
export type CabriCodeAdminUserCreateInput = typeof CabriCodeAdminUserCreateInput.Type;

export const CabriCodeAdminResetPasswordInput = Schema.Struct({ password: CabriCodeNewPassword });
export type CabriCodeAdminResetPasswordInput = typeof CabriCodeAdminResetPasswordInput.Type;

export const CabriCodeAdminResetPasswordResult = Schema.Struct({
  ok: Schema.Literal(true),
  revokedSessions: NonNegativeInt,
});
export type CabriCodeAdminResetPasswordResult = typeof CabriCodeAdminResetPasswordResult.Type;

// Single sign-on providers

export const CabriCodeSsoProviderKind = Schema.Literal("oidc");
export type CabriCodeSsoProviderKind = typeof CabriCodeSsoProviderKind.Type;

/** `credential` is how Better Auth names an account that signs in with a password. */
export const CabriCodeSsoProviderId = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^(?!credential$)[a-z0-9][a-z0-9-]*$/),
);
export type CabriCodeSsoProviderId = typeof CabriCodeSsoProviderId.Type;

export const CabriCodeSsoDefaultRole = Schema.Literals(["admin", "member"]);
export type CabriCodeSsoDefaultRole = typeof CabriCodeSsoDefaultRole.Type;

/** What an identity provider's group may make someone. Owners are only made by hand. */
export const CabriCodeSsoMappedRole = Schema.Literals(["admin", "member", "viewer"]);
export type CabriCodeSsoMappedRole = typeof CabriCodeSsoMappedRole.Type;

const SsoGroupName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
export const CabriCodeSsoGroupMapping = Schema.Struct({
  groupName: SsoGroupName,
  orgId: CabriCodeOrgId,
  role: CabriCodeSsoMappedRole,
});
export type CabriCodeSsoGroupMapping = typeof CabriCodeSsoGroupMapping.Type;

/** `hasClientSecret` is all that is ever returned about the secret. */
export const CabriCodeAdminSsoProvider = Schema.Struct({
  providerId: CabriCodeSsoProviderId,
  kind: CabriCodeSsoProviderKind,
  displayName: Schema.String,
  issuer: Schema.String,
  clientId: Schema.String,
  hasClientSecret: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  domains: Schema.Array(Schema.String),
  trustEmailClaim: Schema.Boolean,
  autoProvisionOrgId: Schema.NullOr(CabriCodeOrgId),
  defaultRole: CabriCodeSsoDefaultRole,
  enabled: Schema.Boolean,
  enforceSso: Schema.Boolean,
  groupClaim: Schema.String,
  groupMappings: Schema.Array(CabriCodeSsoGroupMapping),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminSsoProvider = typeof CabriCodeAdminSsoProvider.Type;

/** Plain HTTP is for a provider on the developer's own machine. */
const SsoIssuer = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(
    /^(?:https:\/\/[^\s/?#@]+|http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(?:\/[^\s?#]*)?$/,
  ),
);
/** Lowercase, so that comparing one with an address needs no second rule. */
export const CabriCodeSsoEmailDomain = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/),
);

const SsoProviderSettings = {
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  clientSecret: Schema.RedactedFromValue(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)),
  ),
  displayName: ShortName,
  /** Who may sign in with it. Never empty: that would let in every address the provider has. */
  domains: Schema.Array(CabriCodeSsoEmailDomain).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
};
const SsoProviderOptions = {
  scopes: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[!-~]+$/))).check(
      Schema.isMaxLength(20),
    ),
  ),
  /** Accepts an address the provider does not mark as verified. */
  trustEmailClaim: Schema.optional(Schema.Boolean),
  autoProvisionOrgId: Schema.optional(Schema.NullOr(CabriCodeOrgId)),
  defaultRole: Schema.optional(CabriCodeSsoDefaultRole),
  enabled: Schema.optional(Schema.Boolean),
  /** Refuses passwords for its domains while it is enabled, except those of superadmins. */
  enforceSso: Schema.optional(Schema.Boolean),
  /** The claim of the ID token that lists someone's groups. */
  groupClaim: Schema.optional(SsoGroupName),
  /** All of them: what is left out is removed. */
  groupMappings: Schema.optional(
    Schema.Array(CabriCodeSsoGroupMapping).check(Schema.isMaxLength(200)),
  ),
};

export const CabriCodeAdminSsoProviderCreateInput = Schema.Struct({
  providerId: CabriCodeSsoProviderId,
  kind: Schema.optional(CabriCodeSsoProviderKind),
  issuer: SsoIssuer,
  ...SsoProviderSettings,
  ...SsoProviderOptions,
});
export type CabriCodeAdminSsoProviderCreateInput = typeof CabriCodeAdminSsoProviderCreateInput.Type;

/**
 * The id and issuer never change: linked accounts are only known by them, so another issuer could
 * sign in as anyone who used the first.
 */
export const CabriCodeAdminSsoProviderUpdateInput = Schema.Struct({
  clientId: Schema.optional(SsoProviderSettings.clientId),
  clientSecret: Schema.optional(SsoProviderSettings.clientSecret),
  displayName: Schema.optional(SsoProviderSettings.displayName),
  domains: Schema.optional(SsoProviderSettings.domains),
  ...SsoProviderOptions,
});
export type CabriCodeAdminSsoProviderUpdateInput = typeof CabriCodeAdminSsoProviderUpdateInput.Type;

// Issue scope configuration

/** `completed` and `canceled` states are closed; the others are open. */
export const CabriCodeWorkflowStateKind = Schema.Literals([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);
export type CabriCodeWorkflowStateKind = typeof CabriCodeWorkflowStateKind.Type;

export const CabriCodeAdminIssueScope = Schema.Struct({
  id: TrimmedNonEmptyString,
  key: CabriCodeIssueScopeKey,
  name: Schema.String,
  archivedAt: Schema.NullOr(IsoDateTime),
  issueCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminIssueScope = typeof CabriCodeAdminIssueScope.Type;

/** The key is fixed: it is part of every issue's name. */
export const CabriCodeAdminIssueScopeUpdateInput = Schema.Struct({
  name: Schema.optional(CabriCodeIssueScope.fields.name),
  archived: Schema.optional(Schema.Boolean),
});
export type CabriCodeAdminIssueScopeUpdateInput = typeof CabriCodeAdminIssueScopeUpdateInput.Type;

export const CabriCodeAdminWorkflowState = Schema.Struct({
  name: Schema.String,
  kind: CabriCodeWorkflowStateKind,
  category: IssueStateCategory,
  closeReason: Schema.NullOr(Schema.String),
  issueCount: NonNegativeInt,
});
export type CabriCodeAdminWorkflowState = typeof CabriCodeAdminWorkflowState.Type;

const StateName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** The whole list, in order. */
export const CabriCodeAdminWorkflowStatesInput = Schema.Struct({
  /** The names the caller saw, in order. A list that changed since is a conflict. */
  expected: Schema.Array(Schema.String).check(Schema.isMaxLength(200)),
  states: Schema.Array(
    Schema.Struct({
      name: StateName,
      kind: CabriCodeWorkflowStateKind,
      /** The state this one renames, so its issues follow. */
      previousName: Schema.optional(TrimmedNonEmptyString),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export type CabriCodeAdminWorkflowStatesInput = typeof CabriCodeAdminWorkflowStatesInput.Type;

export const CabriCodeAdminIssueLabel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  issueCount: NonNegativeInt,
});
export type CabriCodeAdminIssueLabel = typeof CabriCodeAdminIssueLabel.Type;

const LabelColor = Schema.NullOr(Schema.String.check(Schema.isPattern(/^#?[0-9a-fA-F]{6}$/)));

export const CabriCodeAdminIssueLabelCreateInput = Schema.Struct({
  name: ShortName,
  color: LabelColor,
});
export type CabriCodeAdminIssueLabelCreateInput = typeof CabriCodeAdminIssueLabelCreateInput.Type;

export const CabriCodeAdminIssueLabelUpdateInput = Schema.Struct({
  name: Schema.optional(ShortName),
  color: Schema.optional(LabelColor),
});
export type CabriCodeAdminIssueLabelUpdateInput = typeof CabriCodeAdminIssueLabelUpdateInput.Type;

export const CabriCodeAdminIssueTemplate = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  titlePrefix: Schema.NullOr(Schema.String),
  body: Schema.String,
  labelIds: Schema.Array(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminIssueTemplate = typeof CabriCodeAdminIssueTemplate.Type;

/** Also replaces a template: what is left out is cleared. */
export const CabriCodeAdminIssueTemplateInput = Schema.Struct({
  name: ShortName,
  description: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
  // Not trimmed: `Bug: ` ends in a space.
  titlePrefix: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  body: IssueCreateInput.fields.body,
  labelIds: Schema.optional(IssueCreateInput.fields.labels),
});
export type CabriCodeAdminIssueTemplateInput = typeof CabriCodeAdminIssueTemplateInput.Type;

export const CabriCodeAdminIssueScopeDetail = Schema.Struct({
  scope: CabriCodeAdminIssueScope,
  states: Schema.Array(CabriCodeAdminWorkflowState),
  labels: Schema.Array(CabriCodeAdminIssueLabel),
  templates: Schema.Array(CabriCodeAdminIssueTemplate),
});
export type CabriCodeAdminIssueScopeDetail = typeof CabriCodeAdminIssueScopeDetail.Type;

// Issue automation

export const CabriCodeDispatchTriggerType = Schema.Literals([
  "manual",
  "issue_created",
  "label_added",
]);
export type CabriCodeDispatchTriggerType = typeof CabriCodeDispatchTriggerType.Type;

export const CabriCodeDispatchRule = Schema.Struct({
  id: TrimmedNonEmptyString,
  scopeKey: CabriCodeIssueScopeKey,
  name: Schema.String,
  triggerType: CabriCodeDispatchTriggerType,
  /** Only with `label_added`. */
  triggerLabel: Schema.NullOr(Schema.String),
  targetEnvironmentId: EnvironmentId,
  /** Null once the machine is no longer linked to the org: the rule then does nothing. */
  targetEnvironmentLabel: Schema.NullOr(Schema.String),
  promptTemplate: Schema.String,
  defaultProvider: Schema.NullOr(Schema.String),
  defaultModel: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeDispatchRule = typeof CabriCodeDispatchRule.Type;

const AutomationName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

/** Also replaces a rule: what is left out is cleared, and `enabled` is then on. */
export const CabriCodeDispatchRuleInput = Schema.Struct({
  scopeKey: CabriCodeIssueScopeKey,
  name: AutomationName,
  triggerType: CabriCodeDispatchTriggerType,
  triggerLabel: Schema.optional(Schema.NullOr(ShortName)),
  targetEnvironmentId: EnvironmentId,
  promptTemplate: CabriCodeDispatchPromptTemplate,
  defaultProvider: Schema.optional(Schema.NullOr(CabriCodeDispatchProvider)),
  defaultModel: Schema.optional(Schema.NullOr(CabriCodeDispatchModel)),
  enabled: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    ({ triggerType, triggerLabel }) =>
      (triggerType === "label_added") === (triggerLabel != null) ||
      "a trigger label belongs to a label_added rule, which needs one",
  ),
);
export type CabriCodeDispatchRuleInput = typeof CabriCodeDispatchRuleInput.Type;

export const CabriCodeChatOpsEndpoint = Schema.Struct({
  id: TrimmedNonEmptyString,
  scopeKey: CabriCodeIssueScopeKey,
  provider: CabriCodeChatOpsProvider,
  name: Schema.String,
  /** Where the other side posts. The secret, and not this address, is what lets it in. */
  url: Schema.String,
  defaultRuleId: Schema.NullOr(Schema.String),
  defaultLabel: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeChatOpsEndpoint = typeof CabriCodeChatOpsEndpoint.Type;

/** After a create or a rotation: the only answers that hold the signing secret. */
export const CabriCodeChatOpsEndpointWithSecret = Schema.Struct({
  endpoint: CabriCodeChatOpsEndpoint,
  secret: TrimmedNonEmptyString,
});
export type CabriCodeChatOpsEndpointWithSecret = typeof CabriCodeChatOpsEndpointWithSecret.Type;

/**
 * Slack makes the signing secret of an app itself, so a `slack` endpoint has to be given it. For
 * `generic` the server makes one, and refuses any other.
 */
export const CabriCodeChatOpsSecretInput = Schema.Struct({
  secret: Schema.optional(
    Schema.RedactedFromValue(
      Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(16), Schema.isMaxLength(256)),
    ),
  ),
});
export type CabriCodeChatOpsSecretInput = typeof CabriCodeChatOpsSecretInput.Type;

const ChatOpsFields = {
  name: AutomationName,
  defaultRuleId: Schema.NullOr(TrimmedNonEmptyString),
  defaultLabel: Schema.NullOr(ShortName),
  enabled: Schema.Boolean,
};

export const CabriCodeChatOpsEndpointCreateInput = Schema.Struct({
  scopeKey: CabriCodeIssueScopeKey,
  provider: CabriCodeChatOpsProvider,
  name: ChatOpsFields.name,
  defaultRuleId: Schema.optional(ChatOpsFields.defaultRuleId),
  defaultLabel: Schema.optional(ChatOpsFields.defaultLabel),
  /** On unless it is false. */
  enabled: Schema.optional(ChatOpsFields.enabled),
  ...CabriCodeChatOpsSecretInput.fields,
});
export type CabriCodeChatOpsEndpointCreateInput = typeof CabriCodeChatOpsEndpointCreateInput.Type;

/** What is left out stays as it is. */
export const CabriCodeChatOpsEndpointUpdateInput = Schema.Struct({
  name: Schema.optional(ChatOpsFields.name),
  defaultRuleId: Schema.optional(ChatOpsFields.defaultRuleId),
  defaultLabel: Schema.optional(ChatOpsFields.defaultLabel),
  enabled: Schema.optional(ChatOpsFields.enabled),
});
export type CabriCodeChatOpsEndpointUpdateInput = typeof CabriCodeChatOpsEndpointUpdateInput.Type;

/** Never the prompt: it holds the issue's text, which a compliance token may not read. */
export const CabriCodeAdminDispatch = Schema.Struct({
  ...CabriCodeIssueDispatch.fields,
  environmentLabel: Schema.NullOr(Schema.String),
  ruleId: Schema.NullOr(Schema.String),
  /** Null once the rule is deleted, or without one. */
  ruleName: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  requestedByUserId: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
  dispatchedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminDispatch = typeof CabriCodeAdminDispatch.Type;

/** Newest first. */
export const CabriCodeAdminDispatchPage = Schema.Struct({
  items: Schema.Array(CabriCodeAdminDispatch),
  nextCursor: NextCursor,
});
export type CabriCodeAdminDispatchPage = typeof CabriCodeAdminDispatchPage.Type;

export const CabriCodeAdminDispatchQuery = Schema.Struct({
  scopeKey: Schema.optional(CabriCodeIssueScopeKey),
  status: Schema.optional(CabriCodeDispatchStatus),
  ...PageQuery,
});
export type CabriCodeAdminDispatchQuery = typeof CabriCodeAdminDispatchQuery.Type;

// Managed policies

const policyProvider = (
  driver: string,
  label: string,
  /** What a policy may pin on its instances besides environment variables. */
  pins: ReadonlyArray<"binaryPath" | "launchArgs"> = ["binaryPath"],
) => ({ driver: ProviderDriverKind.make(driver), label, pins });

/**
 * The providers a policy may name. A host refuses to start with any other, or with a pin its
 * provider has no setting for, so `fork-tests/` compares this list with the host's own.
 */
export const CABRICODE_POLICY_PROVIDERS = [
  policyProvider("codex", "Codex", ["binaryPath", "launchArgs"]),
  policyProvider("claudeAgent", "Claude", ["binaryPath", "launchArgs"]),
  policyProvider("antigravity", "Antigravity"),
  policyProvider("githubCopilot", "GitHub Copilot"),
  policyProvider("cursor", "Grok Build"),
  policyProvider("fx", "fx"),
  policyProvider("kiro", "Kiro"),
  policyProvider("muse", "Muse Code"),
  policyProvider("opencode", "OpenCode"),
  policyProvider("pi", "Pi", ["binaryPath", "launchArgs"]),
  policyProvider("acpRegistry", "ACP Registry", []),
];

/** Signs with the `active` one. Machines should still trust a `retiring` one, and no revoked one. */
export const CabriCodeOrgPolicyKeyStatus = Schema.Literals(["active", "retiring", "revoked"]);
export type CabriCodeOrgPolicyKeyStatus = typeof CabriCodeOrgPolicyKeyStatus.Type;

/** The public half. The private one never leaves the server. */
export const CabriCodeOrgPolicyKey = Schema.Struct({
  id: TrimmedNonEmptyString,
  status: CabriCodeOrgPolicyKeyStatus,
  publicKeyPem: TrimmedNonEmptyString,
  /** The start of the SHA-256 of the DER key, in hex. */
  keyFingerprint: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  retiredAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeOrgPolicyKey = typeof CabriCodeOrgPolicyKey.Type;

export const CabriCodeOrgPolicyState = Schema.Struct({
  /** Null while nothing is published. */
  policy: Schema.NullOr(
    Schema.Struct({
      document: ManagedPolicyDocument,
      /** What `cabricode policy show` prints on a machine that loaded this policy. */
      fingerprint: TrimmedNonEmptyString,
      version: PositiveInt,
      updatedAt: IsoDateTime,
    }),
  ),
  /** Public: anyone who knows it can read the policy. */
  policyUrl: TrimmedNonEmptyString,
  /** Newest first. */
  keys: Schema.Array(CabriCodeOrgPolicyKey),
});
export type CabriCodeOrgPolicyState = typeof CabriCodeOrgPolicyState.Type;

/** Replaces the policy as a whole. */
export const CabriCodeOrgPolicyPutInput = Schema.Struct({ document: ManagedPolicyDocument });
export type CabriCodeOrgPolicyPutInput = typeof CabriCodeOrgPolicyPutInput.Type;

/** What to install on a machine, once, in one of three forms. It holds no secret. */
export const CabriCodeOrgPolicyBootstrap = Schema.Struct({
  policyUrl: TrimmedNonEmptyString,
  /** The active key and those that are retiring. */
  publicKeys: Schema.Array(TrimmedNonEmptyString),
  policyJson: Schema.String,
  macosMobileconfig: Schema.String,
  windowsReg: Schema.String,
});
export type CabriCodeOrgPolicyBootstrap = typeof CabriCodeOrgPolicyBootstrap.Type;

// MCP catalog

const McpText = Schema.String.check(Schema.isMaxLength(4_096));
const McpVariables = Schema.Array(
  Schema.Struct({ name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)), value: McpText }),
).check(Schema.isMaxLength(50));

/**
 * The transports of upstream's `McpServerTransport`, which has no `sse`. The policy that carries
 * them is public, so a credential belongs in a variable of each machine: `${GITHUB_TOKEN}`.
 */
export const CabriCodeOrgMcpServerConfig = Schema.Union([
  Schema.Struct({
    transport: Schema.Literal("stdio"),
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)),
    args: Schema.Array(McpText.check(Schema.isNonEmpty())).check(Schema.isMaxLength(100)),
    env: McpVariables,
  }),
  Schema.Struct({
    transport: Schema.Literal("http"),
    /** HTTPS, or HTTP to the machine itself. */
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
    headers: McpVariables,
  }),
]);
export type CabriCodeOrgMcpServerConfig = typeof CabriCodeOrgMcpServerConfig.Type;

/** Machines get the `approved` and `required` ones alike, and none that is `blocked`. */
export const CabriCodeOrgMcpServerPolicyMode = Schema.Literals(["approved", "required", "blocked"]);
export type CabriCodeOrgMcpServerPolicyMode = typeof CabriCodeOrgMcpServerPolicyMode.Type;

export const CabriCodeOrgMcpServer = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  /** Unique in the org. */
  name: Schema.String,
  config: CabriCodeOrgMcpServerConfig,
  policyMode: CabriCodeOrgMcpServerPolicyMode,
  description: Schema.NullOr(Schema.String),
  /** Off leaves it out of the policy, whatever its mode. */
  enabled: Schema.Boolean,
  /** Null once that account is gone. */
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeOrgMcpServer = typeof CabriCodeOrgMcpServer.Type;

const McpServerDescription = Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(500)));

export const CabriCodeOrgMcpServerCreateInput = Schema.Struct({
  name: McpServerName,
  config: CabriCodeOrgMcpServerConfig,
  /** `approved` when absent. */
  policyMode: Schema.optional(CabriCodeOrgMcpServerPolicyMode),
  description: Schema.optional(McpServerDescription),
  /** On unless it is false. */
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeOrgMcpServerCreateInput = typeof CabriCodeOrgMcpServerCreateInput.Type;

/** What is left out stays as it is. A config is replaced as a whole. */
export const CabriCodeOrgMcpServerUpdateInput = Schema.Struct({
  name: Schema.optional(McpServerName),
  config: Schema.optional(CabriCodeOrgMcpServerConfig),
  policyMode: Schema.optional(CabriCodeOrgMcpServerPolicyMode),
  description: Schema.optional(McpServerDescription),
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeOrgMcpServerUpdateInput = typeof CabriCodeOrgMcpServerUpdateInput.Type;

export const CabriCodeOrgMcpCatalogState = Schema.Struct({
  mcpPolicyMode: CabriCodeMcpPolicyMode,
  /** By name. */
  servers: Schema.Array(CabriCodeOrgMcpServer),
  /** The setting that the catalog owns in the policy, with every path under it. */
  compiledSettingPath: TrimmedNonEmptyString,
  /**
   * What publishing writes to the policy's `settings`: the whole setting, locked, for an
   * allowlist, and one lock for each server otherwise. Machines refuse servers in a policy that
   * are not locked.
   */
  compiledSettings: Schema.Record(Schema.String, ManagedPolicySetting),
  /** Whether the published policy holds exactly that. */
  inSyncWithPolicy: Schema.Boolean,
});
export type CabriCodeOrgMcpCatalogState = typeof CabriCodeOrgMcpCatalogState.Type;

/** The policy that was published. */
export const CabriCodeOrgMcpSyncResult = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  version: PositiveInt,
  updatedAt: IsoDateTime,
});
export type CabriCodeOrgMcpSyncResult = typeof CabriCodeOrgMcpSyncResult.Type;

// Org themes and workspace defaults

export const CabriCodeAdminOrgTheme = Schema.Struct({
  ...CabriCodeOrgTheme.fields,
  /** Null once that account is gone. */
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminOrgTheme = typeof CabriCodeAdminOrgTheme.Type;

export const CabriCodeOrgThemesState = Schema.Struct({
  /** By label. */
  themes: Schema.Array(CabriCodeAdminOrgTheme),
  /** What else can be the default. The empty id is the stock theme. */
  builtInThemes: Schema.Array(
    Schema.Struct({
      themeId: Schema.String,
      label: TrimmedNonEmptyString,
      appearances: Schema.Array(Schema.Literals(["light", "dark"])),
    }),
  ),
  defaults: CabriCodeWorkspaceDefaults,
});
export type CabriCodeOrgThemesState = typeof CabriCodeOrgThemesState.Type;

const OrgThemeLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(ORG_THEME_LABEL_MAX_LENGTH));

export const CabriCodeOrgThemeCreateInput = Schema.Struct({
  themeId: CabriCodeOrgThemeId,
  label: OrgThemeLabel,
  definition: CabriCodeThemeDefinition,
});
export type CabriCodeOrgThemeCreateInput = typeof CabriCodeOrgThemeCreateInput.Type;

/** What is left out stays as it is. A definition is replaced as a whole, and the id never changes. */
export const CabriCodeOrgThemeUpdateInput = Schema.Struct({
  label: Schema.optional(OrgThemeLabel),
  definition: Schema.optional(CabriCodeThemeDefinition),
});
export type CabriCodeOrgThemeUpdateInput = typeof CabriCodeOrgThemeUpdateInput.Type;

/** What is left out stays as it is. */
export const CabriCodeWorkspaceDefaultsUpdateInput = Schema.Struct({
  defaultThemeId: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(63)))),
  themeLocked: Schema.optional(Schema.Boolean),
  /** Applies the default theme again for everyone who has chosen another since. */
  reassertDefaultTheme: Schema.optional(Schema.Boolean),
  defaultAppearance: Schema.optional(CabriCodeWorkspaceDefaults.fields.defaultAppearance),
  defaultSidebarRowLayout: Schema.optional(
    Schema.NullOr(
      Schema.Record(
        Schema.String.check(Schema.isMaxLength(16)),
        Schema.Array(Schema.String.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(32)),
      ),
    ),
  ),
  recommendedModels: Schema.optional(
    Schema.Array(CabriCodeModelIdentifier).check(Schema.isMaxLength(100)),
  ),
  hiddenModels: Schema.optional(
    Schema.Array(CabriCodeModelIdentifier).check(Schema.isMaxLength(200)),
  ),
  defaultProvider: Schema.optional(Schema.NullOr(ProviderDriverKind)),
  defaultModel: Schema.optional(Schema.NullOr(CabriCodeModelIdentifier)),
});
export type CabriCodeWorkspaceDefaultsUpdateInput =
  typeof CabriCodeWorkspaceDefaultsUpdateInput.Type;

// Org skills

export const CabriCodeAdminOrgSkill = Schema.Struct({
  ...CabriCodeOrgSkill.fields,
  orgId: CabriCodeOrgId,
  /** Off takes it from every machine at its next sync. */
  enabled: Schema.Boolean,
  /** Null once that account is gone. */
  createdByUserId: Schema.NullOr(Schema.String),
  updatedByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type CabriCodeAdminOrgSkill = typeof CabriCodeAdminOrgSkill.Type;

export const CabriCodeAdminOrgSkillQuery = Schema.Struct({
  kind: Schema.optional(CabriCodeOrgSkillKind),
  teamId: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  /** Matches part of the name, the slug, or the description. */
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(320))),
});
export type CabriCodeAdminOrgSkillQuery = typeof CabriCodeAdminOrgSkillQuery.Type;

const utf8 = new TextEncoder();
const orgSkillFields = {
  slug: Schema.String.check(Schema.isPattern(CABRICODE_ORG_SKILL_SLUG)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  kind: CabriCodeOrgSkillKind,
  content: Schema.String.check(
    Schema.isPattern(/\S/),
    Schema.makeFilter(
      (text) =>
        utf8.encode(text).byteLength <= CABRICODE_ORG_SKILL_CONTENT_MAX_BYTES ||
        "must be at most 128 KiB",
    ),
  ),
};
const orgSkillOptions = {
  description: Schema.optional(TrimmedString.check(Schema.isMaxLength(500))),
  /** Null for the whole org. */
  teamId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Replaced as a whole. */
  modelPolicy: Schema.optional(Schema.NullOr(CabriCodeOrgSkillModelPolicy)),
  enabled: Schema.optional(Schema.Boolean),
};

/** For the whole org and enabled, unless it says otherwise. */
export const CabriCodeAdminOrgSkillCreateInput = Schema.Struct({
  ...orgSkillFields,
  ...orgSkillOptions,
});
export type CabriCodeAdminOrgSkillCreateInput = typeof CabriCodeAdminOrgSkillCreateInput.Type;

/** What is left out stays as it is. */
export const CabriCodeAdminOrgSkillUpdateInput = Schema.Struct({
  ...Struct.map(orgSkillFields, Schema.optional),
  ...orgSkillOptions,
});
export type CabriCodeAdminOrgSkillUpdateInput = typeof CabriCodeAdminOrgSkillUpdateInput.Type;

// Sandboxes

export const CabriCodeSandboxTemplateSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
);

export const CabriCodeSandboxTemplate = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  name: Schema.String,
  /** Unique in the org. */
  slug: Schema.String,
  description: Schema.String,
  driver: CabriCodeSandboxDriver,
  /** A compliance token sees its origin alone, because the rest may hold a token. */
  provisionerUrl: Schema.String,
  config: CabriCodeSandboxConfig,
  /** How many a member may have active in the org when they launch from this template. */
  maxConcurrentPerUser: PositiveInt,
  /** The same for the whole org. */
  maxConcurrentPerOrg: PositiveInt,
  /** For whoever shares the sandbox. Nothing is granted by itself. */
  defaultGrantAccessLevel: CabriCodeGrantAccessLevel,
  /** Members launch from it only while it is on. */
  enabled: Schema.Boolean,
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeSandboxTemplate = typeof CabriCodeSandboxTemplate.Type;

/** The only answers that hold the signing secret: of a new template, and of a rotation. */
export const CabriCodeSandboxTemplateSecret = Schema.Struct({
  template: CabriCodeSandboxTemplate,
  signingSecret: TrimmedNonEmptyString,
});
export type CabriCodeSandboxTemplateSecret = typeof CabriCodeSandboxTemplateSecret.Type;

const SandboxTemplateOptions = {
  description: Schema.optional(
    Schema.String.check(Schema.isMaxLength(500), Schema.isPattern(/^[^\0]*$/)),
  ),
  /** 2 when absent. */
  maxConcurrentPerUser: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  ),
  /** 10 when absent. */
  maxConcurrentPerOrg: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
  ),
  /** `operate` when absent. */
  defaultGrantAccessLevel: Schema.optional(CabriCodeGrantAccessLevel),
  /** On unless it is false. */
  enabled: Schema.optional(Schema.Boolean),
};
const ProvisionerUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2_048));

export const CabriCodeSandboxTemplateCreateInput = Schema.Struct({
  name: CabriCodeSandboxName,
  slug: CabriCodeSandboxTemplateSlug,
  driver: CabriCodeSandboxDriver,
  provisionerUrl: ProvisionerUrl,
  config: CabriCodeSandboxConfig,
  ...SandboxTemplateOptions,
});
export type CabriCodeSandboxTemplateCreateInput = typeof CabriCodeSandboxTemplateCreateInput.Type;

/** What is left out stays as it is. A config is replaced as a whole. */
export const CabriCodeSandboxTemplateUpdateInput = Schema.Struct({
  name: Schema.optional(CabriCodeSandboxName),
  slug: Schema.optional(CabriCodeSandboxTemplateSlug),
  provisionerUrl: Schema.optional(ProvisionerUrl),
  config: Schema.optional(CabriCodeSandboxConfig),
  ...SandboxTemplateOptions,
});
export type CabriCodeSandboxTemplateUpdateInput = typeof CabriCodeSandboxTemplateUpdateInput.Type;

export const CabriCodeAdminSandboxQuery = Schema.Struct({
  orgId: Schema.optional(CabriCodeOrgId),
  /** `active` is each that counts against the limits. */
  status: Schema.optional(Schema.Literals(["active", ...CabriCodeSandboxStatus.literals])),
  ...PageQuery,
});
export type CabriCodeAdminSandboxQuery = typeof CabriCodeAdminSandboxQuery.Type;

export const CabriCodeAdminSandboxPage = Schema.Struct({
  /** Newest first. */
  items: Schema.Array(CabriCodeSandbox),
  nextCursor: NextCursor,
});
export type CabriCodeAdminSandboxPage = typeof CabriCodeAdminSandboxPage.Type;

// Environments and grants

/** An org's machine gets another owner when its owner goes; a personal one ends with them. */
export const CabriCodeEnvironmentOwnershipMode = Schema.Literals(["personal", "org"]);
export type CabriCodeEnvironmentOwnershipMode = typeof CabriCodeEnvironmentOwnershipMode.Type;

/**
 * The policy a machine last said it had loaded, beside the one its org publishes. `unmanaged` has
 * loaded none, `unknown` has not reported yet, and in `no_policy` the org publishes none.
 */
export const CabriCodePolicyCompliance = Schema.Literals([
  "compliant",
  "drift",
  "unmanaged",
  "unknown",
  "no_policy",
]);
export type CabriCodePolicyCompliance = typeof CabriCodePolicyCompliance.Type;

/** One link: an environment linked by two people, or linked again, has several. */
export const CabriCodeAdminEnvironment = Schema.Struct({
  linkId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: Schema.String,
  orgId: CabriCodeOrgId,
  orgName: Schema.String,
  ownerUserId: TrimmedNonEmptyString,
  ownerEmail: Schema.String,
  ownershipMode: CabriCodeEnvironmentOwnershipMode,
  providerKind: RelayManagedEndpointProviderKind,
  /** Its public name. Null without a tunnel of ours. */
  tunnelHostname: Schema.NullOr(Schema.String),
  /** Its tunnel is connected right now. */
  online: Schema.Boolean,
  activeGrantCount: NonNegativeInt,
  linkedAt: IsoDateTime,
  lastConnectedAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
  policyCompliance: CabriCodePolicyCompliance,
  /** Of the policy its org publishes now. */
  expectedPolicyFingerprint: Schema.NullOr(Schema.String),
  // What the machine says about itself, which nothing proves. Null until it reports.
  serverVersion: Schema.NullOr(Schema.String),
  osPlatform: Schema.NullOr(Schema.String),
  /** What the machine calls itself. */
  hostname: Schema.NullOr(Schema.String),
  policyFingerprint: Schema.NullOr(Schema.String),
  policyOrganization: Schema.NullOr(Schema.String),
  /** The kinds of providers that are switched on. */
  activeProviders: Schema.Array(Schema.String),
  lastHeartbeatAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeAdminEnvironment = typeof CabriCodeAdminEnvironment.Type;

export const CabriCodeAdminEnvironmentQuery = Schema.Struct({
  orgId: Schema.optional(CabriCodeOrgId),
  includeRevoked: Schema.optional(Schema.Boolean),
  policyCompliance: Schema.optional(CabriCodePolicyCompliance),
  ownershipMode: Schema.optional(CabriCodeEnvironmentOwnershipMode),
});
export type CabriCodeAdminEnvironmentQuery = typeof CabriCodeAdminEnvironmentQuery.Type;

/** A field left out stays as it is. The new owner has to be an owner or admin of the org. */
export const CabriCodeEnvironmentOwnershipInput = Schema.Struct({
  ownershipMode: Schema.optional(CabriCodeEnvironmentOwnershipMode),
  ownerUserId: Schema.optional(TrimmedNonEmptyString),
});
export type CabriCodeEnvironmentOwnershipInput = typeof CabriCodeEnvironmentOwnershipInput.Type;

const UserSubject = { subjectType: Schema.Literal("user"), subjectId: TrimmedNonEmptyString };
/** Everyone who holds exactly this role in the org. */
const RoleSubject = { subjectType: Schema.Literal("role"), subjectId: CabriCodeOrgRole };
/** Everyone who is in this team at the time. */
const TeamSubject = { subjectType: Schema.Literal("team"), subjectId: TrimmedNonEmptyString };

export const CabriCodeGrantSubject = Schema.Union([
  Schema.Struct(UserSubject),
  Schema.Struct(RoleSubject),
  Schema.Struct(TeamSubject),
]);
export type CabriCodeGrantSubject = typeof CabriCodeGrantSubject.Type;

const GrantFields = {
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  accessLevel: CabriCodeGrantAccessLevel,
  /** Null once that account is gone. */
  grantedByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  /** Null holds until it is revoked. */
  expiresAt: Schema.NullOr(IsoDateTime),
};

/** An active grant; revoked and expired ones are only in the audit log. */
export const CabriCodeEnvironmentGrant = Schema.Union([
  Schema.Struct({ ...GrantFields, ...UserSubject }),
  Schema.Struct({ ...GrantFields, ...RoleSubject }),
  /** With the team's name, which whoever only linked the machine cannot look up. */
  Schema.Struct({ ...GrantFields, ...TeamSubject, subjectLabel: Schema.String }),
]);
export type CabriCodeEnvironmentGrant = typeof CabriCodeEnvironmentGrant.Type;

const GrantTerms = {
  accessLevel: CabriCodeGrantAccessLevel,
  /** Null or absent never expires, which an org with a `defaultGrantMaxHours` refuses. */
  expiresInHours: Schema.optional(Schema.NullOr(GrantHours)),
};

/** Replaces the active grant of the same subject, which is how its level or expiry changes. */
export const CabriCodeEnvironmentGrantCreateInput = Schema.Union([
  Schema.Struct({ ...UserSubject, ...GrantTerms }),
  Schema.Struct({ ...RoleSubject, ...GrantTerms }),
  Schema.Struct({ ...TeamSubject, ...GrantTerms }),
]);
export type CabriCodeEnvironmentGrantCreateInput = typeof CabriCodeEnvironmentGrantCreateInput.Type;

// Webhooks

/** `*`, an action such as `member.removed`, or all of a kind, such as `member.*`. */
export const CabriCodeWebhookEvent = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^(?:\*|[a-z0-9_]+(?:\.[a-z0-9_]+)*(?:\.\*)?)$/),
);

export const CabriCodeWebhook = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Null gets what happens in every org and to the instance itself. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  name: Schema.String,
  url: Schema.String,
  events: Schema.Array(Schema.String),
  enabled: Schema.Boolean,
  /** Failed attempts since the last one that worked. */
  failureCount: NonNegativeInt,
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
  /** Null once a delivery works again. */
  lastError: Schema.NullOr(Schema.String),
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeWebhook = typeof CabriCodeWebhook.Type;

/** The only answer that holds the signing secret. */
export const CabriCodeWebhookCreated = Schema.Struct({
  webhook: CabriCodeWebhook,
  secret: TrimmedNonEmptyString,
});
export type CabriCodeWebhookCreated = typeof CabriCodeWebhookCreated.Type;

const WebhookFields = {
  name: ShortName,
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  events: Schema.Array(CabriCodeWebhookEvent).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
};

export const CabriCodeWebhookCreateInput = Schema.Struct({
  /** Null is for a superadmin alone. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  ...WebhookFields,
  /** On unless it is false. */
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeWebhookCreateInput = typeof CabriCodeWebhookCreateInput.Type;

/** What is left out stays as it is. */
export const CabriCodeWebhookUpdateInput = Schema.Struct({
  name: Schema.optional(WebhookFields.name),
  url: Schema.optional(WebhookFields.url),
  events: Schema.optional(WebhookFields.events),
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeWebhookUpdateInput = typeof CabriCodeWebhookUpdateInput.Type;

export const CabriCodeWebhookDeliveryStatus = Schema.Literals(["pending", "delivered", "failed"]);
export type CabriCodeWebhookDeliveryStatus = typeof CabriCodeWebhookDeliveryStatus.Type;

export const CabriCodeWebhookDelivery = Schema.Struct({
  id: TrimmedNonEmptyString,
  webhookId: TrimmedNonEmptyString,
  /** Null for a test, and once the entry is past its retention. */
  auditLogId: Schema.NullOr(Schema.String),
  eventAction: Schema.String,
  status: CabriCodeWebhookDeliveryStatus,
  attemptCount: NonNegativeInt,
  /** Of the last attempt; null when no answer came. */
  responseStatus: Schema.NullOr(Schema.Int),
  lastError: Schema.NullOr(Schema.String),
  /** Means something only while it is pending. */
  nextAttemptAt: IsoDateTime,
  deliveredAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});
export type CabriCodeWebhookDelivery = typeof CabriCodeWebhookDelivery.Type;

/** Newest first. */
export const CabriCodeWebhookDeliveryPage = Schema.Struct({
  items: Schema.Array(CabriCodeWebhookDelivery),
  nextCursor: NextCursor,
});
export type CabriCodeWebhookDeliveryPage = typeof CabriCodeWebhookDeliveryPage.Type;

export const CabriCodeWebhookTestResult = Schema.Struct({
  ok: Schema.Boolean,
  /** Null when no answer came. */
  statusCode: Schema.NullOr(Schema.Int),
  error: Schema.NullOr(Schema.String),
  deliveryId: TrimmedNonEmptyString,
});
export type CabriCodeWebhookTestResult = typeof CabriCodeWebhookTestResult.Type;

// Compliance tokens

export const CabriCodeAdminToken = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Null reads every org and the instance itself. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  name: Schema.String,
  /** The start of the token, to tell it from others. */
  tokenPrefix: Schema.String,
  scopes: Schema.Array(CabriCodeAdminTokenScope),
  expiresAt: Schema.NullOr(IsoDateTime),
  /** Up to a minute behind. */
  lastUsedAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type CabriCodeAdminToken = typeof CabriCodeAdminToken.Type;

/** The only answer that holds the token itself. */
export const CabriCodeAdminTokenCreated = Schema.Struct({
  adminToken: CabriCodeAdminToken,
  token: TrimmedNonEmptyString,
});
export type CabriCodeAdminTokenCreated = typeof CabriCodeAdminTokenCreated.Type;

export const CabriCodeAdminTokenCreateInput = Schema.Struct({
  /** Null is for a superadmin alone. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  name: ShortName,
  scopes: Schema.Array(CabriCodeAdminTokenScope).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CabriCodeAdminTokenScope.literals.length),
  ),
  /** Null or absent lasts until it is revoked. */
  expiresInDays: Schema.optional(
    Schema.NullOr(PositiveInt.check(Schema.isLessThanOrEqualTo(3_650))),
  ),
});
export type CabriCodeAdminTokenCreateInput = typeof CabriCodeAdminTokenCreateInput.Type;

// SCIM tokens

export const CABRICODE_SCIM_TOKEN_PREFIX = "cabri_scim_";

/** What an identity provider signs in to `/v1/scim/v2` with. */
export const CabriCodeScimToken = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Null provisions the whole instance. */
  orgId: Schema.NullOr(CabriCodeOrgId),
  name: Schema.String,
  /** The start of the token, to tell it from others. */
  tokenPrefix: Schema.String,
  /** Up to a minute behind. */
  lastUsedAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type CabriCodeScimToken = typeof CabriCodeScimToken.Type;

const ScimBaseUrl = TrimmedNonEmptyString;
export const CabriCodeScimTokenList = Schema.Struct({
  tokens: Schema.Array(CabriCodeScimToken),
  scimBaseUrl: ScimBaseUrl,
});
export type CabriCodeScimTokenList = typeof CabriCodeScimTokenList.Type;

/** The only answer that holds the token itself. */
export const CabriCodeScimTokenCreated = Schema.Struct({
  token: CabriCodeScimToken,
  secret: TrimmedNonEmptyString,
  scimBaseUrl: ScimBaseUrl,
});
export type CabriCodeScimTokenCreated = typeof CabriCodeScimTokenCreated.Type;

export const CabriCodeScimTokenCreateInput = Schema.Struct({
  /** Null or absent is the whole instance, for a superadmin alone. */
  orgId: Schema.optional(Schema.NullOr(CabriCodeOrgId)),
  name: ShortName,
});
export type CabriCodeScimTokenCreateInput = typeof CabriCodeScimTokenCreateInput.Type;

// Analytics

/** How many UTC days up to and including today; 30 when left out. */
const AnalyticsDays = Schema.Literals([7, 30, 90]);
export type CabriCodeAnalyticsDays = typeof AnalyticsDays.Type;

export const CabriCodeAnalyticsQuery = Schema.Struct({
  orgId: Schema.optional(CabriCodeOrgId),
  days: Schema.optional(AnalyticsDays),
});
export type CabriCodeAnalyticsQuery = typeof CabriCodeAnalyticsQuery.Type;

export const CabriCodeAnalyticsExportQuery = Schema.Struct({
  ...CabriCodeAnalyticsQuery.fields,
  format: Schema.Literals(["csv", "json"]),
});
export type CabriCodeAnalyticsExportQuery = typeof CabriCodeAnalyticsExportQuery.Type;

const UsageCounts = {
  turnCount: NonNegativeInt,
  totalTokens: NonNegativeInt,
  estimatedCostUsdMicros: NonNegativeInt,
};
const TokenCounts = {
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
};

/**
 * What machines reported, in the orgs that are not suspended. The totals, days and models include
 * people who have left since. Seats are who is a member now, so days can count more active users.
 */
export const CabriCodeAnalyticsSummary = Schema.Struct({
  /** `instance` only for a superadmin who named no org. */
  scope: Schema.Literals(["instance", "org"]),
  days: AnalyticsDays,
  reportingEnabledOrgs: NonNegativeInt,
  totalOrgs: NonNegativeInt,
  totals: Schema.Struct({
    /** Members with usage in these days. */
    activeUsers: NonNegativeInt,
    dormantUsers: NonNegativeInt,
    /** Without banned accounts. Someone in several orgs counts once. */
    totalMembers: NonNegativeInt,
    totalTurns: NonNegativeInt,
    ...TokenCounts,
    totalTokens: NonNegativeInt,
    estimatedCostUsdMicros: NonNegativeInt,
  }),
  /** Every day, oldest first, quiet ones included. */
  daily: Schema.Array(
    Schema.Struct({ date: CabriCodeUtcDay, activeUsers: NonNegativeInt, ...UsageCounts }),
  ),
  /** The most expensive first, as are the members. */
  byProviderModel: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      model: Schema.String,
      activeUsers: NonNegativeInt,
      turnCount: NonNegativeInt,
      ...TokenCounts,
      estimatedCostUsdMicros: NonNegativeInt,
    }),
  ),
  members: Schema.Array(
    Schema.Struct({
      userId: TrimmedNonEmptyString,
      email: Schema.String,
      name: Schema.String,
      active: Schema.Boolean,
      ...UsageCounts,
      /** Also from before these days. */
      lastActiveDate: Schema.NullOr(Schema.String),
    }),
  ),
});
export type CabriCodeAnalyticsSummary = typeof CabriCodeAnalyticsSummary.Type;

// Budgets

/** Audited once per budget and UTC month each, so a webhook can pass them on. */
export const CABRICODE_BUDGET_EVENTS = [
  "analytics.budget_warning",
  "analytics.budget_exceeded",
] as const;

const BudgetFields = {
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  monthlyUsdLimitMicros: Schema.NullOr(PositiveInt),
  monthlyTokenLimit: Schema.NullOr(PositiveInt),
  warnAtPercent: PositiveInt.check(Schema.isLessThan(100)),
  softWallEnabled: Schema.Boolean,
  enabled: Schema.Boolean,
};

export const CabriCodeAdminBudget = Schema.Struct({
  id: TrimmedNonEmptyString,
  orgId: CabriCodeOrgId,
  scopeType: CabriCodeBudgetScopeType,
  scopeId: Schema.NullOr(Schema.String),
  /** The name of the org or team, or the person's address. */
  scopeLabel: Schema.String,
  ...BudgetFields,
  name: Schema.String,
  ...CabriCodeBudgetSpend,
  status: Schema.Literals(["ok", "warning", "exceeded"]),
  lastWarnMonth: Schema.NullOr(CabriCodeUtcMonth),
  lastExceededMonth: Schema.NullOr(CabriCodeUtcMonth),
  createdByUserId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type CabriCodeAdminBudget = typeof CabriCodeAdminBudget.Type;

/** At least one limit. */
export const CabriCodeAdminBudgetCreateInput = Schema.Struct({
  name: BudgetFields.name,
  scopeType: CabriCodeBudgetScopeType,
  /** One of the org's teams or members; null or absent for the whole org. */
  scopeId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  monthlyUsdLimitMicros: Schema.optional(BudgetFields.monthlyUsdLimitMicros),
  monthlyTokenLimit: Schema.optional(BudgetFields.monthlyTokenLimit),
  /** 80 when absent. */
  warnAtPercent: Schema.optional(BudgetFields.warnAtPercent),
  /** Both on unless they are false. */
  softWallEnabled: Schema.optional(Schema.Boolean),
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeAdminBudgetCreateInput = typeof CabriCodeAdminBudgetCreateInput.Type;

/** What is left out stays as it is. The scope never changes. */
export const CabriCodeAdminBudgetUpdateInput = Schema.Struct({
  name: Schema.optional(BudgetFields.name),
  monthlyUsdLimitMicros: Schema.optional(BudgetFields.monthlyUsdLimitMicros),
  monthlyTokenLimit: Schema.optional(BudgetFields.monthlyTokenLimit),
  warnAtPercent: Schema.optional(BudgetFields.warnAtPercent),
  softWallEnabled: Schema.optional(Schema.Boolean),
  enabled: Schema.optional(Schema.Boolean),
});
export type CabriCodeAdminBudgetUpdateInput = typeof CabriCodeAdminBudgetUpdateInput.Type;

/** A page of who the summary calls its members, in one order whatever the filters. */
export const CabriCodeAnalyticsSeatsQuery = Schema.Struct({
  ...CabriCodeAnalyticsQuery.fields,
  /** Part of a name or an email address. */
  query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
  status: Schema.optional(Schema.Literals(["active", "dormant"])),
  ...PageQuery,
});
export type CabriCodeAnalyticsSeatsQuery = typeof CabriCodeAnalyticsSeatsQuery.Type;

export const CabriCodeAnalyticsSeatPage = Schema.Struct({
  /** The most expensive first, as in the summary. */
  items: CabriCodeAnalyticsSummary.fields.members,
  nextCursor: NextCursor,
});
export type CabriCodeAnalyticsSeatPage = typeof CabriCodeAnalyticsSeatPage.Type;

// Instance keys

/** Signs what the cloud asks of machines. The status is as an org's policy key has it. */
export const CabriCodeMintKey = Schema.Struct({
  /** The RFC 7638 thumbprint of the public key. */
  keyId: TrimmedNonEmptyString,
  status: CabriCodeOrgPolicyKeyStatus,
  publicKeyPem: TrimmedNonEmptyString,
  /** The start of the SHA-256 of the DER key, in hex. */
  keyFingerprint: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  retiredAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type CabriCodeMintKey = typeof CabriCodeMintKey.Type;

/** The active key first, then the newest. */
export const CabriCodeMintKeyList = Schema.Struct({ keys: Schema.Array(CabriCodeMintKey) });
export type CabriCodeMintKeyList = typeof CabriCodeMintKeyList.Type;

// Handoffs

/** Without the note, which is for the people it was written to. */
export const CabriCodeAdminHandoff = CabriCodeHandoff.mapFields(Struct.omit(["note"]));
export type CabriCodeAdminHandoff = typeof CabriCodeAdminHandoff.Type;

export const CabriCodeAdminHandoffQuery = Schema.Struct({
  status: Schema.optional(CabriCodeHandoffStatus),
  ...PageQuery,
});
export type CabriCodeAdminHandoffQuery = typeof CabriCodeAdminHandoffQuery.Type;

/** Newest first. */
export const CabriCodeAdminHandoffPage = Schema.Struct({
  items: Schema.Array(CabriCodeAdminHandoff),
  nextCursor: NextCursor,
});
export type CabriCodeAdminHandoffPage = typeof CabriCodeAdminHandoffPage.Type;

// Endpoints

const OrgParams = { orgId: CabriCodeOrgId };
const MemberParams = { ...OrgParams, memberId: TrimmedNonEmptyString };
const TeamParams = { ...OrgParams, teamId: TrimmedNonEmptyString };
const TeamMemberParams = { ...TeamParams, userId: TrimmedNonEmptyString };
const InvitationParams = { ...OrgParams, invitationId: TrimmedNonEmptyString };
const UserParams = { userId: TrimmedNonEmptyString };
const GrantsParams = { ...OrgParams, environmentId: EnvironmentId };
const GrantParams = { ...GrantsParams, grantId: TrimmedNonEmptyString };
const SsoProviderParams = { providerId: CabriCodeSsoProviderId };
const ScopeParams = { ...OrgParams, scopeKey: CabriCodeIssueScopeKey };
const LabelParams = { ...ScopeParams, labelId: TrimmedNonEmptyString };
const PolicyKeyParams = { ...OrgParams, keyId: TrimmedNonEmptyString };
const McpServerParams = { ...OrgParams, serverId: TrimmedNonEmptyString };
const BudgetParams = { ...OrgParams, budgetId: TrimmedNonEmptyString };
const OrgThemeParams = { ...OrgParams, themeId: CabriCodeOrgThemeId };
const OrgSkillParams = { ...OrgParams, skillId: TrimmedNonEmptyString };
const WebhookParams = { webhookId: TrimmedNonEmptyString };
const DeliveryParams = { ...WebhookParams, deliveryId: TrimmedNonEmptyString };
const RuleParams = { ...OrgParams, ruleId: TrimmedNonEmptyString };
const ChatOpsParams = { ...OrgParams, endpointId: TrimmedNonEmptyString };
const DispatchParams = { ...OrgParams, dispatchId: TrimmedNonEmptyString };
const TemplateParams = { ...ScopeParams, templateId: TrimmedNonEmptyString };

const Errors = [CabriCodeForbiddenError, CabriCodeNotFoundError, CabriCodeValidationError] as const;
/** Conflicts keep someone in charge, or a name or list from being taken or changed twice. */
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
    HttpApiEndpoint.post("create", "/v1/admin/orgs", {
      payload: CabriCodeAdminOrgCreateInput,
      success: CabriCodeAdminOrg,
      error: Errors,
    }),
    // Superadmin only, like the next one.
    HttpApiEndpoint.post("suspend", "/v1/admin/orgs/:orgId/suspend", {
      params: OrgParams,
      payload: CabriCodeAdminOrgSuspendInput,
      success: CabriCodeAdminOrg,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("unsuspend", "/v1/admin/orgs/:orgId/unsuspend", {
      params: OrgParams,
      success: CabriCodeAdminOrg,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.get("getSettings", "/v1/admin/orgs/:orgId/settings", {
      params: OrgParams,
      success: CabriCodeOrgSettings,
      error: Errors,
    }),
    HttpApiEndpoint.patch("updateSettings", "/v1/admin/orgs/:orgId/settings", {
      params: OrgParams,
      payload: CabriCodeOrgSettingsUpdateInput,
      success: CabriCodeOrgSettings,
      // A conflict is a suspended org.
      error: GuardedErrors,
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
      // A conflict is an invitee who is already a member.
      error: [...GuardedErrors, CabriCodeRateLimitError],
    }),
    HttpApiEndpoint.delete("cancelInvitation", "/v1/admin/orgs/:orgId/invitations/:invitationId", {
      params: InvitationParams,
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs", {
      success: Schema.Struct({ orgs: Schema.Array(CabriCodeAdminOrg) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "members:read")
      .middleware(CabriCodeAdminReadAuth),
    HttpApiEndpoint.get("listMembers", "/v1/admin/orgs/:orgId/members", {
      params: OrgParams,
      success: Schema.Struct({ members: Schema.Array(CabriCodeAdminMember) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "members:read")
      .middleware(CabriCodeAdminReadAuth),
  );

const TeamsGroup = HttpApiGroup.make("teams")
  .add(
    // Conflicts are a suspended org, a slug that is taken, or someone who is in the team already.
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/teams", {
      params: OrgParams,
      payload: CabriCodeAdminTeamCreateInput,
      success: CabriCodeAdminTeam,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/admin/orgs/:orgId/teams/:teamId", {
      params: TeamParams,
      payload: CabriCodeAdminTeamUpdateInput,
      success: CabriCodeAdminTeam,
      error: GuardedErrors,
    }),
    // Also revokes the grants to the team.
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/teams/:teamId", {
      params: TeamParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("addMember", "/v1/admin/orgs/:orgId/teams/:teamId/members", {
      params: TeamParams,
      payload: CabriCodeAdminTeamMemberAddInput,
      success: CabriCodeAdminTeamMember,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("setMemberRole", "/v1/admin/orgs/:orgId/teams/:teamId/members/:userId", {
      params: TeamMemberParams,
      payload: CabriCodeAdminTeamMemberUpdateInput,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("removeMember", "/v1/admin/orgs/:orgId/teams/:teamId/members/:userId", {
      params: TeamMemberParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs/:orgId/teams", {
      params: OrgParams,
      success: Schema.Struct({ teams: Schema.Array(CabriCodeAdminTeam) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "members:read")
      .middleware(CabriCodeAdminReadAuth),
    HttpApiEndpoint.get("listMembers", "/v1/admin/orgs/:orgId/teams/:teamId/members", {
      params: TeamParams,
      success: Schema.Struct({ members: Schema.Array(CabriCodeAdminTeamMember) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "members:read")
      .middleware(CabriCodeAdminReadAuth),
  );

/** Superadmin only. */
const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/users", {
      query: CabriCodeAdminUserQuery,
      success: CabriCodeAdminUserPage,
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/users", {
      payload: CabriCodeAdminUserCreateInput,
      success: CabriCodeAdminUser,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("resetPassword", "/v1/admin/users/:userId/reset-password", {
      params: UserParams,
      payload: CabriCodeAdminResetPasswordInput,
      success: CabriCodeAdminResetPasswordResult,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/admin/users/:userId", {
      params: UserParams,
      success: Deleted,
      error: GuardedErrors,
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
    // Every active link of it in the orgs the caller manages, whoever made them.
    HttpApiEndpoint.delete("unlink", "/v1/admin/environments/:environmentId", {
      params: { environmentId: EnvironmentId },
      success: HttpApiSchema.NoContent,
      error: Errors,
    }),
    HttpApiEndpoint.patch(
      "updateOwnership",
      "/v1/admin/orgs/:orgId/environments/:environmentId/ownership",
      {
        params: GrantsParams,
        payload: CabriCodeEnvironmentOwnershipInput,
        success: CabriCodeAdminEnvironment,
        error: [...GuardedErrors, CabriCodeValidationError],
      },
    ),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/environments", {
      query: CabriCodeAdminEnvironmentQuery,
      success: Schema.Struct({ environments: Schema.Array(CabriCodeAdminEnvironment) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "environments:read")
      .middleware(CabriCodeAdminReadAuth),
  );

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

const AuditLogsGroup = HttpApiGroup.make("auditLogs").add(
  HttpApiEndpoint.get("list", "/v1/admin/audit-logs", {
    query: CabriCodeAuditLogQuery,
    success: CabriCodeAuditLogPage,
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "audit:read")
    .middleware(CabriCodeAdminReadAuth),
  // A download: at most `CABRICODE_AUDIT_EXPORT_MAX_ROWS` entries, newest first.
  HttpApiEndpoint.get("export", "/v1/admin/audit-logs/export", {
    query: CabriCodeAuditLogExportQuery,
    success: [
      Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/csv" })),
      Schema.Array(CabriCodeAuditLog),
    ],
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "audit:read")
    .middleware(CabriCodeAdminReadAuth),
);

const AnalyticsGroup = HttpApiGroup.make("analytics").add(
  HttpApiEndpoint.get("summary", "/v1/admin/analytics/summary", {
    query: CabriCodeAnalyticsQuery,
    success: CabriCodeAnalyticsSummary,
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "usage:read")
    .middleware(CabriCodeAdminReadAuth),
  HttpApiEndpoint.get("seats", "/v1/admin/analytics/seats", {
    query: CabriCodeAnalyticsSeatsQuery,
    success: CabriCodeAnalyticsSeatPage,
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "usage:read")
    .middleware(CabriCodeAdminReadAuth),
  // A download of the same summary.
  HttpApiEndpoint.get("export", "/v1/admin/analytics/export", {
    query: CabriCodeAnalyticsExportQuery,
    success: [
      Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/csv" })),
      CabriCodeAnalyticsSummary,
    ],
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "usage:read")
    .middleware(CabriCodeAdminReadAuth),
);

/** For superadmins, and session only: these keys open every linked machine. */
const InstanceKeysGroup = HttpApiGroup.make("instanceKeysAdmin")
  .add(
    HttpApiEndpoint.get("listMintKeys", "/v1/admin/instance/mint-keys", {
      success: CabriCodeMintKeyList,
      error: Errors,
    }),
    HttpApiEndpoint.post("rotateMintKey", "/v1/admin/instance/mint-keys/rotate", {
      success: CabriCodeMintKeyList,
      // When too many are still trusted.
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("revokeMintKey", "/v1/admin/instance/mint-keys/:keyId", {
      params: { keyId: TrimmedNonEmptyString },
      success: CabriCodeMintKeyList,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Session only: a compliance token must not send the log elsewhere. */
const WebhooksGroup = HttpApiGroup.make("webhooks")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/webhooks", {
      query: { orgId: Schema.optional(CabriCodeOrgId) },
      success: Schema.Struct({ webhooks: Schema.Array(CabriCodeWebhook) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/webhooks", {
      payload: CabriCodeWebhookCreateInput,
      success: CabriCodeWebhookCreated,
      // Conflicts are about a suspended org, here and below.
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/admin/webhooks/:webhookId", {
      params: WebhookParams,
      payload: CabriCodeWebhookUpdateInput,
      success: CabriCodeWebhook,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/admin/webhooks/:webhookId", {
      params: WebhookParams,
      success: Deleted,
      error: Errors,
    }),
    // Sends one signed `webhook.test` at once, to a webhook that is off too.
    HttpApiEndpoint.post("test", "/v1/admin/webhooks/:webhookId/test", {
      params: WebhookParams,
      success: CabriCodeWebhookTestResult,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.get("listDeliveries", "/v1/admin/webhooks/:webhookId/deliveries", {
      params: WebhookParams,
      query: PageQuery,
      success: CabriCodeWebhookDeliveryPage,
      error: Errors,
    }),
    // Makes it due at once, with all its attempts left. A webhook that is off is a conflict.
    HttpApiEndpoint.post(
      "replayDelivery",
      "/v1/admin/webhooks/:webhookId/deliveries/:deliveryId/replay",
      { params: DeliveryParams, success: CabriCodeWebhookDelivery, error: GuardedErrors },
    ),
  )
  .middleware(CabriCodeAdminAuth);

/** Session only: a token must not make another. */
const AdminTokensGroup = HttpApiGroup.make("adminTokens")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/tokens", {
      query: { orgId: Schema.optional(CabriCodeOrgId) },
      success: Schema.Struct({ tokens: Schema.Array(CabriCodeAdminToken) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/tokens", {
      payload: CabriCodeAdminTokenCreateInput,
      success: CabriCodeAdminTokenCreated,
      error: GuardedErrors,
    }),
    // The row stays, so the list still says who had access.
    HttpApiEndpoint.delete("revoke", "/v1/admin/tokens/:tokenId", {
      params: { tokenId: TrimmedNonEmptyString },
      success: CabriCodeAdminToken,
      // A conflict is one that is revoked already.
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Session only, like the compliance tokens. */
const ScimTokensGroup = HttpApiGroup.make("scimTokens")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/scim-tokens", {
      query: { orgId: Schema.optional(CabriCodeOrgId) },
      success: CabriCodeScimTokenList,
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/scim-tokens", {
      payload: CabriCodeScimTokenCreateInput,
      success: CabriCodeScimTokenCreated,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("revoke", "/v1/admin/scim-tokens/:tokenId", {
      params: { tokenId: TrimmedNonEmptyString },
      success: CabriCodeScimToken,
      // A conflict is one that is revoked already.
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

/** Conflicts are a suspended org, or a scope that has a budget already. */
const BudgetsAdminGroup = HttpApiGroup.make("budgetsAdmin")
  .add(
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/budgets", {
      params: OrgParams,
      payload: CabriCodeAdminBudgetCreateInput,
      success: CabriCodeAdminBudget,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/admin/orgs/:orgId/budgets/:budgetId", {
      params: BudgetParams,
      payload: CabriCodeAdminBudgetUpdateInput,
      success: CabriCodeAdminBudget,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/budgets/:budgetId", {
      params: BudgetParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs/:orgId/budgets", {
      params: OrgParams,
      success: Schema.Struct({ budgets: Schema.Array(CabriCodeAdminBudget) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "usage:read")
      .middleware(CabriCodeAdminReadAuth),
  );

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

/** Superadmin only. */
const SsoProvidersGroup = HttpApiGroup.make("ssoProviders")
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/sso-providers", {
      success: Schema.Struct({ providers: Schema.Array(CabriCodeAdminSsoProvider) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("create", "/v1/admin/sso-providers", {
      payload: CabriCodeAdminSsoProviderCreateInput,
      success: CabriCodeAdminSsoProvider,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("update", "/v1/admin/sso-providers/:providerId", {
      params: SsoProviderParams,
      payload: CabriCodeAdminSsoProviderUpdateInput,
      success: CabriCodeAdminSsoProvider,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("delete", "/v1/admin/sso-providers/:providerId", {
      params: SsoProviderParams,
      success: Deleted,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth);

const IssueConfigGroup = HttpApiGroup.make("issueConfig")
  .add(
    HttpApiEndpoint.get("listScopes", "/v1/admin/orgs/:orgId/issue-scopes", {
      params: OrgParams,
      success: Schema.Struct({ scopes: Schema.Array(CabriCodeAdminIssueScope) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("createScope", "/v1/admin/orgs/:orgId/issue-scopes", {
      params: OrgParams,
      payload: CabriCodeIssueScopeCreateInput,
      success: CabriCodeAdminIssueScope,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.get("getScope", "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey", {
      params: ScopeParams,
      success: CabriCodeAdminIssueScopeDetail,
      error: Errors,
    }),
    HttpApiEndpoint.patch("updateScope", "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey", {
      params: ScopeParams,
      payload: CabriCodeAdminIssueScopeUpdateInput,
      success: CabriCodeAdminIssueScope,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.put("setStates", "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/states", {
      params: ScopeParams,
      payload: CabriCodeAdminWorkflowStatesInput,
      success: Schema.Struct({ states: Schema.Array(CabriCodeAdminWorkflowState) }),
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("createLabel", "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels", {
      params: ScopeParams,
      payload: CabriCodeAdminIssueLabelCreateInput,
      success: CabriCodeAdminIssueLabel,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch(
      "updateLabel",
      "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels/:labelId",
      {
        params: LabelParams,
        payload: CabriCodeAdminIssueLabelUpdateInput,
        success: CabriCodeAdminIssueLabel,
        error: GuardedErrors,
      },
    ),
    HttpApiEndpoint.delete(
      "deleteLabel",
      "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels/:labelId",
      { params: LabelParams, success: Deleted, error: Errors },
    ),
    HttpApiEndpoint.post(
      "createTemplate",
      "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates",
      {
        params: ScopeParams,
        payload: CabriCodeAdminIssueTemplateInput,
        success: CabriCodeAdminIssueTemplate,
        error: GuardedErrors,
      },
    ),
    HttpApiEndpoint.put(
      "replaceTemplate",
      "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates/:templateId",
      {
        params: TemplateParams,
        payload: CabriCodeAdminIssueTemplateInput,
        success: CabriCodeAdminIssueTemplate,
        error: GuardedErrors,
      },
    ),
    HttpApiEndpoint.delete(
      "deleteTemplate",
      "/v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates/:templateId",
      { params: TemplateParams, success: Deleted, error: Errors },
    ),
  )
  .middleware(CabriCodeAdminAuth);

/** Every change is a conflict while the org is suspended. */
const OrgPolicyGroup = HttpApiGroup.make("orgPolicy")
  .add(
    HttpApiEndpoint.put("put", "/v1/admin/orgs/:orgId/policy", {
      params: OrgParams,
      payload: CabriCodeOrgPolicyPutInput,
      success: CabriCodeOrgPolicyState,
      error: GuardedErrors,
      // An unknown key may be a restriction. Dropping it would publish a policy without it.
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    // Keeps the signing keys, so machines accept what is published next.
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/policy", {
      params: OrgParams,
      success: CabriCodeOrgPolicyState,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.post("rotateKey", "/v1/admin/orgs/:orgId/policy/keys/rotate", {
      params: OrgParams,
      success: CabriCodeOrgPolicyState,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete("revokeKey", "/v1/admin/orgs/:orgId/policy/keys/:keyId", {
      params: PolicyKeyParams,
      success: CabriCodeOrgPolicyState,
      // A conflict is the active key, or one that is revoked already.
      error: GuardedErrors,
    }),
    HttpApiEndpoint.get("bootstrap", "/v1/admin/orgs/:orgId/policy/bootstrap", {
      params: OrgParams,
      success: CabriCodeOrgPolicyBootstrap,
      // A conflict is an org without a signing key, or a server without an https address.
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("get", "/v1/admin/orgs/:orgId/policy", {
      params: OrgParams,
      success: CabriCodeOrgPolicyState,
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

/** Nothing here reaches a machine until `syncPolicy`. Conflicts are a suspended org or a taken name. */
const McpCatalogGroup = HttpApiGroup.make("mcpCatalog")
  .add(
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/mcp-servers", {
      params: OrgParams,
      payload: CabriCodeOrgMcpServerCreateInput,
      success: CabriCodeOrgMcpServer,
      error: GuardedErrors,
      // Such as a `cwd`, without which the server would start in another folder.
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.patch("update", "/v1/admin/orgs/:orgId/mcp-servers/:serverId", {
      params: McpServerParams,
      payload: CabriCodeOrgMcpServerUpdateInput,
      success: CabriCodeOrgMcpServer,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/mcp-servers/:serverId", {
      params: McpServerParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    // Publishes the policy with the catalog in it, and the rest of it as it was.
    HttpApiEndpoint.post("syncPolicy", "/v1/admin/orgs/:orgId/mcp-servers/sync-policy", {
      params: OrgParams,
      success: CabriCodeOrgMcpSyncResult,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("get", "/v1/admin/orgs/:orgId/mcp-servers", {
      params: OrgParams,
      success: CabriCodeOrgMcpCatalogState,
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

/** Conflicts are a suspended org, a taken id, too many themes, or deleting the default theme. */
const OrgThemesGroup = HttpApiGroup.make("orgThemesAdmin")
  .add(
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/themes", {
      params: OrgParams,
      payload: CabriCodeOrgThemeCreateInput,
      success: CabriCodeAdminOrgTheme,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.patch("update", "/v1/admin/orgs/:orgId/themes/:themeId", {
      params: OrgThemeParams,
      payload: CabriCodeOrgThemeUpdateInput,
      success: CabriCodeAdminOrgTheme,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/themes/:themeId", {
      params: OrgThemeParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("updateDefaults", "/v1/admin/orgs/:orgId/workspace-defaults", {
      params: OrgParams,
      payload: CabriCodeWorkspaceDefaultsUpdateInput,
      success: CabriCodeWorkspaceDefaults,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("get", "/v1/admin/orgs/:orgId/themes", {
      params: OrgParams,
      success: CabriCodeOrgThemesState,
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

const SandboxTemplateParams = { ...OrgParams, templateId: TrimmedNonEmptyString };

/** Conflicts are a suspended org, a taken slug, or a template whose sandboxes are active. */
const SandboxesAdminGroup = HttpApiGroup.make("sandboxesAdmin")
  .add(
    HttpApiEndpoint.post("createTemplate", "/v1/admin/orgs/:orgId/sandbox-templates", {
      params: OrgParams,
      payload: CabriCodeSandboxTemplateCreateInput,
      success: CabriCodeSandboxTemplateSecret,
      error: GuardedErrors,
      // A misspelled limit must not pass for one that was set.
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.patch("updateTemplate", "/v1/admin/orgs/:orgId/sandbox-templates/:templateId", {
      params: SandboxTemplateParams,
      payload: CabriCodeSandboxTemplateUpdateInput,
      success: CabriCodeSandboxTemplate,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    // The old secret stops working at once.
    HttpApiEndpoint.post(
      "rotateSecret",
      "/v1/admin/orgs/:orgId/sandbox-templates/:templateId/rotate-secret",
      {
        params: SandboxTemplateParams,
        success: CabriCodeSandboxTemplateSecret,
        error: GuardedErrors,
      },
    ),
    HttpApiEndpoint.delete(
      "deleteTemplate",
      "/v1/admin/orgs/:orgId/sandbox-templates/:templateId",
      { params: SandboxTemplateParams, success: Deleted, error: GuardedErrors },
    ),
    HttpApiEndpoint.get("list", "/v1/admin/sandboxes", {
      query: CabriCodeAdminSandboxQuery,
      success: CabriCodeAdminSandboxPage,
      error: Errors,
    }),
    // Also while the org is suspended.
    HttpApiEndpoint.post("stop", "/v1/admin/sandboxes/:instanceId/stop", {
      params: { instanceId: TrimmedNonEmptyString },
      success: CabriCodeSandbox,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("listTemplates", "/v1/admin/orgs/:orgId/sandbox-templates", {
      params: OrgParams,
      success: Schema.Struct({ templates: Schema.Array(CabriCodeSandboxTemplate) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

/** Conflicts are a suspended org or a taken slug. */
const OrgSkillsAdminGroup = HttpApiGroup.make("orgSkillsAdmin")
  .add(
    HttpApiEndpoint.post("create", "/v1/admin/orgs/:orgId/skills", {
      params: OrgParams,
      payload: CabriCodeAdminOrgSkillCreateInput,
      success: CabriCodeAdminOrgSkill,
      error: GuardedErrors,
      // A misspelled rule of the model policy must not be dropped in silence.
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.patch("update", "/v1/admin/orgs/:orgId/skills/:skillId", {
      params: OrgSkillParams,
      payload: CabriCodeAdminOrgSkillUpdateInput,
      success: CabriCodeAdminOrgSkill,
      error: GuardedErrors,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.delete("delete", "/v1/admin/orgs/:orgId/skills/:skillId", {
      params: OrgSkillParams,
      success: HttpApiSchema.NoContent,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("list", "/v1/admin/orgs/:orgId/skills", {
      params: OrgParams,
      query: CabriCodeAdminOrgSkillQuery,
      success: Schema.Struct({ skills: Schema.Array(CabriCodeAdminOrgSkill) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

const HandoffsAdminGroup = HttpApiGroup.make("handoffsAdmin").add(
  HttpApiEndpoint.get("list", "/v1/admin/orgs/:orgId/handoffs", {
    params: OrgParams,
    query: CabriCodeAdminHandoffQuery,
    success: CabriCodeAdminHandoffPage,
    error: Errors,
  })
    .annotate(CabriCodeAdminTokenAccess, "audit:read")
    .middleware(CabriCodeAdminReadAuth),
);

const ScopeFilter = { scopeKey: Schema.optional(CabriCodeIssueScopeKey) };

/** Conflicts are a suspended org, a machine that is not linked, or work that already began. */
const IssueDispatchAdminGroup = HttpApiGroup.make("issueDispatchAdmin")
  .add(
    HttpApiEndpoint.post("createRule", "/v1/admin/orgs/:orgId/dispatch-rules", {
      params: OrgParams,
      payload: CabriCodeDispatchRuleInput,
      success: CabriCodeDispatchRule,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.put("replaceRule", "/v1/admin/orgs/:orgId/dispatch-rules/:ruleId", {
      params: RuleParams,
      payload: CabriCodeDispatchRuleInput,
      success: CabriCodeDispatchRule,
      error: GuardedErrors,
    }),
    // What is queued already still runs.
    HttpApiEndpoint.delete("deleteRule", "/v1/admin/orgs/:orgId/dispatch-rules/:ruleId", {
      params: RuleParams,
      success: Deleted,
      error: GuardedErrors,
    }),
    // Session only, though it holds no secret: it lists where the org's chat comes in.
    HttpApiEndpoint.get("listEndpoints", "/v1/admin/orgs/:orgId/chatops-endpoints", {
      params: OrgParams,
      query: ScopeFilter,
      success: Schema.Struct({ endpoints: Schema.Array(CabriCodeChatOpsEndpoint) }),
      error: Errors,
    }),
    HttpApiEndpoint.post("createEndpoint", "/v1/admin/orgs/:orgId/chatops-endpoints", {
      params: OrgParams,
      payload: CabriCodeChatOpsEndpointCreateInput,
      success: CabriCodeChatOpsEndpointWithSecret,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.patch("updateEndpoint", "/v1/admin/orgs/:orgId/chatops-endpoints/:endpointId", {
      params: ChatOpsParams,
      payload: CabriCodeChatOpsEndpointUpdateInput,
      success: CabriCodeChatOpsEndpoint,
      error: GuardedErrors,
    }),
    HttpApiEndpoint.delete(
      "deleteEndpoint",
      "/v1/admin/orgs/:orgId/chatops-endpoints/:endpointId",
      { params: ChatOpsParams, success: Deleted, error: GuardedErrors },
    ),
    // The old secret stops working at once.
    HttpApiEndpoint.post(
      "rotateEndpointSecret",
      "/v1/admin/orgs/:orgId/chatops-endpoints/:endpointId/rotate-secret",
      {
        params: ChatOpsParams,
        payload: CabriCodeChatOpsSecretInput,
        success: CabriCodeChatOpsEndpointWithSecret,
        error: GuardedErrors,
      },
    ),
    // Only while it is queued: once a machine has it, the thread is stopped there.
    HttpApiEndpoint.post("cancelDispatch", "/v1/admin/orgs/:orgId/dispatches/:dispatchId/cancel", {
      params: DispatchParams,
      success: CabriCodeAdminDispatch,
      error: GuardedErrors,
    }),
  )
  .middleware(CabriCodeAdminAuth)
  .add(
    HttpApiEndpoint.get("listRules", "/v1/admin/orgs/:orgId/dispatch-rules", {
      params: OrgParams,
      query: ScopeFilter,
      success: Schema.Struct({ rules: Schema.Array(CabriCodeDispatchRule) }),
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
    HttpApiEndpoint.get("listDispatches", "/v1/admin/orgs/:orgId/dispatches", {
      params: OrgParams,
      query: CabriCodeAdminDispatchQuery,
      success: CabriCodeAdminDispatchPage,
      error: Errors,
    })
      .annotate(CabriCodeAdminTokenAccess, "policies:read")
      .middleware(CabriCodeAdminReadAuth),
  );

export const CabriCodeAdminApi = HttpApi.make("CabriCodeAdminApi").add(
  OverviewGroup,
  OrganizationsGroup,
  TeamsGroup,
  UsersGroup,
  EnvironmentsGroup,
  GrantsGroup,
  AuditLogsGroup,
  AnalyticsGroup,
  BudgetsAdminGroup,
  SharedThreadSnapshotsGroup,
  SsoProvidersGroup,
  IssueConfigGroup,
  IssueDispatchAdminGroup,
  OrgPolicyGroup,
  McpCatalogGroup,
  OrgThemesGroup,
  OrgSkillsAdminGroup,
  WebhooksGroup,
  AdminTokensGroup,
  ScimTokensGroup,
  InstanceKeysGroup,
  HandoffsAdminGroup,
  SandboxesAdminGroup,
);
export type CabriCodeAdminApi = typeof CabriCodeAdminApi;
