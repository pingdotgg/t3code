import {
  CROSS_REVIEW_MAX_REVIEWERS,
  CrossReviewLoop,
  CrossReviewFocus,
  CrossReviewLoopId,
  CrossReviewMaxRounds,
  CrossReviewScope,
  ModelSelection,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as CrossReview from "../../../crossReview/CrossReviewService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const CrossReviewTool = Tool.make("t3_cross_review", {
  description:
    "Cross-review a thread's changes: other agents review them, the thread's agent weighs each finding and fixes what it accepts, round after round. start: one for `threadId`; `reviewers`, `includeImplementer`, `maxRounds` and `askEachStep` default to the environment's settings; `implementerSelection` sets the thread's own review model, on its provider. `scope: \"project\"` runs a full audit instead: every reviewer and the thread's own model audit the whole project from scratch, optionally steered by `focus`, and later rounds review the fixes. status: the thread's latest loops. stop: end `loopId`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["start", "status", "stop"]),
    threadId: Schema.optional(ThreadId),
    loopId: Schema.optional(CrossReviewLoopId),
    reviewers: Schema.optional(
      Schema.Array(ModelSelection).check(Schema.isMaxLength(CROSS_REVIEW_MAX_REVIEWERS)),
    ),
    includeImplementer: Schema.optional(Schema.Boolean),
    maxRounds: Schema.optional(CrossReviewMaxRounds),
    implementerSelection: Schema.optional(ModelSelection),
    askEachStep: Schema.optional(Schema.Boolean),
    scope: Schema.optional(CrossReviewScope),
    focus: Schema.optional(CrossReviewFocus),
  }),
  success: Schema.Struct({ loops: Schema.Array(CrossReviewLoop) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CrossReview.CrossReviewService,
  ],
})
  .annotate(Tool.Title, "Cross-review")
  .annotate(Tool.Destructive, false)
  // Outside clients and the CLI start reviews, so the tool costs no thread any context.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const CrossReviewToolkit = Toolkit.make(CrossReviewTool);
