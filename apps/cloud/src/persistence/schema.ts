import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeAdminTokenScope,
  CabriCodeDispatchTriggerType,
  CabriCodeEnvironmentOwnershipMode,
  CabriCodeGrantSubject,
  CabriCodeOrgMcpServerConfig,
  CabriCodeOrgMcpServerPolicyMode,
  CabriCodeOrgPolicyKeyStatus,
  CabriCodeOrgSettings,
  CabriCodeSsoDefaultRole,
  CabriCodeSsoMappedRole,
  CabriCodeSsoProviderKind,
  CabriCodeTeamRole,
  CabriCodeWebhookDeliveryStatus,
  CabriCodeWorkflowStateKind,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeAccountProviderKind,
  CabriCodeAppearanceMode,
  CabriCodeBudgetScopeType,
  CabriCodeChatOpsProvider,
  CabriCodeDispatchStatus,
  CabriCodeDispatchTriggerSource,
  CabriCodeHandoffStatus,
  CabriCodeIssueDetail,
  CabriCodeIssueScopeKey,
  CabriCodeOrgSkillKind,
  CabriCodeSandboxDriver,
  CabriCodeSandboxStatus,
  CabriCodeSharedThreadContent,
  CabriCodeSharedThreadVisibility,
} from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodeGrantAccessLevel } from "@t3tools/contracts/cabricodeEnvironment";
import type {
  IssueEventKind,
  IssueReactionContent,
  IssueState,
  IssueStateCategory,
  ThreadIssueLinkSource,
} from "@t3tools/contracts/issue";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type {
  RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayManagedEndpointOrigin,
  RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { organization, user } from "./auth-schema.ts";

// Milliseconds, so a cursor built from a JavaScript date names exactly one stored instant.
const instant = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
const createdAt = () => instant("created_at").notNull().defaultNow();
const updatedAt = () => instant("updated_at").notNull().defaultNow();
const id = () => uuid("id").primaryKey().defaultRandom();
const orgId = () =>
  text("org_id")
    .notNull()
    .references(() => organization.id);

// Relay and tunnels

/** One row per linking; unlinking revokes the row and keeps it for the audit trail. */
export const environmentLinks = pgTable(
  "cabricode_environment_links",
  {
    id: id(),
    orgId: orgId(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    environmentId: text("environment_id").notNull(),
    environmentLabel: text("environment_label").notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointKey: text("endpoint_key").notNull(),
    providerKind: text("provider_kind").notNull().$type<RelayManagedEndpointProviderKind>(),
    httpBaseUrl: text("http_base_url").notNull(),
    wsBaseUrl: text("ws_base_url").notNull(),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull(),
    /** An org's machine gets another owner when its owner goes; a personal one ends with them. */
    ownershipMode: text("ownership_mode")
      .notNull()
      .default("personal")
      .$type<CabriCodeEnvironmentOwnershipMode>(),
    /**
     * Whom the machine itself knows as its owner, once that is no longer `ownerUserId`. It only
     * names the `sub` that the machine accepts and opens nothing here. Not a foreign key: the
     * machine keeps that id after the account is gone.
     */
    hostSubjectUserId: text("host_subject_user_id"),
    // What the machine last said about itself. All null until it has.
    serverVersion: text("server_version"),
    osPlatform: text("os_platform"),
    hostname: text("hostname"),
    policyFingerprint: text("policy_fingerprint"),
    policyOrganization: text("policy_organization"),
    activeProviders: jsonb("active_providers_json").$type<ReadonlyArray<string>>(),
    lastHeartbeatAt: instant("last_heartbeat_at"),
    revokedAt: instant("revoked_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_environment_links_active")
      .on(table.ownerUserId, table.environmentId)
      .where(sql`${table.revokedAt} is null`),
    index("cabricode_environment_links_endpoint").on(table.endpointKey),
    index("cabricode_environment_links_environment").on(table.environmentId),
    index("cabricode_environment_links_org").on(table.orgId),
    check(
      "cabricode_environment_links_ownership_mode",
      sql`${table.ownershipMode} in ('personal', 'org')`,
    ),
  ],
);

/** The row outlives a release, so `generation` never repeats for a hostname. */
export const tunnelAllocations = pgTable("cabricode_tunnel_allocations", {
  endpointKey: text("endpoint_key").primaryKey(),
  orgId: orgId(),
  environmentId: text("environment_id").notNull(),
  hostname: text("hostname").notNull().unique(),
  tunnelId: uuid("tunnel_id").notNull().defaultRandom(),
  generation: integer("generation").notNull(),
  connectorTokenHash: text("connector_token_hash").notNull(),
  origin: jsonb("origin_json").notNull().$type<RelayManagedEndpointOrigin>(),
  lastConnectedAt: instant("last_connected_at"),
  releasedAt: instant("released_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const environmentCredentials = pgTable(
  "cabricode_environment_credentials",
  {
    id: id(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => environmentLinks.id, { onDelete: "cascade" }),
    credentialHash: text("credential_hash").notNull().unique(),
    revokedAt: instant("revoked_at"),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_environment_credentials_link").on(table.linkId)],
);

export const dpopProofs = pgTable(
  "cabricode_dpop_proofs",
  {
    thumbprint: text("thumbprint").notNull(),
    jti: text("jti").notNull(),
    iat: integer("iat").notNull(),
    expiresAt: instant("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.thumbprint, table.jti] }),
    index("cabricode_dpop_proofs_expires").on(table.expiresAt),
  ],
);

export const hostRequests = pgTable(
  "cabricode_host_requests",
  {
    requestId: text("request_id").primaryKey(),
    environmentId: text("environment_id").notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    hostKeyThumbprint: text("host_key_thumbprint").notNull(),
    addressDigest: text("address_digest").notNull(),
    networkDigest: text("network_digest").notNull(),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull(),
    reported: jsonb("reported_json").notNull().$type<RelayHostRequestReported>(),
    status: text("status").notNull().$type<RelayHostRequestStatus>(),
    approverUserId: text("approver_user_id").references(() => user.id, { onDelete: "cascade" }),
    /** How the approver had signed in, for the policy of the org that the machine joins later. */
    approverSignedInAt: instant("approver_signed_in_at"),
    approverAuthMethod: text("approver_auth_method"),
    createdAt: createdAt(),
    lastSeenAt: instant("last_seen_at").notNull(),
    expiresAt: instant("expires_at").notNull(),
    decidedAt: instant("decided_at"),
  },
  (table) => [
    index("cabricode_host_requests_address").on(table.addressDigest, table.createdAt),
    uniqueIndex("cabricode_host_requests_active_key")
      .on(table.environmentId, table.hostKeyThumbprint)
      .where(sql`${table.status} in ('pending', 'approved')`),
    index("cabricode_host_requests_expires").on(table.expiresAt),
  ],
);

/** The active key is the one that is not retired. A retired one is trusted until it is revoked. */
export const mintKeys = pgTable(
  "cabricode_mint_keys",
  {
    keyId: text("key_id").primaryKey(),
    publicKey: text("public_key").notNull(),
    /** Encrypted with `BETTER_AUTH_SECRET`. */
    privateKeyEncrypted: text("private_key_encrypted").notNull(),
    createdAt: createdAt(),
    retiredAt: instant("retired_at"),
    revokedAt: instant("revoked_at"),
  },
  (table) => [
    uniqueIndex("cabricode_mint_keys_active")
      .on(sql`(${table.retiredAt} is null)`)
      .where(sql`${table.retiredAt} is null`),
    check(
      "cabricode_mint_keys_revoked",
      sql`${table.revokedAt} is null or ${table.retiredAt} is not null`,
    ),
  ],
);

/**
 * What machines follow from the key they pinned to the keys of today: each names every trusted key
 * and is signed by one that the manifest before it named. Without one of them, machines that were
 * offline since could not catch up, so they are never deleted.
 */
export const mintKeyManifests = pgTable("cabricode_mint_key_manifests", {
  generation: integer("generation").primaryKey(),
  manifest: text("manifest").notNull(),
  createdAt: createdAt(),
});

/** What an org's managers decided. An org without a row has the defaults of `orgSettings.ts`. */
export const orgSettings = pgTable(
  "cabricode_org_settings",
  {
    orgId: text("org_id")
      .primaryKey()
      .references(() => organization.id, { onDelete: "cascade" }),
    allowPublicShareLinks: boolean("allow_public_share_links").notNull().default(true),
    /** Null is no limit, for this one and the next. */
    maxShareLinkDays:
      integer("max_share_link_days").$type<CabriCodeOrgSettings["maxShareLinkDays"]>(),
    defaultGrantMaxHours: integer("default_grant_max_hours"),
    allowMemberApiKeys: boolean("allow_member_api_keys").notNull().default(true),
    usageReportingEnabled: boolean("usage_reporting_enabled").notNull().default(false),
    mcpPolicyMode: text("mcp_policy_mode")
      .notNull()
      .default("unrestricted")
      .$type<CabriCodeOrgSettings["mcpPolicyMode"]>(),
    allowGuestLinks: boolean("allow_guest_links").notNull().default(true),
    /** Null is no limit of the org's, for this one and the next. */
    maxGuestLinksPerEnv: integer("max_guest_links_per_env"),
    maxGuestLinkHours: integer("max_guest_link_hours"),
    maxGuestPermission: text("max_guest_permission")
      .notNull()
      .default("prompt")
      .$type<CabriCodeOrgSettings["maxGuestPermission"]>(),
    /** Null is no default, and an empty string the stock theme. No foreign key: it may be built in. */
    defaultThemeId: text("default_theme_id"),
    defaultThemeSetAt: instant("default_theme_set_at"),
    themeLocked: boolean("theme_locked").notNull().default(false),
    defaultAppearance: text("default_appearance").$type<CabriCodeAppearanceMode>(),
    defaultAppearanceSetAt: instant("default_appearance_set_at"),
    defaultSidebarRowLayoutJson: text("default_sidebar_row_layout_json"),
    defaultSidebarRowLayoutSetAt: instant("default_sidebar_row_layout_set_at"),
    recommendedModelsJson: text("recommended_models_json").notNull().default("[]"),
    hiddenModelsJson: text("hidden_models_json").notNull().default("[]"),
    defaultProvider: text("default_provider"),
    defaultModel: text("default_model"),
    requireMfaForPasswordUsers: boolean("require_mfa_for_password_users").notNull().default(false),
    /** Null leaves sessions as long as the instance allows. */
    sessionMaxAgeDays: integer("session_max_age_days"),
    enforceSandboxOnlySharing: boolean("enforce_sandbox_only_sharing").notNull().default(false),
    updatedByUserId: text("updated_by_user_id").references(() => user.id, { onDelete: "set null" }),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "cabricode_org_settings_max_guest_links_per_env",
      sql`${table.maxGuestLinksPerEnv} is null or (${table.maxGuestLinksPerEnv} >= 1 and ${table.maxGuestLinksPerEnv} <= 100)`,
    ),
    check(
      "cabricode_org_settings_max_guest_link_hours",
      sql`${table.maxGuestLinkHours} is null or (${table.maxGuestLinkHours} >= 1 and ${table.maxGuestLinkHours} <= 720)`,
    ),
    check(
      "cabricode_org_settings_max_guest_permission",
      sql`${table.maxGuestPermission} in ('read', 'prompt')`,
    ),
    check(
      "cabricode_org_settings_session_max_age_days",
      sql`${table.sessionMaxAgeDays} is null or (${table.sessionMaxAgeDays} >= 1 and ${table.sessionMaxAgeDays} <= 90)`,
    ),
    check(
      "cabricode_org_settings_mcp_policy_mode",
      sql`${table.mcpPolicyMode} in ('unrestricted', 'allowlist')`,
    ),
    check(
      "cabricode_org_settings_default_appearance",
      sql`${table.defaultAppearance} is null or ${table.defaultAppearance} in ('light', 'dark', 'system')`,
    ),
    check(
      "cabricode_org_settings_theme_locked",
      sql`not ${table.themeLocked} or ${table.defaultThemeId} is not null`,
    ),
    check(
      "cabricode_org_settings_default_model",
      sql`${table.defaultModel} is null or ${table.defaultProvider} is not null`,
    ),
    check(
      "cabricode_org_settings_max_share_link_days",
      sql`${table.maxShareLinkDays} is null or ${table.maxShareLinkDays} in (1, 7, 30)`,
    ),
    check(
      "cabricode_org_settings_default_grant_max_hours",
      sql`${table.defaultGrantMaxHours} is null or (${table.defaultGrantMaxHours} >= 1 and ${table.defaultGrantMaxHours} <= 8760)`,
    ),
  ],
);

const counter = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

/**
 * What a person used of a model on one UTC day through one machine: counts alone, never what was
 * written. Each counter holds the day's total and only grows, so a repeated report changes nothing.
 */
export const usageRollups = pgTable(
  "cabricode_usage_rollups",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Not a foreign key: what was spent stays on record once the machine is unlinked. */
    environmentId: text("environment_id").notNull(),
    bucketDate: text("bucket_date").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    turnCount: integer("turn_count").notNull().default(0),
    inputTokens: counter("input_tokens"),
    outputTokens: counter("output_tokens"),
    cacheReadTokens: counter("cache_read_tokens"),
    cacheWriteTokens: counter("cache_write_tokens"),
    estimatedCostUsdMicros: counter("estimated_cost_usd_micros"),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.orgId,
        table.userId,
        table.environmentId,
        table.bucketDate,
        table.provider,
        table.model,
      ],
    }),
    index("cabricode_usage_rollups_org_date").on(table.orgId, table.bucketDate),
    // For deleting an account, which takes its rows along.
    index("cabricode_usage_rollups_user").on(table.userId),
    check(
      "cabricode_usage_rollups_bucket_date",
      sql`${table.bucketDate} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
    ),
    check("cabricode_usage_rollups_turn_count", sql`${table.turnCount} >= 0`),
    check("cabricode_usage_rollups_input_tokens", sql`${table.inputTokens} >= 0`),
    check("cabricode_usage_rollups_output_tokens", sql`${table.outputTokens} >= 0`),
    check("cabricode_usage_rollups_cache_read_tokens", sql`${table.cacheReadTokens} >= 0`),
    check("cabricode_usage_rollups_cache_write_tokens", sql`${table.cacheWriteTokens} >= 0`),
    check("cabricode_usage_rollups_estimated_cost", sql`${table.estimatedCostUsdMicros} >= 0`),
  ],
);

/** At most one row per org: publishing again replaces it. */
export const orgPolicies = pgTable("cabricode_org_policies", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  document: jsonb("document_json").notNull().$type<ManagedPolicyDocument>(),
  fingerprint: text("fingerprint").notNull(),
  version: integer("version").notNull().default(1),
  updatedByUserId: text("updated_by_user_id").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Ed25519 keys that sign an org's policy. Revoked ones stay, so the list explains itself. */
export const orgPolicyKeys = pgTable(
  "cabricode_org_policy_keys",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    publicKeyPem: text("public_key_pem").notNull(),
    privateKeyEncrypted: text("private_key_encrypted").notNull(),
    status: text("status").notNull().$type<CabriCodeOrgPolicyKeyStatus>(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    retiredAt: instant("retired_at"),
    revokedAt: instant("revoked_at"),
  },
  (table) => [
    index("cabricode_org_policy_keys_org").on(table.orgId, table.createdAt),
    uniqueIndex("cabricode_org_policy_keys_active")
      .on(table.orgId)
      .where(sql`${table.status} = 'active'`),
    check(
      "cabricode_org_policy_keys_status",
      sql`${table.status} in ('active', 'retiring', 'revoked')`,
    ),
  ],
);

/** What an org's policy says about MCP servers, once it is published from here. */
export const orgMcpServers = pgTable(
  "cabricode_org_mcp_servers",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    transport: text("transport").notNull().$type<CabriCodeOrgMcpServerConfig["transport"]>(),
    /** `CabriCodeOrgMcpServerConfig` without its `transport`. */
    configJson: jsonb("config_json").notNull(),
    policyMode: text("policy_mode")
      .notNull()
      .default("approved")
      .$type<CabriCodeOrgMcpServerPolicyMode>(),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_org_mcp_servers_org_name_uidx").on(table.orgId, table.name),
    check("cabricode_org_mcp_servers_transport", sql`${table.transport} in ('stdio', 'http')`),
    check(
      "cabricode_org_mcp_servers_policy_mode",
      sql`${table.policyMode} in ('approved', 'required', 'blocked')`,
    ),
  ],
);

/** The themes an org made for its members. Which one is the default is in `orgSettings`. */
export const orgThemes = pgTable(
  "cabricode_org_themes",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    themeId: text("theme_id").notNull(),
    label: text("label").notNull(),
    /** A `ThemeDefinition` as `parseOrgTheme` returns it. */
    definitionJson: text("definition_json").notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_org_themes_org_theme_uidx").on(table.orgId, table.themeId),
    check(
      "cabricode_org_themes_theme_id",
      sql`${table.themeId} ~ '^[a-z0-9][a-z0-9-]{0,62}$' and ${table.themeId} not in ('light', 'dark', 'system', 'ocean', 'grove', 'ember', 'iris', 'stock', 'default')`,
    ),
  ],
);

export const teams = pgTable(
  "cabricode_teams",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("cabricode_teams_org_slug_uidx").on(table.orgId, table.slug)],
);

/** Members of the team's org alone: leaving the org ends these rows too. */
export const teamMembers = pgTable(
  "cabricode_team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member").$type<CabriCodeTeamRole>(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userId] }),
    index("cabricode_team_members_user").on(table.userId),
    check("cabricode_team_members_role", sql`${table.role} in ('lead', 'member')`),
  ],
);

/** What an org, a team or a person may spend in a UTC month before someone hears of it. */
export const orgBudgets = pgTable(
  "cabricode_org_budgets",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    scopeType: text("scope_type").notNull().$type<CabriCodeBudgetScopeType>(),
    /** A team's or a user's id, so no foreign key. Null for the whole org. */
    scopeId: text("scope_id"),
    monthlyUsdLimitMicros: bigint("monthly_usd_limit_micros", { mode: "number" }),
    monthlyTokenLimit: bigint("monthly_token_limit", { mode: "number" }),
    warnAtPercent: integer("warn_at_percent").notNull().default(80),
    /** Shows a banner in the apps. Nothing is ever refused. */
    softWallEnabled: boolean("soft_wall_enabled").notNull().default(true),
    /** `YYYY-MM` of the last alert of each kind, which goes out once a month. */
    lastWarnMonth: text("last_warn_month"),
    lastExceededMonth: text("last_exceeded_month"),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_org_budgets_scope_uidx").on(
      table.orgId,
      table.scopeType,
      sql`coalesce(${table.scopeId}, '')`,
    ),
    check("cabricode_org_budgets_name", sql`char_length(${table.name}) between 1 and 120`),
    check(
      "cabricode_org_budgets_scope",
      sql`(${table.scopeType} = 'org' and ${table.scopeId} is null) or (${table.scopeType} in ('team', 'user') and ${table.scopeId} is not null)`,
    ),
    check("cabricode_org_budgets_usd_limit", sql`${table.monthlyUsdLimitMicros} > 0`),
    check("cabricode_org_budgets_token_limit", sql`${table.monthlyTokenLimit} > 0`),
    check(
      "cabricode_org_budgets_any_limit",
      sql`${table.monthlyUsdLimitMicros} is not null or ${table.monthlyTokenLimit} is not null`,
    ),
    check("cabricode_org_budgets_warn_at", sql`${table.warnAtPercent} between 1 and 99`),
  ],
);

/** The skills, prompts and agent profiles that an org shares with its people and machines. */
export const orgSkills = pgTable(
  "cabricode_org_skills",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Null for the whole org. Never `set null`: a team's skills must not outlive it as the org's. */
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: text("kind").notNull().$type<CabriCodeOrgSkillKind>(),
    content: text("content").notNull(),
    /** `CabriCodeOrgSkillModelPolicy` as JSON. */
    modelPolicyJson: text("model_policy_json"),
    version: integer("version").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    updatedByUserId: text("updated_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_org_skills_org_slug_uidx").on(table.orgId, table.slug),
    index("cabricode_org_skills_team").on(table.teamId),
    check("cabricode_org_skills_kind", sql`${table.kind} in ('skill', 'prompt', 'agent_profile')`),
    check("cabricode_org_skills_slug", sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`),
    check("cabricode_org_skills_content", sql`octet_length(${table.content}) <= 131072`),
  ],
);

/** Who else in the org may reach an environment. Revoked rows stay for the audit trail. */
export const environmentGrants = pgTable(
  "cabricode_environment_grants",
  {
    id: id(),
    orgId: orgId(),
    environmentId: text("environment_id").notNull(),
    subjectType: text("subject_type").notNull().$type<CabriCodeGrantSubject["subjectType"]>(),
    /** A user id, the name of an org role, or a team's id. */
    subjectId: text("subject_id").notNull(),
    accessLevel: text("access_level").notNull().$type<CabriCodeGrantAccessLevel>(),
    grantedByUserId: text("granted_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /** Null holds until it is revoked. One that has passed counts no more, swept or not. */
    expiresAt: instant("expires_at"),
    revokedAt: instant("revoked_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("cabricode_environment_grants_active")
      .on(table.orgId, table.environmentId, table.subjectType, table.subjectId)
      .where(sql`${table.revokedAt} is null`),
    index("cabricode_environment_grants_environment").on(table.orgId, table.environmentId),
    index("cabricode_environment_grants_subject").on(
      table.orgId,
      table.subjectType,
      table.subjectId,
    ),
  ],
);

/**
 * Whose sessions a machine still has to end, because it was offline or did not confirm. Kept here
 * so that a restart of the cloud cannot forget one.
 */
export const pendingActorRevocations = pgTable(
  "cabricode_pending_actor_revocations",
  {
    endpointKey: text("endpoint_key").notNull(),
    /** A user id, or what `Tunnel.ts` calls every grantee. */
    actor: text("actor").notNull(),
    orgId: orgId(),
    environmentId: text("environment_id").notNull(),
    // Not a foreign key: deleting that account must not drop what is still owed to the machine.
    ownerUserId: text("owner_user_id").notNull(),
    /** New each time it is queued again, so a late answer cannot settle a newer request. */
    requestId: uuid("request_id").notNull().defaultRandom(),
    reason: text("reason").notNull(),
    queuedAt: instant("queued_at").notNull().defaultNow(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastError: text("last_error"),
  },
  (table) => [
    primaryKey({ columns: [table.endpointKey, table.actor] }),
    index("cabricode_pending_actor_revocations_queued").on(table.queuedAt),
  ],
);

// Sign-in

/** The instance's own, so they carry no org. */
export const ssoProviders = pgTable(
  "cabricode_sso_providers",
  {
    providerId: text("provider_id").primaryKey(),
    kind: text("kind").notNull().default("oidc").$type<CabriCodeSsoProviderKind>(),
    displayName: text("display_name").notNull(),
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    /** Encrypted with `BETTER_AUTH_SECRET`. */
    clientSecretEncrypted: text("client_secret_encrypted").notNull(),
    scopes: jsonb("scopes").notNull().$type<ReadonlyArray<string>>(),
    domains: jsonb("domains").notNull().$type<ReadonlyArray<string>>(),
    trustEmailClaim: boolean("trust_email_claim").notNull().default(false),
    autoProvisionOrgId: text("auto_provision_org_id").references(() => organization.id, {
      onDelete: "set null",
    }),
    defaultRole: text("default_role").notNull().default("member").$type<CabriCodeSsoDefaultRole>(),
    enabled: boolean("enabled").notNull().default(false),
    /** Refuses passwords for its domains, except those of superadmins. */
    enforceSso: boolean("enforce_sso").notNull().default(false),
    groupClaim: text("group_claim").notNull().default("groups"),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("cabricode_sso_providers_kind", sql`${table.kind} = 'oidc'`),
    check("cabricode_sso_providers_role", sql`${table.defaultRole} in ('admin', 'member')`),
    // Without a domain, every address the provider knows could sign in.
    check("cabricode_sso_providers_domains", sql`jsonb_array_length(${table.domains}) > 0`),
  ],
);

/** What a group of the provider makes someone in an org. Never its owner. */
export const ssoGroupMappings = pgTable(
  "cabricode_sso_group_mappings",
  {
    id: id(),
    providerId: text("provider_id")
      .notNull()
      .references(() => ssoProviders.providerId, { onDelete: "cascade" }),
    groupName: text("group_name").notNull(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    role: text("role").notNull().$type<CabriCodeSsoMappedRole>(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("cabricode_sso_group_mappings_once").on(
      table.providerId,
      table.groupName,
      table.orgId,
    ),
    check("cabricode_sso_group_mappings_role", sql`${table.role} in ('admin', 'member', 'viewer')`),
  ],
);

/** Browsers post answers of these to the cloud, signed with the certificate pinned here. */
export const samlProviders = pgTable(
  "cabricode_saml_providers",
  {
    providerId: text("provider_id").primaryKey(),
    displayName: text("display_name").notNull(),
    /** Of the identity provider. */
    entityId: text("entity_id").notNull(),
    ssoUrl: text("sso_url").notNull(),
    certificatePem: text("certificate_pem").notNull(),
    domains: jsonb("domains").notNull().$type<ReadonlyArray<string>>(),
    groupAttribute: text("group_attribute"),
    autoProvisionOrgId: text("auto_provision_org_id").references(() => organization.id, {
      onDelete: "set null",
    }),
    defaultRole: text("default_role").notNull().default("member").$type<CabriCodeSsoMappedRole>(),
    /** Refuses passwords for its domains, except those of superadmins. */
    enforceSso: boolean("enforce_sso").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("cabricode_saml_providers_id", sql`${table.providerId} ~ '^[a-z0-9][a-z0-9-]{1,47}$'`),
    check(
      "cabricode_saml_providers_role",
      sql`${table.defaultRole} in ('admin', 'member', 'viewer')`,
    ),
    check("cabricode_saml_providers_domains", sql`jsonb_array_length(${table.domains}) > 0`),
  ],
);

export const samlGroupMappings = pgTable(
  "cabricode_saml_group_mappings",
  {
    id: id(),
    providerId: text("provider_id")
      .notNull()
      .references(() => samlProviders.providerId, { onDelete: "cascade" }),
    groupName: text("group_name").notNull(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    role: text("role").notNull().$type<CabriCodeSsoMappedRole>(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("cabricode_saml_group_mappings_once").on(
      table.providerId,
      table.groupName,
      table.orgId,
    ),
    check(
      "cabricode_saml_group_mappings_role",
      sql`${table.role} in ('admin', 'member', 'viewer')`,
    ),
  ],
);

/** Assertions already used, until they would be refused for their age anyway. */
export const samlAssertions = pgTable(
  "cabricode_saml_assertions",
  {
    /** A hash of the provider's id and the assertion's: two providers may pick the same one. */
    assertionId: text("assertion_id").primaryKey(),
    providerId: text("provider_id")
      .notNull()
      .references(() => samlProviders.providerId, { onDelete: "cascade" }),
    expiresAt: instant("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_saml_assertions_expires").on(table.expiresAt)],
);

/** The authenticator app of someone who signs in with a password. */
export const userMfa = pgTable("cabricode_user_mfa", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Encrypted with `BETTER_AUTH_SECRET`. */
  secretEncrypted: text("secret_encrypted").notNull(),
  /** False from the setup until a first code proves that the app has the secret. */
  enabled: boolean("enabled").notNull().default(false),
  /** The time step of the last code taken. That code and older ones no longer work. */
  lastUsedStep: bigint("last_used_step", { mode: "number" }),
  verifiedAt: instant("verified_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const userMfaBackupCodes = pgTable(
  "cabricode_user_mfa_backup_codes",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: instant("used_at"),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_user_mfa_backup_codes_user").on(table.userId, table.usedAt)],
);

/** A sign-in whose password was right and that still needs a code. */
export const mfaChallenges = pgTable(
  "cabricode_mfa_challenges",
  {
    /** The hash of the token that the browser holds. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull().$type<"sign_in">(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: instant("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("cabricode_mfa_challenges_user").on(table.userId),
    index("cabricode_mfa_challenges_expires").on(table.expiresAt),
    check("cabricode_mfa_challenges_purpose", sql`${table.purpose} = 'sign_in'`),
  ],
);

/** Keys of AI providers that people keep for the sandboxes they launch. */
export const accountProviderCredentials = pgTable(
  "cabricode_account_provider_credentials",
  {
    /** Made before the row, because the secret is encrypted for it. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().$type<CabriCodeAccountProviderKind>(),
    label: text("label").notNull(),
    envVarName: text("env_var_name").notNull(),
    /** Encrypted with `BETTER_AUTH_SECRET`. */
    secretEncrypted: text("secret_encrypted").notNull(),
    secretHint: text("secret_hint").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_account_provider_credentials_env").on(table.userId, table.envVarName),
    check(
      "cabricode_account_provider_credentials_provider",
      sql`${table.provider} in ('anthropic', 'openai', 'google', 'openrouter', 'custom')`,
    ),
    check(
      "cabricode_account_provider_credentials_label",
      sql`char_length(${table.label}) between 1 and 80`,
    ),
    check(
      "cabricode_account_provider_credentials_env_form",
      sql`${table.envVarName} ~ '^[A-Z][A-Z0-9_]{1,63}$'`,
    ),
    check(
      "cabricode_account_provider_credentials_hint",
      sql`char_length(${table.secretHint}) between 1 and 5`,
    ),
  ],
);

/** For every limit, those of Better Auth too. It leaves its own `rate_limit` table unused. */
export const rateLimits = pgTable(
  "cabricode_rate_limits",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull(),
    resetsAt: instant("resets_at").notNull(),
  },
  (table) => [index("cabricode_rate_limits_resets").on(table.resetsAt)],
);

// Issues

/** `kind` decides `category` and `closeReason`, which issues and their clients keep. */
export type WorkflowState = IssueState & { readonly kind: CabriCodeWorkflowStateKind };

export const DEFAULT_WORKFLOW_STATES: ReadonlyArray<WorkflowState> = [
  { kind: "backlog", category: "open", name: "Backlog" },
  { kind: "unstarted", category: "open", name: "Todo" },
  { kind: "started", category: "open", name: "In Progress" },
  { kind: "started", category: "open", name: "In Review" },
  { kind: "completed", category: "closed", name: "Done", closeReason: "completed" },
  { kind: "canceled", category: "closed", name: "Canceled", closeReason: "canceled" },
];

export const issueScopes = pgTable(
  "cabricode_issue_scopes",
  {
    id: id(),
    orgId: orgId(),
    key: text("key").notNull().unique().$type<CabriCodeIssueScopeKey>(),
    name: text("name").notNull(),
    workflowStates: jsonb("workflow_states_json")
      .notNull()
      .$type<ReadonlyArray<WorkflowState>>()
      .default([...DEFAULT_WORKFLOW_STATES]),
    nextIssueNumber: integer("next_issue_number").notNull().default(1),
    archivedAt: instant("archived_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("cabricode_issue_scopes_org").on(table.orgId),
    // Lets a repo binding prove with a foreign key that its scope is in its own org.
    unique("cabricode_issue_scopes_org_id").on(table.orgId, table.id),
  ],
);

export const issueRepoBindings = pgTable(
  "cabricode_issue_repo_bindings",
  {
    orgId: text("org_id").notNull(),
    canonicalRepoKey: text("canonical_repo_key").notNull(),
    scopeId: uuid("scope_id").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.canonicalRepoKey] }),
    foreignKey({
      name: "cabricode_issue_repo_bindings_scope",
      columns: [table.orgId, table.scopeId],
      foreignColumns: [issueScopes.orgId, issueScopes.id],
    }).onDelete("cascade"),
  ],
);

export const issues = pgTable(
  "cabricode_issues",
  {
    id: id(),
    orgId: orgId(),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => issueScopes.id),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    stateName: text("state_name").notNull(),
    stateCategory: text("state_category").notNull().$type<IssueStateCategory>(),
    closeReason: text("close_reason"),
    authorUserId: text("author_user_id").references(() => user.id, { onDelete: "set null" }),
    externalLinks: jsonb("external_links_json")
      .notNull()
      .$type<CabriCodeIssueDetail["externalLinks"]>()
      .default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    closedAt: instant("closed_at"),
    archivedAt: instant("archived_at"),
  },
  (table) => [
    unique("cabricode_issues_number").on(table.scopeId, table.number),
    index("cabricode_issues_updated").on(table.scopeId, table.updatedAt, table.number),
    index("cabricode_issues_created").on(table.scopeId, table.createdAt, table.number),
  ],
);

const issueId = () =>
  uuid("issue_id")
    .notNull()
    .references(() => issues.id, { onDelete: "cascade" });

export const issueLabels = pgTable(
  "cabricode_issue_labels",
  {
    id: id(),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => issueScopes.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("cabricode_issue_labels_name").on(table.scopeId, sql`lower(${table.name})`),
  ],
);

export const issueTemplates = pgTable(
  "cabricode_issue_templates",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    scopeId: uuid("scope_id")
      .notNull()
      .references(() => issueScopes.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    titlePrefix: text("title_prefix"),
    body: text("body").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_issue_templates_name").on(table.scopeId, sql`lower(${table.name})`),
  ],
);

/** Nothing here keeps a label in its template's scope: whoever writes one checks that. */
export const issueTemplateLabels = pgTable(
  "cabricode_issue_template_labels",
  {
    templateId: text("template_id")
      .notNull()
      .references(() => issueTemplates.id, { onDelete: "cascade" }),
    labelId: uuid("label_id")
      .notNull()
      .references(() => issueLabels.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.templateId, table.labelId] }),
    index("cabricode_issue_template_labels_label").on(table.labelId),
  ],
);

export const issueLabelAssignments = pgTable(
  "cabricode_issue_label_assignments",
  {
    issueId: issueId(),
    labelId: uuid("label_id")
      .notNull()
      .references(() => issueLabels.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.labelId] }),
    index("cabricode_issue_label_assignments_label").on(table.labelId),
  ],
);

export const issueAssignees = pgTable(
  "cabricode_issue_assignees",
  {
    issueId: issueId(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.userId] }),
    index("cabricode_issue_assignees_user").on(table.userId),
  ],
);

export const issueComments = pgTable(
  "cabricode_issue_comments",
  {
    id: id(),
    issueId: issueId(),
    authorUserId: text("author_user_id").references(() => user.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("cabricode_issue_comments_page").on(table.issueId, table.createdAt, table.id)],
);

export const issueEvents = pgTable(
  "cabricode_issue_events",
  {
    id: id(),
    issueId: issueId(),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    kind: text("kind").notNull().$type<IssueEventKind>(),
    detail: text("detail"),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_issue_events_issue").on(table.issueId, table.createdAt)],
);

export const issueReactions = pgTable(
  "cabricode_issue_reactions",
  {
    id: id(),
    issueId: issueId(),
    /** Null for a reaction to the issue itself. */
    commentId: uuid("comment_id").references(() => issueComments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    content: text("content").notNull().$type<IssueReactionContent>(),
    createdAt: createdAt(),
  },
  (table) => [
    unique("cabricode_issue_reactions_once")
      .on(table.issueId, table.commentId, table.userId, table.content)
      .nullsNotDistinct(),
  ],
);

export const issueThreadLinks = pgTable(
  "cabricode_issue_thread_links",
  {
    issueId: issueId(),
    orgId: orgId(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    threadId: text("thread_id").notNull().$type<ThreadId>(),
    canonicalRepoKey: text("canonical_repo_key"),
    source: text("source").notNull().$type<ThreadIssueLinkSource>(),
    linkedByUserId: text("linked_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.environmentId, table.threadId] }),
    index("cabricode_issue_thread_links_environment").on(table.orgId, table.environmentId),
  ],
);

// Shared conversations

/** The row outlives its content, which revoking and expiry delete, so both stay auditable. */
export const sharedThreadSnapshots = pgTable(
  "cabricode_shared_thread_snapshots",
  {
    id: id(),
    orgId: orgId(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    threadId: text("thread_id").notNull().$type<ThreadId>(),
    title: text("title").notNull(),
    projectTitle: text("project_title").notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    visibility: text("visibility").notNull().$type<CabriCodeSharedThreadVisibility>(),
    /** The link's secret itself is never stored. */
    shareTokenHash: text("share_token_hash"),
    snapshot: jsonb("snapshot_json").$type<CabriCodeSharedThreadContent>(),
    revokedAt: instant("revoked_at"),
    expiresAt: instant("expires_at"),
    createdAt: createdAt(),
  },
  (table) => [
    index("cabricode_shared_thread_snapshots_org").on(table.orgId, table.createdAt, table.id),
    // Finds the expired ones whose content is still there.
    index("cabricode_shared_thread_snapshots_expires")
      .on(table.expiresAt)
      .where(sql`${table.snapshot} is not null`),
    check(
      "cabricode_shared_thread_snapshots_visibility",
      sql`(${table.visibility} = 'org' and ${table.shareTokenHash} is null) or (${table.visibility} = 'link' and ${table.shareTokenHash} is not null and ${table.expiresAt} is not null)`,
    ),
  ],
);

/** Someone asks a member or a team of the org to look at a conversation. */
export const threadHandoffs = pgTable(
  "cabricode_thread_handoffs",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Not foreign keys: conversations live on the machine, which may be unlinked. */
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    threadId: text("thread_id").notNull().$type<ThreadId>(),
    title: text("title").notNull(),
    note: text("note").notNull().default(""),
    fromUserId: text("from_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    toUserId: text("to_user_id").references(() => user.id, { onDelete: "cascade" }),
    toTeamId: uuid("to_team_id").references(() => teams.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("open").$type<CabriCodeHandoffStatus>(),
    resolvedByUserId: text("resolved_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    resolvedAt: instant("resolved_at"),
  },
  (table) => [
    index("cabricode_thread_handoffs_to_user").on(table.orgId, table.toUserId, table.status),
    index("cabricode_thread_handoffs_to_team").on(table.orgId, table.toTeamId, table.status),
    index("cabricode_thread_handoffs_from_user").on(table.orgId, table.fromUserId, table.createdAt),
    check(
      "cabricode_thread_handoffs_recipient",
      sql`num_nonnulls(${table.toUserId}, ${table.toTeamId}) = 1`,
    ),
    check(
      "cabricode_thread_handoffs_status",
      sql`${table.status} in ('open', 'acknowledged', 'resolved')`,
    ),
    check(
      "cabricode_thread_handoffs_environment_id",
      sql`length(${table.environmentId}) between 1 and 191 and ${table.environmentId} !~ '[\\u0001-\\u001f\\u007f-\\u009f]'`,
    ),
    check(
      "cabricode_thread_handoffs_thread_id",
      sql`length(${table.threadId}) between 1 and 191 and ${table.threadId} !~ '[\\u0001-\\u001f\\u007f-\\u009f]'`,
    ),
    check("cabricode_thread_handoffs_title", sql`length(${table.title}) between 1 and 200`),
    check("cabricode_thread_handoffs_note", sql`length(${table.note}) <= 1000`),
  ],
);

/** Append-only. Ids are not foreign keys, so an entry outlives what it describes. */
export const auditLogs = pgTable(
  "cabricode_audit_logs",
  {
    id: id(),
    orgId: text("org_id"),
    actorUserId: text("actor_user_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    metadata: jsonb("metadata_json").notNull().$type<Readonly<Record<string, unknown>>>(),
    createdAt: createdAt(),
  },
  (table) => [
    index("cabricode_audit_logs_org").on(table.orgId, table.createdAt),
    // Pages through every org's entries, and finds the expired ones.
    index("cabricode_audit_logs_created").on(table.createdAt, table.id),
  ],
);

// Webhooks and compliance tokens

/** Null is the whole instance, which only a superadmin sets up. */
const orgOrInstance = () =>
  text("org_id").references(() => organization.id, { onDelete: "cascade" });
const createdByUserId = () =>
  text("created_by_user_id").references(() => user.id, { onDelete: "set null" });

export const webhooks = pgTable(
  "cabricode_webhooks",
  {
    id: id(),
    orgId: orgOrInstance(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    events: jsonb("events_json").notNull().$type<ReadonlyArray<string>>(),
    enabled: boolean("enabled").notNull().default(true),
    /** Since the last attempt that worked. */
    failureCount: integer("failure_count").notNull().default(0),
    lastDeliveredAt: instant("last_delivered_at"),
    lastError: text("last_error"),
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("cabricode_webhooks_org").on(table.orgId)],
);

export const webhookDeliveries = pgTable(
  "cabricode_webhook_deliveries",
  {
    id: id(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    auditLogId: uuid("audit_log_id").references(() => auditLogs.id, { onDelete: "set null" }),
    eventAction: text("event_action").notNull(),
    payload: jsonb("payload_json").notNull().$type<Readonly<Record<string, unknown>>>(),
    status: text("status").notNull().$type<CabriCodeWebhookDeliveryStatus>(),
    attemptCount: integer("attempt_count").notNull().default(0),
    responseStatus: integer("response_status"),
    lastError: text("last_error"),
    nextAttemptAt: instant("next_attempt_at").notNull().defaultNow(),
    deliveredAt: instant("delivered_at"),
    createdAt: createdAt(),
  },
  (table) => [
    index("cabricode_webhook_deliveries_webhook").on(table.webhookId, table.createdAt),
    index("cabricode_webhook_deliveries_due").on(table.status, table.nextAttemptAt),
    // Pruning the audit log looks up the deliveries of each entry it deletes.
    index("cabricode_webhook_deliveries_audit_log").on(table.auditLogId),
    check(
      "cabricode_webhook_deliveries_status",
      sql`${table.status} in ('pending', 'delivered', 'failed')`,
    ),
  ],
);

export const adminTokens = pgTable(
  "cabricode_admin_tokens",
  {
    id: id(),
    orgId: orgOrInstance(),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    /** The token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    scopes: jsonb("scopes_json").notNull().$type<ReadonlyArray<CabriCodeAdminTokenScope>>(),
    expiresAt: instant("expires_at"),
    lastUsedAt: instant("last_used_at"),
    revokedAt: instant("revoked_at"),
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_admin_tokens_org").on(table.orgId)],
);

// SCIM provisioning

export const scimTokens = pgTable(
  "cabricode_scim_tokens",
  {
    id: id(),
    orgId: orgOrInstance(),
    name: text("name").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    /** The token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    lastUsedAt: instant("last_used_at"),
    revokedAt: instant("revoked_at"),
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
  },
  (table) => [index("cabricode_scim_tokens_org").on(table.orgId)],
);

export const scimIdentities = pgTable(
  "cabricode_scim_identities",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    /** What the directory calls the person. */
    externalId: text("external_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("cabricode_scim_identities_external").on(table.externalId)],
);

/**
 * Whom an org's directory deactivated. They are no members any more, so this is all that lets the
 * directory still see them and bring them back.
 */
export const scimDeactivations = pgTable(
  "cabricode_scim_deactivations",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.userId] }),
    index("cabricode_scim_deactivations_user").on(table.userId),
  ],
);

export const scimGroups = pgTable(
  "cabricode_scim_groups",
  {
    id: id(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    externalId: text("external_id"),
    displayName: text("display_name").notNull(),
    mappedRole: text("mapped_role").notNull().default("member").$type<CabriCodeSsoMappedRole>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_scim_groups_name").on(table.orgId, table.displayName),
    check("cabricode_scim_groups_role", sql`${table.mappedRole} in ('admin', 'member', 'viewer')`),
  ],
);

export const scimGroupMembers = pgTable(
  "cabricode_scim_group_members",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => scimGroups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.userId] }),
    index("cabricode_scim_group_members_user").on(table.userId),
  ],
);

// Sandboxes

export const sandboxTemplates = pgTable(
  "cabricode_sandbox_templates",
  {
    /** Made before the row, because the secret is encrypted for it. */
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    driver: text("driver").notNull().$type<CabriCodeSandboxDriver>(),
    provisionerUrl: text("provisioner_url").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    /** A `CabriCodeSandboxConfig` as JSON. */
    configJson: text("config_json").notNull(),
    maxConcurrentPerUser: integer("max_concurrent_per_user").notNull().default(2),
    maxConcurrentPerOrg: integer("max_concurrent_per_org").notNull().default(10),
    defaultGrantAccessLevel: text("default_grant_access_level")
      .notNull()
      .default("operate")
      .$type<CabriCodeGrantAccessLevel>(),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("cabricode_sandbox_templates_slug").on(table.orgId, table.slug),
    check("cabricode_sandbox_templates_name", sql`char_length(${table.name}) between 1 and 120`),
    check(
      "cabricode_sandbox_templates_slug_form",
      sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`,
    ),
    check("cabricode_sandbox_templates_description", sql`char_length(${table.description}) <= 500`),
    check("cabricode_sandbox_templates_driver", sql`${table.driver} in ('webhook')`),
    check(
      "cabricode_sandbox_templates_per_user",
      sql`${table.maxConcurrentPerUser} between 1 and 20`,
    ),
    check(
      "cabricode_sandbox_templates_per_org",
      sql`${table.maxConcurrentPerOrg} between 1 and 500`,
    ),
    check(
      "cabricode_sandbox_templates_access",
      sql`${table.defaultGrantAccessLevel} in ('connect', 'operate', 'admin')`,
    ),
  ],
);

/** Rows stay once their sandbox has ended, to say who ran what. */
export const sandboxInstances = pgTable(
  "cabricode_sandbox_instances",
  {
    id: text("id").primaryKey(),
    templateId: text("template_id").references(() => sandboxTemplates.id, {
      onDelete: "set null",
    }),
    orgId: text("org_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    requestedByUserId: text("requested_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    repoUrl: text("repo_url"),
    branch: text("branch"),
    environmentId: text("environment_id"),
    externalId: text("external_id"),
    status: text("status").notNull().$type<CabriCodeSandboxStatus>(),
    idleExpiresAt: instant("idle_expires_at").notNull(),
    maxExpiresAt: instant("max_expires_at").notNull(),
    /** Once it is stopping, when that was asked for. */
    lastActivityAt: instant("last_activity_at").notNull(),
    errorMessage: text("error_message"),
    /** Whether the provisioner got keys of whoever launched it, which its errors may quote. */
    credentialsInjected: boolean("credentials_injected").notNull().default(false),
    stoppedAt: instant("stopped_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("cabricode_sandbox_instances_org").on(table.orgId, table.status),
    index("cabricode_sandbox_instances_requester").on(
      table.orgId,
      table.requestedByUserId,
      table.status,
    ),
    index("cabricode_sandbox_instances_idle").on(table.status, table.idleExpiresAt),
    index("cabricode_sandbox_instances_lifetime").on(table.status, table.maxExpiresAt),
    // Deleting a template or an account looks these up.
    index("cabricode_sandbox_instances_template").on(table.templateId),
    index("cabricode_sandbox_instances_user").on(table.requestedByUserId),
    check(
      "cabricode_sandbox_instances_status",
      sql`${table.status} in ('provisioning', 'running', 'stopping', 'stopped', 'failed')`,
    ),
    check("cabricode_sandbox_instances_label", sql`char_length(${table.label}) between 1 and 120`),
    check("cabricode_sandbox_instances_branch", sql`char_length(${table.branch}) <= 120`),
    check("cabricode_sandbox_instances_error", sql`char_length(${table.errorMessage}) <= 500`),
  ],
);

// Issue dispatch and ChatOps

const ownOrgId = () =>
  text("org_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const scopeId = () =>
  uuid("scope_id")
    .notNull()
    .references(() => issueScopes.id, { onDelete: "cascade" });

export const issueDispatchRules = pgTable(
  "cabricode_issue_dispatch_rules",
  {
    id: id(),
    orgId: ownOrgId(),
    scopeId: scopeId(),
    name: text("name").notNull(),
    triggerType: text("trigger_type").notNull().$type<CabriCodeDispatchTriggerType>(),
    triggerLabel: text("trigger_label"),
    /** Checked against the org's linked machines whenever it is written and whenever it fires. */
    targetEnvironmentId: text("target_environment_id").notNull().$type<EnvironmentId>(),
    promptTemplate: text("prompt_template").notNull(),
    defaultProvider: text("default_provider"),
    defaultModel: text("default_model"),
    enabled: boolean("enabled").notNull().default(true),
    /** Whoever last wrote it: a rule reaches a personal machine only while they may use it. */
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("cabricode_issue_dispatch_rules_org").on(table.orgId, table.createdAt),
    index("cabricode_issue_dispatch_rules_scope").on(table.scopeId, table.triggerType),
    index("cabricode_issue_dispatch_rules_creator").on(table.createdByUserId),
    check("cabricode_issue_dispatch_rules_name", sql`length(${table.name}) between 1 and 120`),
    check(
      "cabricode_issue_dispatch_rules_trigger",
      sql`${table.triggerType} in ('manual', 'issue_created', 'label_added')`,
    ),
    check(
      "cabricode_issue_dispatch_rules_label",
      sql`(${table.triggerType} = 'label_added') = (${table.triggerLabel} is not null)`,
    ),
    check(
      "cabricode_issue_dispatch_rules_prompt",
      sql`length(${table.promptTemplate}) between 1 and 8192`,
    ),
    check("cabricode_issue_dispatch_rules_provider", sql`length(${table.defaultProvider}) <= 64`),
    check("cabricode_issue_dispatch_rules_model", sql`length(${table.defaultModel}) <= 128`),
  ],
);

/** One request to work on an issue, which the machine it names fetches itself. */
export const issueDispatches = pgTable(
  "cabricode_issue_dispatches",
  {
    id: id(),
    ruleId: uuid("rule_id").references(() => issueDispatchRules.id, { onDelete: "set null" }),
    orgId: ownOrgId(),
    scopeId: scopeId(),
    issueId: issueId(),
    environmentId: text("environment_id").notNull().$type<EnvironmentId>(),
    threadId: text("thread_id").$type<ThreadId>(),
    status: text("status").notNull().default("queued").$type<CabriCodeDispatchStatus>(),
    triggerSource: text("trigger_source").notNull().$type<CabriCodeDispatchTriggerSource>(),
    promptRendered: text("prompt_rendered").notNull(),
    defaultProvider: text("default_provider"),
    defaultModel: text("default_model"),
    requestedByUserId: text("requested_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    errorMessage: text("error_message"),
    dispatchedAt: instant("dispatched_at"),
    completedAt: instant("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("cabricode_issue_dispatches_org").on(table.orgId, table.status, table.createdAt),
    index("cabricode_issue_dispatches_environment").on(
      table.environmentId,
      table.status,
      table.createdAt,
    ),
    index("cabricode_issue_dispatches_issue").on(table.issueId, table.createdAt),
    // Deleting a rule, a scope or an account looks up what names it.
    index("cabricode_issue_dispatches_rule").on(table.ruleId),
    index("cabricode_issue_dispatches_scope").on(table.scopeId, table.createdAt),
    index("cabricode_issue_dispatches_requester").on(table.requestedByUserId),
    check(
      "cabricode_issue_dispatches_status",
      sql`${table.status} in ('queued', 'dispatched', 'running', 'completed', 'failed', 'cancelled')`,
    ),
    check(
      "cabricode_issue_dispatches_source",
      sql`${table.triggerSource} in ('manual', 'auto_rule', 'chatops')`,
    ),
    check("cabricode_issue_dispatches_error", sql`length(${table.errorMessage}) <= 500`),
  ],
);

export const chatOpsEndpoints = pgTable(
  "cabricode_chatops_endpoints",
  {
    id: id(),
    orgId: ownOrgId(),
    scopeId: scopeId(),
    provider: text("provider").notNull().$type<CabriCodeChatOpsProvider>(),
    name: text("name").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    defaultRuleId: uuid("default_rule_id").references(() => issueDispatchRules.id, {
      onDelete: "set null",
    }),
    defaultLabel: text("default_label"),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: createdByUserId(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("cabricode_chatops_endpoints_org").on(table.orgId, table.createdAt),
    index("cabricode_chatops_endpoints_scope").on(table.scopeId),
    index("cabricode_chatops_endpoints_rule").on(table.defaultRuleId),
    index("cabricode_chatops_endpoints_creator").on(table.createdByUserId),
    check("cabricode_chatops_endpoints_provider", sql`${table.provider} in ('slack', 'generic')`),
    check("cabricode_chatops_endpoints_name", sql`length(${table.name}) between 1 and 120`),
  ],
);
