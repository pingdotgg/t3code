import {
  AgentMemoryEntry,
  clampedPositiveInt,
  ControlPlaneAgentProfilesResult,
  ControlPlaneAttentionListInput,
  ControlPlaneAttentionListResult,
  ControlPlaneContinuityMcpStatusInput,
  ControlPlaneContinuityMcpStatusResult,
  ControlPlaneMcpAuditListInput,
  ControlPlaneMcpAuditListResult,
  ControlPlaneMcpMemoryNoteInput,
  ControlPlaneMemoryEntryIdInput,
  ControlPlaneMemorySearchInput,
  ControlPlaneMemorySearchResult,
  ControlPlaneSupervisorSweepInput,
  ControlPlaneSupervisorSweepResult,
  ControlPlaneTreeUsageInput,
  McpApprovalRecord,
  OrchestratorMcpFailure,
  TreeUsageSummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as AgentProfileService from "../../../agentProfiles/AgentProfileService.ts";
import * as AttentionProjectionService from "../../../attention/AttentionProjectionService.ts";
import * as McpAuditStore from "../../../mcpGovernance/McpAuditStore.ts";
import * as AgentMemoryService from "../../../memory/AgentMemoryService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TreeObservatoryService from "../../../usage/TreeObservatoryService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const sharedFailure = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};

const TreeUsageTool = Tool.make("mn_tree_usage", {
  ...sharedFailure,
  description:
    "Roll up token usage, estimated cost, and derived run outcomes across a thread tree.",
  parameters: ControlPlaneTreeUsageInput,
  success: TreeUsageSummary,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TreeObservatoryService.TreeObservatoryService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Tree token and cost usage")
  .annotate(Tool.Readonly, true);

const AgentProfilesTool = Tool.make("mn_agent_profiles", {
  ...sharedFailure,
  description: "List built-in and custom agent profiles plus provider governance capabilities.",
  parameters: Schema.Struct({
    includeBuiltIn: Schema.optionalKey(Schema.Boolean),
  }),
  success: ControlPlaneAgentProfilesResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentProfileService.AgentProfileService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List agent profiles")
  .annotate(Tool.Readonly, true);

const AttentionListTool = Tool.make("mn_attention_list", {
  ...sharedFailure,
  description:
    "List open control-plane attention items (approvals, paused stretches, failed subagents).",
  parameters: ControlPlaneAttentionListInput,
  success: ControlPlaneAttentionListResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AttentionProjectionService.AttentionProjectionService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List attention items")
  .annotate(Tool.Readonly, true);

const McpAuditListTool = Tool.make("mn_mcp_audit_list", {
  ...sharedFailure,
  description: "Query recent redacted MCP governance audit records.",
  parameters: ControlPlaneMcpAuditListInput,
  success: ControlPlaneMcpAuditListResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    McpAuditStore.McpAuditStore,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List MCP audit records")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const MemoryFindTool = Tool.make("memory_find", {
  ...sharedFailure,
  description: "Search provenance-gated agent memory entries via FTS5.",
  parameters: ControlPlaneMemorySearchInput,
  success: ControlPlaneMemorySearchResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentMemoryService.AgentMemoryService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Search agent memory")
  .annotate(Tool.Readonly, true);

const MemoryNoteTool = Tool.make("memory_note", {
  ...sharedFailure,
  description: "Store an agent-scoped memory note (blocks secrets and untrusted shared writes).",
  parameters: ControlPlaneMcpMemoryNoteInput,
  success: AgentMemoryEntry,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentMemoryService.AgentMemoryService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Store agent memory")
  .annotate(Tool.Destructive, false);

const MemoryRetractTool = Tool.make("memory_retract", {
  ...sharedFailure,
  description: "Soft-retract an agent-owned memory entry by id.",
  parameters: ControlPlaneMemoryEntryIdInput,
  success: AgentMemoryEntry,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentMemoryService.AgentMemoryService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Retract agent memory")
  .annotate(Tool.Destructive, false);

const MemoryRestoreTool = Tool.make("memory_restore", {
  ...sharedFailure,
  description: "Restore a previously retracted untrusted agent-owned memory entry by id.",
  parameters: ControlPlaneMemoryEntryIdInput,
  success: AgentMemoryEntry,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentMemoryService.AgentMemoryService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Restore agent memory")
  .annotate(Tool.Destructive, false);

const McpApprovalsListTool = Tool.make("mn_mcp_approvals_list", {
  ...sharedFailure,
  description: "List pending and recent MCP governance approval requests (read-only).",
  parameters: Schema.Struct({
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({ approvals: Schema.Array(McpApprovalRecord) }),
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "List MCP approvals")
  .annotate(Tool.Readonly, true);

const ContinuityStatusTool = Tool.make("mn_continuity_status", {
  ...sharedFailure,
  description:
    "Read thread continuity status, shadow/pilot mode, and destination counts (read-only; cannot authorize or resume threads).",
  parameters: ControlPlaneContinuityMcpStatusInput,
  success: ControlPlaneContinuityMcpStatusResult,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Read thread continuity status")
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const SupervisorSweepTool = Tool.make("mn_supervisor_sweep", {
  ...sharedFailure,
  description:
    "Classify every open thread across projects (active, false stop, human gate, stuck or orphaned, looping, same-directory collision, idle) and show the action the thread supervisor proposes for each. dryRun defaults to true and changes nothing. With dryRun false, the sweep is recorded and, only when the user set the supervisor to active, false stops get one queued nudge per run and new blocks are marked unread. It never answers questions, approves, merges, deploys or wakes subagents.",
  parameters: ControlPlaneSupervisorSweepInput,
  success: ControlPlaneSupervisorSweepResult,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Supervise open threads")
  .annotate(Tool.Destructive, false);

export const ControlPlaneToolkit = Toolkit.make(
  TreeUsageTool,
  AgentProfilesTool,
  AttentionListTool,
  McpAuditListTool,
  MemoryFindTool,
  MemoryNoteTool,
  MemoryRetractTool,
  MemoryRestoreTool,
  McpApprovalsListTool,
  ContinuityStatusTool,
  SupervisorSweepTool,
);
