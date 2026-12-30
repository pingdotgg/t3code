import { BUILT_IN_TOOL_GROUPS, type BuiltInToolGroup } from "@t3tools/contracts/settings";
import type { T3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

const toolNames = <Name extends T3McpToolId>(tools: Record<string, { readonly name: Name }>) =>
  Object.values(tools).map(({ name }) => name);

const { ci_logs, ci_rerun, ...pullRequestTools } = PullRequestsToolkit.tools;

const groups = {
  pullRequests: toolNames(pullRequestTools),
  ci: [ci_logs.name, ci_rerun.name],
  issues: toolNames(IssuesToolkit.tools),
  devices: toolNames(DeviceToolkit.tools),
  themes: toolNames(ThemeToolkit.tools),
  projects: toolNames(ProjectToolkit.tools).filter(
    (name) => name !== "t3_thread_launch" && name !== "t3_thread_import",
  ),
  mcpServers: ["t3_mcp_servers_read", "t3_mcp_server_update"],
  feedback: toolNames(FeedbackToolkit.tools),
  scheduledTasks: [
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
  ],
} satisfies Record<BuiltInToolGroup, ReadonlyArray<T3McpToolId>>;

const groupsByTool = new Map<string, BuiltInToolGroup>();
for (const group of BUILT_IN_TOOL_GROUPS) {
  for (const tool of groups[group]) groupsByTool.set(tool, group);
}

export const builtInToolGroupOf = (name: string): BuiltInToolGroup | undefined =>
  groupsByTool.get(name);
