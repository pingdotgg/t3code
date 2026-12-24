import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  WebsiteAction,
  WebsiteActionApproval,
  WebsiteActionResult,
  WebsiteCompanyId,
  WebsiteGrant,
  WebsiteGrantId,
  WebsiteRecipe,
  WebsiteRecipeId,
  WebsiteRecipeRunResult,
  WebsiteRecipeStep,
} from "@t3tools/contracts/websiteAccess";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WebsiteAccessService from "../../../t4/websiteAccess/WebsiteAccessService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    WebsiteAccessService.WebsiteAccessService,
  ],
};

const optionalCompanyId = Schema.optional(WebsiteCompanyId).annotate({
  description: "Company scope for outside clients. Thread callers inherit their own company.",
});

const WebsiteListGrantsTool = Tool.make("t4_website_list_grants", {
  ...shared,
  description:
    "List signed-in websites granted to this caller, with their origin allowlist, permission tier, and status.",
  parameters: Schema.Struct({
    companyId: optionalCompanyId,
  }),
  success: Schema.Struct({
    grants: Schema.Array(WebsiteGrant),
  }),
})
  .annotate(Tool.Title, "List website access grants")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const WebsiteActTool = Tool.make("t4_website_act", {
  ...shared,
  description:
    "Act on a granted website within its origin lock and permission tier. Supports snapshot, read, click, fill, select, submit, scroll, wait, and request-human-takeover. Returns executed, needs-approval (with payloadHash), needs-human, or denied.",
  parameters: Schema.Struct({
    grantId: WebsiteGrantId,
    companyId: optionalCompanyId,
    action: WebsiteAction,
    approval: Schema.optional(WebsiteActionApproval).annotate({
      description: "Owner approval token and payloadHash for ask-before-changes actions.",
    }),
  }),
  success: WebsiteActionResult,
})
  .annotate(Tool.Title, "Act on granted website")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const WebsiteRecipeListTool = Tool.make("t4_website_recipe_list", {
  ...shared,
  description:
    "List reusable site recipes accessible to this caller, optionally filtered by grant or origin.",
  parameters: Schema.Struct({
    companyId: optionalCompanyId,
    grantId: Schema.optional(WebsiteGrantId),
    origin: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    recipes: Schema.Array(WebsiteRecipe),
  }),
})
  .annotate(Tool.Title, "List website recipes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const WebsiteRecipeSaveTool = Tool.make("t4_website_recipe_save", {
  ...shared,
  description:
    "Save or update a reusable multi-step website recipe on a granted site so other authorized agents can inspect and replay it.",
  parameters: Schema.Struct({
    companyId: optionalCompanyId,
    recipeId: Schema.optional(WebsiteRecipeId),
    grantId: WebsiteGrantId,
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    description: Schema.String.check(Schema.isMaxLength(1000)),
    steps: Schema.Array(WebsiteRecipeStep).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  }),
  success: WebsiteRecipe,
})
  .annotate(Tool.Title, "Save website recipe")
  .annotate(Tool.Destructive, false);

const WebsiteRecipeStepApproval = Schema.Struct({
  stepIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  payloadHash: WebsiteActionApproval.fields.payloadHash,
  approvalToken: WebsiteActionApproval.fields.approvalToken,
});

const WebsiteRecipeRunTool = Tool.make("t4_website_recipe_run", {
  ...shared,
  description:
    "Replay a saved website recipe step-by-step through the grant's origin lock and permission checks.",
  parameters: Schema.Struct({
    companyId: optionalCompanyId,
    recipeId: WebsiteRecipeId,
    variables: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    approvals: Schema.optional(Schema.Array(WebsiteRecipeStepApproval)),
  }),
  success: WebsiteRecipeRunResult,
})
  .annotate(Tool.Title, "Run website recipe")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const WebsiteAccessToolkit = Toolkit.make(
  WebsiteListGrantsTool,
  WebsiteActTool,
  WebsiteRecipeListTool,
  WebsiteRecipeSaveTool,
  WebsiteRecipeRunTool,
);
