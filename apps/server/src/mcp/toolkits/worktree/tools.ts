import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  VcsCleanupWorktreeInput,
  VcsCleanupWorktreeResult,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsListWorktreesInput,
  VcsListWorktreesResult,
} from "@t3tools/contracts/git";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  WorktreeMcpFailure,
  WorktreeMcpHandoffInput,
  WorktreeMcpHandoffResult,
  WorktreeMcpStatusResult,
} from "@t3tools/contracts/worktreeMcp";
import * as Schema from "effect/Schema";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WorktreeManagement from "../../../vcs/WorktreeManagement.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  WorktreeMcpService.WorktreeMcpService,
];

const WorktreeToolFailure = Schema.Union([WorktreeMcpFailure, OrchestratorMcpFailure]);

const WorktreeHandoffTool = Tool.make("t3_worktree_handoff", {
  description:
    "Move THIS thread to a new git worktree and branch. Runs setup by default. Call last in your turn. The next turn resumes the task there automatically. For a separate agent, use `t3_thread_launch` with `workspaceStrategy`. Fails if already in a worktree. Deleting the thread keeps the worktree.",
  parameters: WorktreeMcpHandoffInput,
  success: WorktreeMcpHandoffResult,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Hand off thread to a git worktree")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorktreeStatusTool = Tool.make("t3_worktree_status", {
  description:
    "Report this thread's worktree: attached or not, path, branch, project root, and the `startFromOrigin` default. Check before `t3_worktree_handoff`.",
  // No `parameters`: Tool.make defaults to Tool.EmptyParams, which serializes
  // to a top-level `type: "object"` JSON Schema. An explicit empty
  // Schema.Struct({}) serializes to `anyOf: [object, array]`, which is not a
  // valid MCP tool input schema and makes clients reject the whole server.
  success: WorktreeMcpStatusResult,
  failure: WorktreeToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get thread worktree status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorktreeListTool = Tool.make("t3_worktree_list", {
  description:
    "List branch refs and attached checkout paths for a thread. Omit threadId for this thread. For all checkouts including detached worktrees, use t3_worktree_inventory.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    query: VcsListRefsInput.fields.query,
    cursor: VcsListRefsInput.fields.cursor,
    limit: VcsListRefsInput.fields.limit,
    refKind: VcsListRefsInput.fields.refKind,
    includeMatchingRemoteRefs: VcsListRefsInput.fields.includeMatchingRemoteRefs,
  }),
  success: VcsListRefsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    WorktreeMcpService.WorktreeMcpService,
  ],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const projectWorktreeTools = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    WorktreeManagement.WorktreeManagement,
  ],
};

const WorktreeInventoryTool = Tool.make("t3_worktree_inventory", {
  ...projectWorktreeTools,
  description:
    "List a project's Git checkouts, including detached worktrees. Get projectId from t3_project_list. Optional cwd selects a registered repository. Shows branch, upstream, local merge status against baseBranch, changes and removal blockers. A null status is unknown.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...VcsListWorktreesInput.fields,
  }),
  success: VcsListWorktreesResult,
})
  .annotate(Tool.Title, "List project worktrees")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WorktreeRemoveTool = Tool.make("t3_worktree_remove", {
  ...projectWorktreeTools,
  description:
    "Remove one clean, unused Git checkout on this host. Keeps its branch. Use only after the user confirms that checkout. Copy path, expectedBranch and expectedHead from t3_worktree_inventory and set confirm to true. Only set allowUnmerged if the user explicitly accepts removal without proof of a merge. Never force a blocked removal.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...VcsCleanupWorktreeInput.fields,
    confirm: Schema.Boolean,
  }),
  success: VcsCleanupWorktreeResult,
})
  .annotate(Tool.Title, "Remove a Git worktree")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

export const WorktreeToolkit = Toolkit.make(
  WorktreeHandoffTool,
  WorktreeStatusTool,
  WorktreeListTool,
  WorktreeInventoryTool,
  WorktreeRemoveTool,
);
