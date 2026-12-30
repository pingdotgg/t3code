import type { ResolvedMcpServer, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
export const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

// Matches the toolkits' Tool.Readonly annotations; ClaudeAdapter.test.ts checks this.
export const T3_MCP_READ_ONLY_TOOLS = [
  "orchestrator_capabilities",
  "list_scheduled_tasks",
  "t3_background_wait",
  "t3_thread_list",
  "t3_thread_wait",
  "t3_worktree_status",
  "t3_worktree_list",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_search",
  "t3_preview_list",
  "t3_environment_read",
  "t3_environment_links",
  "t3_mcp_servers_read",
  "t3_theme_read",
  "t3_widget_list",
  "html_preview",
  "html_render",
  "send_to_user",
  "t3_submit_output",
] as const;

// The `McpToolAccess.writesEnvironment` tools. The server refuses them below Full access and in Plan
// mode, so a prompt there would ask about a call that can only fail. Never pre-approve them on a
// Full-access thread that provider settings downgraded: the server still accepts them.
export const T3_MCP_SERVER_REFUSED_BELOW_FULL_ACCESS_TOOLS = [
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "run_scheduled_task_now",
  "t3_environment_preferences_update",
  "t3_mcp_server_update",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_theme_set",
] as const;

// T3 tools that run without a prompt below Full access: reads, and changes that stay in the calling
// thread. An allow rule sees only the name, so a tool that can reach further for some arguments is
// left out, as is acting in a page, where a signed-in site takes it as the user's own action.
// ClaudeAdapter.test.ts fails until a new tool is put on one side.
export const T3_MCP_BELOW_FULL_ACCESS_ALLOWED_TOOLS = [
  ...T3_MCP_READ_ONLY_TOOLS,
  "tool_search",
  "t3_thread_read",
  "task_status",
  "request_secret",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "device_list",
  "device_screenshot",
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "list_thread_pull_requests",
  "read_pull_request_guide",
  "pull_request_read",
  "pull_request_list",
  "ci_logs",
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_wait_for",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_close",
] as const;

// Only for threads whose own mode is below Full access or Plan.
export const T3_MCP_BELOW_FULL_ACCESS_WITH_SERVER_REFUSED_TOOLS = [
  ...T3_MCP_BELOW_FULL_ACCESS_ALLOWED_TOOLS,
  ...T3_MCP_SERVER_REFUSED_BELOW_FULL_ACCESS_TOOLS,
] as const;

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

/** Where an agent runs and what it would pass to a command server it starts itself. T3 adds the thread. */
export interface McpCommandHost {
  readonly agent: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagent?: boolean;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task, or a pull request watch the current goal asked for, will wake this thread. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** Recheck gateway routes before deciding whether a live process can serve this turn. */
  readonly refreshGatewayTools?: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<McpProviderSessionConfig | undefined>;
  /** Set while T3 can start command servers itself; see `withCommandsOnFirstUse`. */
  readonly relayCommands?: (
    session: McpProviderSessionConfig,
    host: McpCommandHost,
  ) => Effect.Effect<McpProviderSessionConfig>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | {
        readonly id: ProjectId;
        readonly servers: ReadonlySet<string>;
        readonly toolOverrides?: ThreadToolOverrides | undefined;
      }
    | undefined;
  /**
   * MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}

/**
 * The session to give an agent: its command servers become T3 addresses that start the command on
 * the first call. Read other things, such as which servers the user added, from the original.
 */
export const withCommandsOnFirstUse = (
  session: McpProviderSessionConfig | undefined,
  host: McpCommandHost,
): Effect.Effect<McpProviderSessionConfig | undefined> =>
  session?.relayCommands?.(session, host) ?? Effect.succeed(session);
