import {
  BunnyAcceptanceCheckItem,
  BunnyClaim,
  BunnyDeliverableKind,
  BunnySpace,
  BunnySpaceId,
  BunnyTaskId,
  BunnyTaskRecord,
  BunnyWorkingStateEntry,
  BunnyWorkingStateId,
  BunnyWorkingStateKind,
  BunnyWorkspaceStrategy,
} from "@t3tools/contracts/bunny";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const BunnySpaceUpsertTool = Tool.make("bunny_space_upsert", {
  ...shared,
  description:
    "Create or update a Bunny /space workline to group related background tasks across projects.",
  parameters: Schema.Struct({
    id: Schema.optional(BunnySpaceId),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    goal: Schema.optional(Schema.NullOr(Schema.String)),
    projectIds: Schema.optional(Schema.Array(ProjectId)),
  }),
  success: BunnySpace,
})
  .annotate(Tool.Title, "Save Bunny space")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyWorkingStateUpdateTool = Tool.make("bunny_working_state_update", {
  ...shared,
  description:
    "Record a compaction-persistent constraint, user correction, or open question in the Bunny SQLite ledger (<= 500 tokens injected automatically into every worker).",
  parameters: Schema.Struct({
    kind: BunnyWorkingStateKind,
    spaceId: Schema.optional(Schema.NullOr(BunnySpaceId)),
    content: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
    expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
    supersedesId: Schema.optional(BunnyWorkingStateId),
    resolveId: Schema.optional(BunnyWorkingStateId),
  }),
  success: BunnyWorkingStateEntry,
})
  .annotate(Tool.Title, "Update Bunny working state")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyTaskCreateTool = Tool.make("bunny_task_create", {
  ...shared,
  description:
    "Dispatch a Depth-1 Bunny worker session (supports cross-project & git worktree). The runtime automatically splices the user's verbatim phrasing and active <= 500-token ledger constraints.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    goal: Schema.String,
    acceptanceCriteria: Schema.optional(Schema.String),
    spaceId: Schema.optional(Schema.NullOr(BunnySpaceId)),
    projectId: Schema.optional(ProjectId),
    workspaceStrategy: Schema.optional(BunnyWorkspaceStrategy),
    baseRef: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
    allowModelEscalation: Schema.optional(Schema.Boolean),
  }),
  success: BunnyTaskRecord,
})
  .annotate(Tool.Title, "Dispatch Bunny task")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyTaskSendTool = Tool.make("bunny_task_send", {
  ...shared,
  description:
    "Send follow-up instructions or targeted rework feedback to an existing Bunny worker session. Active global constraints are re-attached automatically.",
  parameters: Schema.Struct({
    taskId: BunnyTaskId,
    instruction: TrimmedNonEmptyString,
  }),
  success: BunnyTaskRecord,
})
  .annotate(Tool.Title, "Message Bunny task")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyTaskStopTool = Tool.make("bunny_task_stop", {
  ...shared,
  description: "Interrupt and cancel a running or looping Bunny worker task.",
  parameters: Schema.Struct({
    taskId: BunnyTaskId,
    reason: Schema.optional(Schema.String),
  }),
  success: BunnyTaskRecord,
})
  .annotate(Tool.Title, "Stop Bunny task")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyTaskInspectTool = Tool.make("bunny_task_inspect", {
  ...shared,
  description:
    "Inspect a Bunny worker task's status, latest output excerpt, and changed files to verify results against acceptance criteria before calling bunny_claim_submit.",
  parameters: Schema.Struct({
    taskId: BunnyTaskId,
  }),
  success: Schema.Struct({
    task: BunnyTaskRecord,
    workerStatus: Schema.String,
    latestAssistantExcerpt: Schema.String,
    changedFiles: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Title, "Inspect Bunny task")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

const BunnyClaimSubmitTool = Tool.make("bunny_claim_submit", {
  ...shared,
  description:
    "Submit a verified Conclusion Claim card for explicit user claiming into /library. Only call after inspecting the worker output and confirming acceptance criteria.",
  parameters: Schema.Struct({
    taskId: BunnyTaskId,
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
    verificationSummary: Schema.String,
    acceptanceChecklist: Schema.Array(BunnyAcceptanceCheckItem),
    deliverables: Schema.Array(
      Schema.Struct({
        title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
        kind: BunnyDeliverableKind,
        path: Schema.optional(Schema.NullOr(Schema.String)),
        summary: Schema.String,
      }),
    ),
  }),
  success: BunnyClaim,
})
  .annotate(Tool.Title, "Submit Bunny claim")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.bunnyChiefOnly);

export const BunnyToolkit = Toolkit.make(
  BunnySpaceUpsertTool,
  BunnyWorkingStateUpdateTool,
  BunnyTaskCreateTool,
  BunnyTaskSendTool,
  BunnyTaskStopTool,
  BunnyTaskInspectTool,
  BunnyClaimSubmitTool,
);
