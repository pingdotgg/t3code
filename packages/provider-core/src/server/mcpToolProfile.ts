/** Which of T3's MCP tools a session advertises. Tool text is the same in every profile. */
export const MCP_TOOL_PROFILES = ["full", "lean"] as const;
export type McpToolProfile = (typeof MCP_TOOL_PROFILES)[number];

/**
 * Tools a lean session advertises: orchestration, threads, projects, worktrees, secrets and
 * scheduling, which the always-on instructions name. Device, preview, HTML, pull request,
 * attachment, environment-preference, queue and Claude-only tools are left out, not deferred.
 * An allowlist, so a new tool stays out of lean until someone weighs its schema cost here.
 */
export const LEAN_MCP_TOOL_NAMES: ReadonlyArray<string> = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "request_secret",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "create_threads",
  "mn_thread_launch",
  "mn_thread_list",
  "mn_thread_read",
  "mn_thread_update",
  "mn_thread_send",
  "mn_thread_wait",
  "mn_thread_interrupt",
  "mn_thread_search",
  "mn_thread_configure",
  "mn_thread_organize",
  "mn_thread_move_workspace",
  "mn_pending_request",
  "mn_environment_links",
  "mn_environment_link",
  "mn_environment_unlink",
  "mn_project_list",
  "mn_project_read",
  "mn_project_create",
  "mn_project_create_from_thread",
  "mn_project_update",
  "mn_project_delete",
  "mn_project_clone",
  "mn_worktree_handoff",
  "mn_worktree_status",
  "mn_worktree_list",
];

const LEAN = new Set(LEAN_MCP_TOOL_NAMES);

export const isMcpToolInProfile = (name: string, profile: McpToolProfile) =>
  profile === "full" || LEAN.has(name);

export const toolsForMcpProfile = <T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
  profile: McpToolProfile,
) => tools.filter((tool) => isMcpToolInProfile(tool.name, profile));

/** UTF-8 bytes of the fields a model sees for a profile's tools; protocol metadata is excluded. */
export const mcpToolListJsonBytes = (
  tools: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
    readonly inputSchema?: unknown;
  }>,
  profile: McpToolProfile,
) =>
  new TextEncoder().encode(
    JSON.stringify(
      toolsForMcpProfile(tools, profile).map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    ),
  ).length;
