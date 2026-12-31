import { BUILT_IN_TOOL_GROUPS } from "@t3tools/contracts/settings";
import type { T3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

const toolNames = <Name extends T3McpToolId>(tools: Record<string, { readonly name: Name }>) =>
  Object.values(tools).map(({ name }) => name);

type IndividualToolGroup = (typeof BUILT_IN_TOOL_GROUPS)[number];

const { ci_logs, ci_rerun, ...pullRequestTools } = PullRequestsToolkit.tools;
const { t3_thread_launch, t3_thread_import, ...projectTools } = ProjectToolkit.tools;
const { t3_mcp_servers_read, t3_mcp_server_update, ...environmentTools } = EnvironmentToolkit.tools;
const orchestrator = OrchestratorToolkit.tools;
const thread = ThreadToolkit.tools;

const groups = {
  pullRequests: toolNames(pullRequestTools),
  ci: [ci_logs.name, ci_rerun.name],
  issues: toolNames(IssuesToolkit.tools),
  devices: toolNames(DeviceToolkit.tools),
  themes: toolNames(ThemeToolkit.tools),
  projects: toolNames(projectTools),
  mcpServers: [t3_mcp_servers_read.name, t3_mcp_server_update.name],
  feedback: toolNames(FeedbackToolkit.tools),
  scheduledTasks: [
    orchestrator.schedule_task.name,
    orchestrator.list_scheduled_tasks.name,
    orchestrator.delete_scheduled_task.name,
    thread.run_scheduled_task_now.name,
  ],
  worktrees: toolNames(WorktreeToolkit.tools),
  delegation: [
    orchestrator.orchestrator_capabilities.name,
    orchestrator.delegate_task.name,
    orchestrator.task_status.name,
    orchestrator.task_cancel.name,
    orchestrator.t3_background_wait.name,
  ],
  threads: [
    orchestrator.create_threads.name,
    t3_thread_launch.name,
    t3_thread_import.name,
    orchestrator.t3_thread_list.name,
    orchestrator.t3_thread_read.name,
    thread.t3_thread_search.name,
    orchestrator.t3_thread_update.name,
    thread.t3_thread_organize.name,
    thread.t3_thread_group.name,
    thread.t3_thread_configure.name,
    thread.t3_thread_transfer.name,
    orchestrator.t3_thread_handoff.name,
  ],
  threadMessages: [
    orchestrator.t3_thread_send.name,
    orchestrator.t3_thread_wait.name,
    orchestrator.t3_thread_interrupt.name,
    orchestrator.t3_thread_force_stop.name,
    thread.t3_pending_request.name,
    thread.t3_queue.name,
  ],
  workflows: [...toolNames(WorkflowToolkit.tools), orchestrator.t3_workflow_stop.name],
  messages: toolNames(MessageToolkit.tools),
  secrets: [orchestrator.request_secret.name],
  attachments: toolNames(AttachmentToolkit.tools),
  structuredOutput: [thread.t3_submit_output.name],
  previews: [...toolNames(PreviewToolkit.tools), ...toolNames(PreviewControlsToolkit.tools)],
  html: toolNames(HtmlToolkit.tools),
  widgets: toolNames(HomeWidgetToolkit.tools),
  environments: [
    ...toolNames(environmentTools),
    orchestrator.t3_environment_links.name,
    orchestrator.t3_environment_link.name,
    orchestrator.t3_environment_unlink.name,
  ],
} satisfies Record<IndividualToolGroup, ReadonlyArray<T3McpToolId>>;

const groupsByTool = new Map<string, IndividualToolGroup>();
for (const group of BUILT_IN_TOOL_GROUPS) {
  for (const tool of groups[group]) {
    if (groupsByTool.has(tool)) throw new Error(`Multiple built-in tool groups for '${tool}'.`);
    groupsByTool.set(tool, group);
  }
}

export const builtInToolGroupOf = (name: string): IndividualToolGroup | undefined =>
  groupsByTool.get(name);
