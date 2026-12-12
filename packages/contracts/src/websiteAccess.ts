import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserProfileId } from "./browserProfile.ts";

/**
 * Interactive website access grants, scoped browser actions, and reusable site recipes.
 * Agents act only within an owner-configured origin allowlist and permission tier.
 */
export const WebsiteGrantId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/),
).pipe(Schema.brand("WebsiteGrantId"));
export type WebsiteGrantId = typeof WebsiteGrantId.Type;

export const WebsiteRecipeId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/),
).pipe(Schema.brand("WebsiteRecipeId"));
export type WebsiteRecipeId = typeof WebsiteRecipeId.Type;

export const WebsiteCompanyId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("WebsiteCompanyId"),
);
export type WebsiteCompanyId = typeof WebsiteCompanyId.Type;

export const WebsiteAgentId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type WebsiteAgentId = typeof WebsiteAgentId.Type;

export const WebsiteUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https?:\/\/\S+$/i),
);
export type WebsiteUrl = typeof WebsiteUrl.Type;

export const WebsiteOrigin = TrimmedNonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^https?:\/\/[^/\s]+$/i),
);
export type WebsiteOrigin = typeof WebsiteOrigin.Type;

export const WebsiteOwnerScope = Schema.Union([
  Schema.TaggedStruct("personal", {}),
  Schema.TaggedStruct("company", { companyId: WebsiteCompanyId }),
]);
export type WebsiteOwnerScope = typeof WebsiteOwnerScope.Type;

const WEBSITE_PERMISSIONS = ["off", "read-only", "ask-before-changes", "full-access"] as const;
export const WebsitePermission = Schema.Literals(WEBSITE_PERMISSIONS);
export type WebsitePermission = typeof WebsitePermission.Type;

export const WebsiteAuthorizedAgents = Schema.Union([
  Schema.TaggedStruct("all-in-company", {}),
  Schema.TaggedStruct("explicit", { agentIds: Schema.Array(WebsiteAgentId) }),
]);
export type WebsiteAuthorizedAgents = typeof WebsiteAuthorizedAgents.Type;

const WEBSITE_GRANT_STATUSES = ["active", "paused", "human-signin", "revoked"] as const;
export const WebsiteGrantStatus = Schema.Literals(WEBSITE_GRANT_STATUSES);
export type WebsiteGrantStatus = typeof WebsiteGrantStatus.Type;

export const WebsiteGrant = Schema.Struct({
  id: WebsiteGrantId,
  url: WebsiteUrl,
  origin: WebsiteOrigin,
  allowedOrigins: Schema.Array(WebsiteOrigin),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  ownerScope: WebsiteOwnerScope,
  browserProfileId: BrowserProfileId,
  permission: WebsitePermission,
  authorizedAgents: WebsiteAuthorizedAgents,
  status: WebsiteGrantStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastUsedAt: Schema.NullOr(IsoDateTime),
});
export type WebsiteGrant = typeof WebsiteGrant.Type;

const WEBSITE_ACTIONS = [
  "snapshot",
  "read",
  "click",
  "fill",
  "select",
  "submit",
  "scroll",
  "wait",
  "request-human-takeover",
] as const;
export const WebsiteActionKind = Schema.Literals(WEBSITE_ACTIONS);
export type WebsiteActionKind = typeof WebsiteActionKind.Type;

export const WebsiteHumanTakeoverKind = Schema.Literals(["signin", "mfa", "captcha", "other"]);
export type WebsiteHumanTakeoverKind = typeof WebsiteHumanTakeoverKind.Type;

export const WebsiteAction = Schema.Struct({
  action: WebsiteActionKind,
  url: Schema.optional(WebsiteUrl),
  target: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  selector: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  locator: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  value: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
  clear: Schema.optional(Schema.Boolean),
  values: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
  deltaX: Schema.optional(Schema.Finite),
  deltaY: Schema.optional(Schema.Finite),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(60_000)),
  ),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  takeoverKind: Schema.optional(WebsiteHumanTakeoverKind),
});
export type WebsiteAction = typeof WebsiteAction.Type;

export const WebsiteActionApproval = Schema.Struct({
  payloadHash: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  approvalToken: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type WebsiteActionApproval = typeof WebsiteActionApproval.Type;

const WEBSITE_DENIAL_REASONS = [
  "grant_not_found",
  "grant_off",
  "grant_paused",
  "grant_revoked",
  "human_signin_active",
  "company_mismatch",
  "agent_unauthorized",
  "origin_not_allowed",
  "redirect_origin_not_allowed",
  "popup_origin_not_allowed",
  "read_only_permission",
  "approval_invalid",
  "approval_hash_mismatch",
  "recipe_not_found",
  "invalid_url",
  "invalid_action",
] as const;
export const WebsiteDenialReason = Schema.Literals(WEBSITE_DENIAL_REASONS);
export type WebsiteDenialReason = typeof WebsiteDenialReason.Type;

export const WebsiteActionExecutedResult = Schema.Struct({
  outcome: Schema.Literal("executed"),
  grantId: WebsiteGrantId,
  action: WebsiteActionKind,
  url: WebsiteUrl,
  origin: WebsiteOrigin,
  title: Schema.NullOr(Schema.String),
  text: Schema.optional(Schema.String),
  accessibilityTree: Schema.optional(Schema.String),
  selected: Schema.optional(Schema.Array(Schema.String)),
  data: Schema.optional(Schema.Unknown),
});
export type WebsiteActionExecutedResult = typeof WebsiteActionExecutedResult.Type;

export const WebsiteActionNeedsApprovalResult = Schema.Struct({
  outcome: Schema.Literal("needs-approval"),
  grantId: WebsiteGrantId,
  action: WebsiteActionKind,
  target: Schema.NullOr(Schema.String),
  origin: WebsiteOrigin,
  payloadPreview: Schema.String,
  payloadHash: Schema.String,
});
export type WebsiteActionNeedsApprovalResult = typeof WebsiteActionNeedsApprovalResult.Type;

export const WebsiteActionNeedsHumanResult = Schema.Struct({
  outcome: Schema.Literal("needs-human"),
  grantId: WebsiteGrantId,
  origin: WebsiteOrigin,
  url: WebsiteUrl,
  takeoverKind: WebsiteHumanTakeoverKind,
  reason: Schema.String,
});
export type WebsiteActionNeedsHumanResult = typeof WebsiteActionNeedsHumanResult.Type;

export const WebsiteActionDeniedResult = Schema.Struct({
  outcome: Schema.Literal("denied"),
  grantId: Schema.NullOr(WebsiteGrantId),
  reason: WebsiteDenialReason,
  message: Schema.String,
  blockedOrigin: Schema.optional(Schema.String),
});
export type WebsiteActionDeniedResult = typeof WebsiteActionDeniedResult.Type;

export const WebsiteActionResult = Schema.Union([
  WebsiteActionExecutedResult,
  WebsiteActionNeedsApprovalResult,
  WebsiteActionNeedsHumanResult,
  WebsiteActionDeniedResult,
]);
export type WebsiteActionResult = typeof WebsiteActionResult.Type;

export const WebsiteRecipeStep = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  action: WebsiteAction,
});
export type WebsiteRecipeStep = typeof WebsiteRecipeStep.Type;

export const WebsiteRecipe = Schema.Struct({
  id: WebsiteRecipeId,
  grantId: WebsiteGrantId,
  origin: WebsiteOrigin,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  description: Schema.String.check(Schema.isMaxLength(1000)),
  steps: Schema.Array(WebsiteRecipeStep).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  createdByAgent: WebsiteAgentId,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WebsiteRecipe = typeof WebsiteRecipe.Type;

export const WebsiteRecipeStepOutcome = Schema.Struct({
  stepIndex: Schema.Int,
  stepName: Schema.NullOr(Schema.String),
  result: WebsiteActionResult,
});
export type WebsiteRecipeStepOutcome = typeof WebsiteRecipeStepOutcome.Type;

export const WebsiteRecipeRunResult = Schema.Struct({
  recipeId: WebsiteRecipeId,
  grantId: WebsiteGrantId,
  completed: Schema.Boolean,
  stoppedAtStep: Schema.NullOr(Schema.Int),
  steps: Schema.Array(WebsiteRecipeStepOutcome),
});
export type WebsiteRecipeRunResult = typeof WebsiteRecipeRunResult.Type;

export const WebsiteCallerContext = Schema.Struct({
  agentId: WebsiteAgentId,
  companyId: Schema.optional(WebsiteCompanyId),
  threadId: Schema.optional(TrimmedNonEmptyString),
});
export type WebsiteCallerContext = typeof WebsiteCallerContext.Type;

export const WebsiteAccessFailure = Schema.Literals([
  "invalid_url",
  "invalid_origin",
  "grant_not_found",
  "recipe_not_found",
  "invalid_state",
  "unauthorized",
  "storage_error",
  "execution_error",
]);
export type WebsiteAccessFailure = typeof WebsiteAccessFailure.Type;

export class WebsiteAccessRpcError extends Schema.TaggedError<WebsiteAccessRpcError>()(
  "WebsiteAccessRpcError",
  {
    reason: WebsiteAccessFailure,
    message: Schema.String,
  },
) {}

export const WebsiteGrantAddInput = Schema.Struct({
  id: Schema.optionalKey(WebsiteGrantId),
  url: WebsiteUrl,
  allowedOrigins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  ownerScope: WebsiteOwnerScope,
  browserProfileId: Schema.optionalKey(BrowserProfileId),
  permission: WebsitePermission,
  authorizedAgents: WebsiteAuthorizedAgents,
});
export type WebsiteGrantAddInput = typeof WebsiteGrantAddInput.Type;

export const WebsiteGrantUpdateInput = Schema.Struct({
  grantId: WebsiteGrantId,
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  allowedOrigins: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  permission: Schema.optionalKey(WebsitePermission),
  authorizedAgents: Schema.optionalKey(WebsiteAuthorizedAgents),
  browserProfileId: Schema.optionalKey(BrowserProfileId),
});
export type WebsiteGrantUpdateInput = typeof WebsiteGrantUpdateInput.Type;

export const WebsiteGrantIdInput = Schema.Struct({
  grantId: WebsiteGrantId,
});
export type WebsiteGrantIdInput = typeof WebsiteGrantIdInput.Type;

export const WebsiteGrantsListResult = Schema.Struct({
  grants: Schema.Array(WebsiteGrant),
});
export type WebsiteGrantsListResult = typeof WebsiteGrantsListResult.Type;

export const WebsiteRecipesListInput = Schema.Struct({
  grantId: Schema.optionalKey(WebsiteGrantId),
});
export type WebsiteRecipesListInput = typeof WebsiteRecipesListInput.Type;

export const WebsiteRecipesListResult = Schema.Struct({
  recipes: Schema.Array(WebsiteRecipe),
});
export type WebsiteRecipesListResult = typeof WebsiteRecipesListResult.Type;
