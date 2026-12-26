import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ForumAction = Schema.Literals(["open", "read", "post", "advise", "verdict", "stop"]);
export const ForumEntryKind = Schema.Literals(["finding", "challenge", "reply"]);
export const ForumRecommendation = Schema.Literals([
  "continue",
  "investigate",
  "challenge",
  "conclude",
  "reopen",
]);

export const ForumToolInput = Schema.Struct({
  action: ForumAction,
  roomId: Schema.optional(Schema.String),
  requestId: Schema.optional(
    Schema.String.annotate({
      description: "Required for write actions (open, post, advise, verdict, stop).",
    }),
  ),
  after: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "For read: return entries after this sequence number (0 for start).",
    }),
  ),
  text: Schema.optional(
    Schema.String.annotate({
      description: "For open: discussion topic. For post: entry body.",
    }),
  ),
  kind: Schema.optional(ForumEntryKind),
  replyTo: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  recommendation: Schema.optional(ForumRecommendation),
  decision: Schema.optional(Schema.String),
  evidence: Schema.optional(Schema.String),
  dissent: Schema.optional(Schema.String),
  nextAction: Schema.optional(Schema.String),
  reopenCondition: Schema.optional(Schema.String),
});

export type ForumToolInput = typeof ForumToolInput.Type;

const ForumTool = Tool.make(McpInvocationContext.FORUM_TOOL_NAME, {
  description:
    "Active agents and workers: open an in-scope discussion on demand with text as topic using the enabled saved roster. No approval or relay needed. Use roomId thereafter. Read after a sequence number. Post text as a finding, challenge or reply (replyTo number). Evaluator: advise with recommendation and text. Chair: verdict requires decision, evidence, dissent, nextAction and reopenCondition. Originator: stop. Reuse requestId to retry a write.",
  parameters: ForumToolInput,
  success: Schema.Struct({
    result: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
  ],
})
  .annotate(Tool.Title, "All Hands discussion room")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ForumToolkit = Toolkit.make(ForumTool);
