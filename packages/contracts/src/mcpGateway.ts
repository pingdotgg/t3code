import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotGateway, BotId } from "./bots.ts";

/**
 * Bot Abilities over the TruSphere MCP gateway, shared by the TruHub server, the Bots UI and
 * TruSphere. Types only: `GET/PUT /api/v1/bots/:id/abilities` and `.../abilities/validate`
 * carry them; TruSphere owns the policy intersection, TruHub only shows and edits it.
 */

/** How far a bot may go with one ability. `read` exists only where `supportsReadOnly`. */
export const AbilityAccessLevel = Schema.Literals(["off", "read", "read_write"]);
export type AbilityAccessLevel = typeof AbilityAccessLevel.Type;

/** Why an ability can't be turned on; only `hard_no` can never be requested. */
export const AbilityBlockReason = Schema.Literals([
  "hard_no",
  "org_policy",
  "pending_discovery",
  "pending_team_review",
  "bot_identity_missing",
  "host_incompatible",
]);
export type AbilityBlockReason = typeof AbilityBlockReason.Type;

/** Whose identity a call runs under, for the "as whom, for whom" summary. */
export const AbilityActsSummary = Schema.Literals([
  /** The bot's own identity, with the asker's rights checked on every call. */
  "bot_on_behalf_of",
  /** The asker's own OAuth token or paired device. */
  "person_oauth",
  /** A time-limited, audited exception. */
  "hybrid_exception",
  /** A built-in of the bot's own workspace: brain, project, browser. */
  "workspace_local",
]);
export type AbilityActsSummary = typeof AbilityActsSummary.Type;

export const AbilityCategory = Schema.Literals([
  "workspace",
  "company",
  "personal_apps",
  "dev_ops",
  "restricted",
]);
export type AbilityCategory = typeof AbilityCategory.Type;

export const AbilityConnectionState = Schema.Literals([
  "not_needed",
  "connected",
  /** Show a one-click Connect. */
  "connect_required",
  /** The token expired or was revoked. */
  "reconnect_required",
  /** Waiting on a delegation or share, such as a calendar share. */
  "delegation_pending",
  /** The upstream server is unhealthy. */
  "degraded",
]);
export type AbilityConnectionState = typeof AbilityConnectionState.Type;

export const GatewayAbilityView = Schema.Struct({
  /** Such as `gw.google_calendar` or `local.project_code`. */
  id: TrimmedNonEmptyString,
  /** Plain language, such as "Use your Google Calendar". */
  title: Schema.String,
  summary: Schema.String,
  category: AbilityCategory,
  locality: Schema.Literals(["local_or_hosted", "trusphere_gateway"]),
  catalogServerId: Schema.NullOr(Schema.String),
  /** Such as `trusphere:tickets`. */
  toolsets: Schema.Array(Schema.String),
  toolCount: Schema.Struct({ read: Schema.Int, write: Schema.Int }),
  supportsReadOnly: Schema.Boolean,
  actsSummary: AbilityActsSummary,
  /** Such as "Acts as Ops Bot on behalf of whoever asks". */
  actsDetail: Schema.String,
  /** What the owner picked. */
  currentAccess: AbilityAccessLevel,
  /** What runs after org, department, role and HARD_NO limits. */
  effectiveAccess: AbilityAccessLevel,
  blockedReason: Schema.NullOr(AbilityBlockReason),
  blockedExplanation: Schema.NullOr(Schema.String),
  canRequestAccess: Schema.Boolean,
  connectionState: AbilityConnectionState,
  connectProvider: Schema.NullOr(Schema.String),
  exceptionExpiresAt: Schema.NullOr(IsoDateTime),
  /** Restricted abilities and Sealed Grants make the conversation private. */
  autoPrivateConversation: Schema.Boolean,
});
export type GatewayAbilityView = typeof GatewayAbilityView.Type;

export const GatewayHealth = Schema.Literals([
  "connected",
  "degraded",
  "unreachable",
  "not_provisioned",
]);
export type GatewayHealth = typeof GatewayHealth.Type;

/** Raw overrides, sent only to people who may see Advanced. */
export const BotAbilitiesAdvancedPolicy = Schema.Struct({
  allowGlobs: Schema.Array(Schema.String),
  denyGlobs: Schema.Array(Schema.String),
  localMcpServers: Schema.Array(Schema.String),
  allowLocalMcpServersByPolicy: Schema.Boolean,
  customGatewayOverride: Schema.NullOr(BotGateway),
});
export type BotAbilitiesAdvancedPolicy = typeof BotAbilitiesAdvancedPolicy.Type;

/** A bot's abilities as the viewer may see them. An ability row this client can't read is dropped. */
export const BotAbilitiesState = Schema.Struct({
  botId: BotId,
  gatewayAttached: Schema.Boolean,
  gatewayEndpoint: Schema.NullOr(Schema.String),
  gatewayHealth: GatewayHealth,
  policyRevision: Schema.Int,
  activeToolCount: Schema.Int,
  /** Past this, the UI suggests trimming abilities. */
  softToolBudget: Schema.Int,
  /** One sentence of what the bot can do and for whom. */
  plainLanguageSummary: Schema.String,
  /** For `org_admin`, `engineer` and `bot_builder`. */
  canViewAdvanced: Schema.Boolean,
  abilities: ForwardCompatibleArray(GatewayAbilityView),
  advancedPolicy: Schema.optionalKey(BotAbilitiesAdvancedPolicy),
});
export type BotAbilitiesState = typeof BotAbilitiesState.Type;

export const BotAbilitiesUpdateInput = Schema.Struct({
  botId: BotId,
  abilities: Schema.Array(Schema.Struct({ id: TrimmedNonEmptyString, access: AbilityAccessLevel })),
  advancedOverride: Schema.optionalKey(
    Schema.Struct({
      allowGlobs: Schema.Array(Schema.String),
      denyGlobs: Schema.Array(Schema.String),
      localMcpServers: Schema.Array(Schema.String),
    }),
  ),
});
export type BotAbilitiesUpdateInput = typeof BotAbilitiesUpdateInput.Type;

/** One finding from validating Advanced overrides; an `error` blocks saving. */
export const AbilityValidationIssue = Schema.Struct({
  severity: Schema.Literals(["error", "warning"]),
  field: Schema.Literals(["allow", "deny", "mcpServers", "gateway", "ability"]),
  /** Such as `INVALID_GLOB`, `BLOCKED_BY_HARD_NO` or `MATCHES_ZERO_TOOLS`; new codes may appear. */
  code: Schema.String,
  message: Schema.String,
  /** 1-based line in the field it refers to. */
  line: Schema.optionalKey(Schema.Int),
});
export type AbilityValidationIssue = typeof AbilityValidationIssue.Type;
