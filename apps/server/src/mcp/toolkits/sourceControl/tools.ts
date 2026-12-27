import {
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStackManageInput,
  GitStackStatusResult,
  VcsStatusResult,
  GitListRewriteableCommitsResult,
  GitWorkflowProgress,
  OrchestratorMcpFailure,
  VcsPullResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { SourceControlMcpService } from "../../SourceControlMcpService.ts";

export const GitActionInput = Schema.Struct(
  Struct.omit(GitRunStackedActionInput.fields, [
    "cwd",
    "threadId",
    "projectId",
    "actionId",
    "expectedBranch",
    "splitCommits",
  ]),
);
export type GitActionInput = typeof GitActionInput.Type;
export const GitStackInput = Schema.Struct(Struct.omit(GitStackManageInput.fields, ["cwd"]));
export type GitStackInput = typeof GitStackInput.Type;

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    SourceControlMcpService,
  ],
};
const status = Tool.make("t3_git_status", {
  ...common,
  description:
    "Read this thread's checkout, changes, stack and running Git action. `includeCommits` lists rewriteable commits within the current layer, with HEAD SHA for a guarded rewrite.",
  parameters: Schema.Struct({ includeCommits: Schema.optional(Schema.Boolean) }),
  success: Schema.Struct({
    status: VcsStatusResult,
    stack: GitStackStatusResult,
    progress: Schema.NullOr(GitWorkflowProgress),
    commits: Schema.NullOr(GitListRewriteableCommitsResult),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const action = Tool.make("t3_git_action", {
  ...common,
  description:
    "Run a sidebar Git action in THIS thread's checkout. Full-access/default only. `commit` creates a single commit; `commit_push` commits pending changes and pushes; `commit_push_pr` also creates missing PRs/MRs through the current stack layer. Commit messages are generated unless `commitMessage` is supplied. To group changes yourself, call commit separately with each group's `filePaths` and `commitMessage`. Logical commit planning and commit rewriting are unavailable to agents; rewrite history yourself with Git when requested. `push` pushes and repairs existing stack review targets and GitLab dependencies, never creates reviews. `create_pr` publishes existing commits and creates reviews. `create_branch` uses repository naming policy. Optional `branchName` creates that exact branch, bypassing name generation; invalid or existing names fail. It requires feature branch creation (`featureBranch` must not be false). Commit actions create a feature branch on the main ref or detached HEAD. Optional `instructions` add context. Returns when finished; progress appears in the sidebar and t3_git_status. Created reviews are linked automatically.",
  parameters: GitActionInput,
  success: GitRunStackedActionResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const stack = Tool.make("t3_git_stack", {
  ...common,
  description:
    "Maintain this thread's branch stack: adopt/edit ordered layers (`splitPoints` creates lower layers at commit boundaries, with `expectedHeadSha`; names follow repository policy), update branches locally, continue/abort a paused operation, or untrack. `includeLatestBase:true` includes the remote main ref; otherwise only restack layers. Saving layers also syncs existing GitLab MR dependencies, preserving manual blockers. Update never pushes or creates reviews. After conflicts are resolved externally, use continue. Inspect t3_git_status first. Full-access/default only.",
  parameters: GitStackInput,
  success: GitStackStatusResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const pull = Tool.make("t3_git_pull", {
  ...common,
  description:
    "Pull this thread's current branch from its configured upstream, using the same workflow as the sidebar. For a branch stack use t3_git_stack(update). Full-access/default only.",
  success: VcsPullResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SourceControlToolkit = Toolkit.make(status, action, stack, pull);
