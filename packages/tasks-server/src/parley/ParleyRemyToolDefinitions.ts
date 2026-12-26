import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";

const ParleyBotId = Schema.Literals(["remy", "ea", "hype"]);
const BoundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000));
const ShortText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));

export const ParleyRemyToolkit = Toolkit.make(
  Tool.make("parley_team", {
    description:
      "Read-only status of configured Parley agents (Remy, EA, Hype), open question cards, and optionally today's surfaced emails. Does not post anything into Parley.",
    parameters: Schema.Struct({
      includeEmails: Schema.optional(Schema.Boolean),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("parley_notes", {
    description:
      "Read-only lookup of a Parley bot's saved memory notes (defaults to 'remy'). Use optional 'query' to filter by keyword. Does not post anything into Parley.",
    parameters: Schema.Struct({
      botId: Schema.optional(ParleyBotId),
      query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
      limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("parley_ask", {
    description:
      "Send a message to a configured Parley bot (defaults to 'remy') and wait for its reply. ONLY call when the user explicitly asks to ask, tell, or talk to Remy (or EA/Hype). Never message Parley unasked, and never dump raw code, diffs, or build logs; keep messages short and plain.",
    parameters: Schema.Struct({
      botId: Schema.optional(ParleyBotId),
      text: BoundedText,
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("parley_handoff", {
    description:
      "Send an async work handoff to a configured Parley bot (defaults to 'remy') without waiting for a reply (for example, 'tell Remy we shipped X and ask Hype to draft a post'). ONLY call when the user explicitly asks to hand something off to Remy, EA, or Hype.",
    parameters: Schema.Struct({
      botId: Schema.optional(ParleyBotId),
      title: ShortText,
      brief: BoundedText,
    }),
    success: McpSchema.CallToolResult,
    failure: OrchestratorMcpFailure,
  })
    .addDependency(McpInvocationContext)
    .addDependency(ThreadManagementService)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);
