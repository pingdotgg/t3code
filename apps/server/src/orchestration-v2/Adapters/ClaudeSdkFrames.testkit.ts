import type {
  PermissionMode,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

export const DEFAULT_SESSION_ID = "11111111-1111-4111-8111-111111111111";
export const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_USAGE = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

let frameSequence = 0;
const nextFrameUuid = () => `00000000-0000-4000-8000-${String(++frameSequence).padStart(12, "0")}`;

export const defined = (record: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
};

const asFrame = (frame: Record<string, unknown>): SDKMessage =>
  defined(frame) as unknown as SDKMessage;

interface ClaudeToolUseSpec {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

interface ClaudeToolResultSpec {
  readonly toolUseId: string;
  readonly content: unknown;
  readonly isError?: boolean;
}

export const ClaudeSdkFrames = {
  init: (overrides: Record<string, unknown> = {}): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "init",
      session_id: DEFAULT_SESSION_ID,
      model: DEFAULT_MODEL,
      tools: [],
      mcp_servers: [],
      permissionMode: "default",
      slash_commands: [],
      apiKeySource: "user",
      uuid: nextFrameUuid(),
      ...overrides,
    }),

  assistantText: (
    text: string,
    o: {
      readonly uuid?: string;
      readonly messageId?: string;
      readonly model?: string;
      readonly sessionId?: string;
      readonly parentToolUseId?: string | null;
      readonly usage?: Record<string, unknown>;
      readonly userMessageUuids?: ReadonlyArray<string>;
      readonly localCommandSource?: string;
      readonly content?: ReadonlyArray<Record<string, unknown>>;
    } = {},
  ): SDKMessage => {
    const uuid = o.uuid ?? nextFrameUuid();
    return asFrame({
      type: "assistant",
      message: {
        model: o.model ?? DEFAULT_MODEL,
        id: o.messageId ?? `msg_${uuid}`,
        type: "message",
        role: "assistant",
        content: o.content ?? [{ type: "text", text }],
        stop_reason: null,
        stop_sequence: null,
        usage: o.usage ?? DEFAULT_USAGE,
      },
      parent_tool_use_id: o.parentToolUseId ?? null,
      uuid,
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
      user_message_uuids: o.userMessageUuids,
      local_command_source: o.localCommandSource,
    });
  },

  assistantToolUse: (
    tools: ClaudeToolUseSpec | ReadonlyArray<ClaudeToolUseSpec>,
    o: {
      readonly uuid?: string;
      readonly messageId?: string;
      readonly model?: string;
      readonly sessionId?: string;
      readonly parentToolUseId?: string | null;
      readonly userMessageUuids?: ReadonlyArray<string>;
      readonly toolUseMeta?: ReadonlyArray<Record<string, unknown>>;
    } = {},
  ): SDKMessage => {
    const uuid = o.uuid ?? nextFrameUuid();
    const list = Array.isArray(tools) ? tools : [tools];
    return asFrame({
      type: "assistant",
      message: {
        model: o.model ?? DEFAULT_MODEL,
        id: o.messageId ?? `msg_${uuid}`,
        type: "message",
        role: "assistant",
        content: list.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.input })),
        stop_reason: "tool_use",
        stop_sequence: null,
        usage: DEFAULT_USAGE,
      },
      parent_tool_use_id: o.parentToolUseId ?? null,
      uuid,
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
      user_message_uuids: o.userMessageUuids,
      tool_use_meta: o.toolUseMeta,
    });
  },

  assistantError: (
    error: "authentication_failed" | "invalid_request" | "rate_limit" | "server_error" | undefined,
    o: {
      readonly uuid?: string;
      readonly text?: string;
      readonly sessionId?: string;
      readonly parentToolUseId?: string | null;
      readonly apiErrorParams?: unknown;
    } = {},
  ): SDKMessage => {
    const uuid = o.uuid ?? nextFrameUuid();
    return asFrame({
      type: "assistant",
      message: {
        model: DEFAULT_MODEL,
        id: `msg_${uuid}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: o.text ?? "Claude could not complete this request." }],
        stop_reason: null,
        stop_sequence: null,
        usage: DEFAULT_USAGE,
      },
      parent_tool_use_id: o.parentToolUseId ?? null,
      error,
      api_error_params: o.apiErrorParams,
      uuid,
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    });
  },

  toolResult: (
    results: ClaudeToolResultSpec | ReadonlyArray<ClaudeToolResultSpec>,
    o: {
      readonly uuid?: string;
      readonly sessionId?: string;
      readonly parentToolUseId?: string | null;
      readonly toolUseResult?: unknown;
      readonly toolResultMeta?: ReadonlyArray<Record<string, unknown>>;
    } = {},
  ): SDKMessage => {
    const list = Array.isArray(results) ? results : [results];
    return asFrame({
      type: "user",
      message: {
        role: "user",
        content: list.map((entry) =>
          defined({
            type: "tool_result",
            tool_use_id: entry.toolUseId,
            content: entry.content,
            is_error: entry.isError,
          }),
        ),
      },
      parent_tool_use_id: o.parentToolUseId ?? null,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
      tool_use_result: o.toolUseResult,
      tool_result_meta: o.toolResultMeta,
    });
  },

  result: (
    o: {
      readonly uuid?: string;
      readonly sessionId?: string;
      readonly result?: string;
      readonly subtype?: string;
      readonly isError?: boolean;
      readonly numTurns?: number;
      readonly origin?: { readonly kind: "task-notification"; readonly runId?: string };
      readonly errors?: ReadonlyArray<string>;
      readonly apiErrorStatus?: number;
      readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
      readonly usage?: Record<string, unknown>;
      readonly modelUsage?: SDKResultMessage["modelUsage"];
      readonly userMessageUuid?: string;
      readonly localCommand?: string;
      readonly totalCostUsd?: number;
    } = {},
  ): SDKMessage =>
    asFrame({
      type: "result",
      subtype: o.subtype ?? "success",
      duration_ms: 10,
      duration_api_ms: 10,
      is_error: o.isError ?? false,
      num_turns: o.numTurns ?? 1,
      result: o.result ?? "Done.",
      stop_reason: "end_turn",
      total_cost_usd: o.totalCostUsd ?? 0,
      usage: o.usage ?? DEFAULT_USAGE,
      modelUsage: o.modelUsage ?? {},
      permission_denials: [],
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
      origin: o.origin,
      errors: o.errors,
      api_error_status: o.apiErrorStatus,
      terminal_reason: o.terminalReason === null ? undefined : (o.terminalReason ?? "completed"),
      user_message_uuid: o.userMessageUuid,
      local_command: o.localCommand,
    }),

  taskStarted: (i: {
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly description?: string;
    readonly taskType?: string;
    readonly subagentType?: string;
    readonly isBackgrounded?: boolean;
    readonly parentTaskId?: string;
    readonly spawnDepth?: number;
    readonly prompt?: string;
    readonly workflowName?: string;
    readonly runId?: string;
    readonly ownedBySubagent?: boolean;
    readonly skipTranscript?: boolean;
    readonly ambient?: boolean;
    readonly uuid?: string;
    readonly sessionId?: string;
  }): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "task_started",
      task_id: i.taskId,
      tool_use_id: i.toolUseId,
      description: i.description ?? i.taskId,
      task_type: i.taskType,
      subagent_type: i.subagentType,
      is_backgrounded: i.isBackgrounded,
      parent_task_id: i.parentTaskId,
      spawn_depth: i.spawnDepth,
      prompt: i.prompt,
      workflow_name: i.workflowName,
      run_id: i.runId,
      owned_by_subagent: i.ownedBySubagent,
      skip_transcript: i.skipTranscript,
      ambient: i.ambient,
      uuid: i.uuid ?? nextFrameUuid(),
      session_id: i.sessionId ?? DEFAULT_SESSION_ID,
    }),

  taskNotification: (i: {
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly status?: "completed" | "failed" | "stopped";
    readonly summary?: string;
    readonly outputFile?: string;
    readonly ownedBySubagent?: boolean;
    readonly runId?: string;
    readonly uuid?: string;
    readonly sessionId?: string;
  }): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "task_notification",
      task_id: i.taskId,
      run_id: i.runId,
      tool_use_id: i.toolUseId,
      status: i.status ?? "completed",
      output_file: i.outputFile ?? `/tmp/${i.taskId}.output`,
      summary: i.summary ?? "Task completed",
      owned_by_subagent: i.ownedBySubagent,
      uuid: i.uuid ?? nextFrameUuid(),
      session_id: i.sessionId ?? DEFAULT_SESSION_ID,
    }),

  taskProgress: (i: {
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly description: string;
    readonly usage?: Record<string, unknown>;
    readonly lastToolName?: string;
    readonly workflowProgress?: ReadonlyArray<Record<string, unknown>>;
    readonly workflowAgentToolCalls?: ReadonlyArray<Record<string, unknown>>;
    readonly uuid?: string;
    readonly sessionId?: string;
  }): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "task_progress",
      task_id: i.taskId,
      tool_use_id: i.toolUseId,
      description: i.description,
      usage: i.usage,
      last_tool_name: i.lastToolName,
      workflow_progress: i.workflowProgress,
      workflow_agent_tool_calls: i.workflowAgentToolCalls,
      uuid: i.uuid ?? nextFrameUuid(),
      session_id: i.sessionId ?? DEFAULT_SESSION_ID,
    }),

  bgTasksChanged: (
    tasks: ReadonlyArray<Record<string, unknown>>,
    o: { readonly uuid?: string; readonly sessionId?: string } = {},
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "background_tasks_changed",
      tasks,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  status: (
    status: "compacting" | "requesting" | null,
    o: {
      readonly permissionMode?: PermissionMode;
      readonly compactResult?: "success" | "failed";
      readonly compactError?: string;
      readonly uuid?: string;
      readonly sessionId?: string;
    } = {},
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "status",
      status,
      permissionMode: o.permissionMode,
      compact_result: o.compactResult,
      compact_error: o.compactError,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  informational: (
    content: string,
    o: {
      readonly level?: "info" | "warning" | "error";
      readonly preventContinuation?: boolean;
      readonly uuid?: string;
      readonly sessionId?: string;
    } = {},
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "informational",
      content,
      level: o.level ?? "warning",
      prevent_continuation: o.preventContinuation,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  commandLifecycle: (
    commandUuid: string,
    state: string,
    o: { readonly uuid?: string; readonly sessionId?: string } = {},
  ): SDKMessage =>
    asFrame({
      type: "command_lifecycle",
      command_uuid: commandUuid,
      state,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  rateLimit: (
    rateLimitInfo: Record<string, unknown>,
    o: { readonly uuid?: string; readonly sessionId?: string } = {},
  ): SDKMessage =>
    asFrame({
      type: "rate_limit_event",
      rate_limit_info: rateLimitInfo,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  apiRetry: (
    o: {
      readonly attempt?: number;
      readonly maxRetries?: number;
      readonly retryDelayMs?: number;
      readonly errorStatus?: number | null;
      readonly error?: string;
      readonly uuid?: string;
      readonly sessionId?: string;
    } = {},
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "api_retry",
      attempt: o.attempt ?? 1,
      max_retries: o.maxRetries ?? 10,
      retry_delay_ms: o.retryDelayMs ?? 600,
      error_status: o.errorStatus === undefined ? 503 : o.errorStatus,
      error: o.error ?? "server_error",
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  streamDelta: (
    event: Record<string, unknown>,
    o: {
      readonly parentToolUseId?: string | null;
      readonly uuid?: string;
      readonly sessionId?: string;
    } = {},
  ): SDKMessage =>
    asFrame({
      type: "stream_event",
      event,
      parent_tool_use_id: o.parentToolUseId ?? null,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  compactBoundary: (
    metadata: Record<string, unknown>,
    o: { readonly uuid?: string; readonly sessionId?: string } = {},
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: metadata,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  promptSuggestion: (
    suggestion: string,
    o: { readonly uuid?: string; readonly sessionId?: string } = {},
  ): SDKMessage =>
    asFrame({
      type: "prompt_suggestion",
      suggestion,
      uuid: o.uuid ?? nextFrameUuid(),
      session_id: o.sessionId ?? DEFAULT_SESSION_ID,
    }),

  raw: (frame: Record<string, unknown>): SDKMessage =>
    ({ uuid: nextFrameUuid(), session_id: DEFAULT_SESSION_ID, ...frame }) as unknown as SDKMessage,
} as const;

export function extractPromptText(message: SDKUserMessage): string {
  const content = message.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b) =>
      typeof b === "object" &&
      b !== null &&
      "type" in b &&
      b.type === "text" &&
      "text" in b &&
      typeof b.text === "string"
        ? [b.text]
        : [],
    )
    .join("\n");
}
