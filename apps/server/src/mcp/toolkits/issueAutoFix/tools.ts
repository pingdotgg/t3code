import * as Contracts from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as IssueAutoFixService from "../../../issueAutoFix/IssueAutoFixService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const common = {
  failure: Contracts.OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    IssueAutoFixService.IssueAutoFixService,
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
  ],
};
export const IssueAutoFixToolkit = Toolkit.make(
  Tool.make("t3_issue_autofix_status", {
    ...common,
    description: "Local issue claims and capacity for peer scheduling.",
    parameters: Contracts.IssueAutoFixPeerStatusInput,
    success: Contracts.IssueAutoFixPeerStatus,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly),
  Tool.make("t3_issue_autofix_list", {
    ...common,
    description: "List saved issue auto-fix rules on this host, optionally filtered by project.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixListInput,
    success: Contracts.OrchestratorMcpIssueAutoFixListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_issue_autofix_upsert", {
    ...common,
    description:
      "Create an issue auto-fix rule or update by id. Supply projectId and name. Omitted settings are preserved. Empty filters match all open issues. Goals default on. YOLO skips manual testing, merges eligible PRs, closes issues, removes clean worktrees and settles threads. Local full-access callers only.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixUpsertInput,
    success: Contracts.OrchestratorMcpIssueAutoFixUpsertResult,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
  Tool.make("t3_issue_autofix_delete", {
    ...common,
    description:
      "Delete a saved issue auto-fix rule and stop future polling. Local full-access callers only.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixDeleteInput,
    success: Contracts.OrchestratorMcpIssueAutoFixDeleteResult,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
  Tool.make("t3_issue_autofix_test_match", {
    ...common,
    description:
      "Dry-run matching and duplicate checks for a ruleId or projectId with inline options. Optionally restrict to issueKeys. Starts no threads.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixTestMatchInput,
    success: Contracts.OrchestratorMcpIssueAutoFixTestMatchResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_issue_autofix_enqueue", {
    ...common,
    description:
      "Queue selected issueKeys using a ruleId or a projectId with inline options. Bypasses title filters and cooldown. skipDebounce starts now. YOLO enables autonomous delivery and cleanup. Local full-access callers only.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixEnqueueInput,
    success: Contracts.OrchestratorMcpIssueAutoFixRunsResult,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
  Tool.make("t3_issue_autofix_runs", {
    ...common,
    description:
      "List issue auto-fix runs. To cancel or retry one, supply action and runId. Changes require local full access.",
    parameters: Contracts.OrchestratorMcpIssueAutoFixRunsInput,
    success: Contracts.OrchestratorMcpIssueAutoFixRunsResult,
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true),
);
