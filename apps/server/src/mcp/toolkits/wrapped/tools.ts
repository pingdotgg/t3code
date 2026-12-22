import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  WrappedOrchestrationStats,
  WrappedSummary,
  WrappedUsageStats,
  WrappedYear,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Tool, Toolkit } from "effect/ai";

import * as WrappedService from "../../../wrapped/WrappedService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const WrappedReadTool = Tool.make("t3_wrapped_read", {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, WrappedService.WrappedService],
  description:
    "Read the user's T3 Code Wrapped for a year: threads, prompts, merged PRs, agent hours, models and API-price cost. One environment per call.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    year: Schema.optional(WrappedYear),
    timeZone: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    year: WrappedSummary.fields.year,
    timeZone: WrappedSummary.fields.timeZone,
    generatedAt: WrappedSummary.fields.generatedAt,
    activeDays: Schema.Number,
    /** The app's charts use the daily series; an agent would pay for hundreds of rows. */
    activity: WrappedOrchestrationStats.mapFields(Struct.omit(["dailyActivity"])),
    usage: WrappedUsageStats.mapFields(
      Struct.pick(["status", "totals", "costUsd", "cacheSavingsUsd", "providers", "models"]),
    ),
  }),
})
  .annotate(Tool.Title, "Read Wrapped")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const WrappedToolkit = Toolkit.make(WrappedReadTool);
