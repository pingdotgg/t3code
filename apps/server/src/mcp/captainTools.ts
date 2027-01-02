import type { T3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

/**
 * All a captain can call: what it takes to talk to the user and to run threads. Whatever is
 * missing here is for its threads to do.
 */
export const CAPTAIN_TOOLS: ReadonlySet<string> = new Set<T3McpToolId>([
  "message_user",
  // Shows the user a page, such as one a thread it runs wrote to a file.
  "html_render",
  "user_status_update",
  "request_secret",
  "delegate_task",
  "task_status",
  "task_cancel",
  "orchestrator_capabilities",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_interrupt",
  "t3_captain_thread",
  "t3_pending_request",
  // Its threads may not watch: T3 Code has the parent do it, and the captain passes the news on.
  "watch_pull_request",
  "unwatch_pull_request",
  "t3_project_list",
  "t3_environment_links",
  "t3_environment_link",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  // Answers a request for structured output, which only the thread that got it can.
  "t3_submit_output",
]);

export const CAPTAIN_TOOL_REFUSAL =
  "Captains cannot use this tool; delegate the work with `delegate_task` or `t3_thread_send` instead.";
