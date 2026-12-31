import type {
  CanUseTool,
  ElicitationRequest,
  ElicitationResult,
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";

const isClaudeRunnerError = Schema.is(ClaudeAdapter.ClaudeAgentSdkQueryRunnerError);

const DEFAULT_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const DEFAULT_MODEL = "claude-sonnet-4-6";
const DEFAULT_USAGE = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

let frameSequence = 0;
const nextFrameUuid = () => `00000000-0000-4000-8000-${String(++frameSequence).padStart(12, "0")}`;

const defined = (record: Record<string, unknown>): Record<string, unknown> => {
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

  permissionDenied: (
    toolName: string,
    toolUseId: string,
    reason: string,
    agentId?: string,
  ): SDKMessage =>
    asFrame({
      type: "system",
      subtype: "permission_denied",
      tool_name: toolName,
      tool_use_id: toolUseId,
      agent_id: agentId,
      decision_reason_type: "classifier",
      decision_reason: reason,
      message: `Permission for this action was denied. Reason: ${reason}`,
      uuid: nextFrameUuid(),
      session_id: DEFAULT_SESSION_ID,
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

type CanUseToolOptions = Parameters<CanUseTool>[2];
type ClaudeFlagSettings = Parameters<
  ClaudeAdapter.ClaudeAgentSdkQuerySession["applyFlagSettings"]
>[0];
type OnUserDialog = NonNullable<ClaudeQueryOptions["onUserDialog"]>;
type UserDialogRequest = Parameters<OnUserDialog>[0];
type UserDialogResult = Awaited<ReturnType<OnUserDialog>>;
type QueryHook<A = void, R = void> = (
  arg: A,
  controller: FakeClaudeQueryController,
  processIndex: number,
) => Effect.Effect<R, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;

export interface FakeClaudeQueryOptions {
  readonly sessionId?: string;
  readonly model?: string;
  readonly manual?: boolean;
  readonly closeEndsStream?: boolean | ((processIndex: number) => boolean);
  readonly allocateSessionId?: Effect.Effect<string, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
  readonly onOpen?: QueryHook<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput>;
  readonly onOffer?: QueryHook<SDKUserMessage>;
  readonly onSetModel?: QueryHook<string>;
  readonly onApplyFlagSettings?: QueryHook<ClaudeFlagSettings>;
  readonly onSetPermissionMode?: QueryHook<PermissionMode>;
  readonly onRenameSession?: QueryHook<string>;
  readonly onStopTask?: QueryHook<string>;
  readonly onBackgroundTasks?: QueryHook<string, boolean>;
  readonly onForkSession?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["forkSession"];
  readonly hasListeningServer?: ClaudeAdapter.ClaudeAgentSdkQuerySession["hasListeningServer"];
  readonly hasWindowsShellProcess?: Effect.Effect<boolean>;
  readonly usesOAuthToken?: ClaudeAdapter.ClaudeAgentSdkQuerySession["usesOAuthToken"];
  readonly mcp?: Partial<
    Pick<
      ClaudeAdapter.ClaudeAgentSdkQuerySession,
      | "lostStdioRoute"
      | "mcpServerStatus"
      | "readMcpResource"
      | "callMcpTool"
      | "listPermissionRules"
      | "unavailableMcpServers"
    >
  >;
  readonly subagentLaunchToolUseId?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["subagentLaunchToolUseId"];
  readonly subagentModel?: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape["subagentModel"];
  readonly onInterrupt?: (
    controller: FakeClaudeQueryController,
    processIndex: number,
  ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
  readonly onClose?: (
    controller: FakeClaudeQueryController,
    processIndex: number,
  ) => Effect.Effect<void, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError>;
}

export interface FakeClaudeQueryController {
  readonly sessionId: string;
  readonly processCount: () => number;
  readonly emit: (message: SDKMessage, processIndex?: number) => Effect.Effect<void>;
  readonly emitTo: (processIndex: number, message: SDKMessage) => Effect.Effect<void>;
  readonly emitAll: (
    messages: ReadonlyArray<SDKMessage>,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitAndWait: (message: SDKMessage, processIndex?: number) => Effect.Effect<void>;
  readonly emitInit: (
    overrides?: Record<string, unknown>,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitAssistantText: (
    text: string,
    messageId?: string,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitResult: (
    overrides?: {
      readonly subtype?: string;
      readonly isError?: boolean;
      readonly result?: string;
      readonly errors?: ReadonlyArray<string>;
      readonly apiErrorStatus?: number;
      readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
      readonly totalCostUsd?: number;
    },
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly schedule: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly failProcess: (
    processIndex: number,
    error: ClaudeAdapter.ClaudeAgentSdkQueryRunnerError,
  ) => Effect.Effect<void>;
  readonly failStream: (error: ClaudeAdapter.ClaudeAgentSdkQueryRunnerError) => Effect.Effect<void>;
  readonly endProcess: (processIndex: number) => Effect.Effect<void>;
  readonly endStream: Effect.Effect<void>;
  readonly requestToolPermission: (input: {
    readonly toolName: string;
    readonly toolInput: Record<string, unknown>;
    readonly toolUseID?: string;
    readonly requestId?: string;
    readonly decisionReason?: string;
    readonly matchedAskRule?: CanUseToolOptions["matchedAskRule"];
    readonly suggestions?: CanUseToolOptions["suggestions"];
    readonly suppressAlwaysAllowRule?: boolean;
    readonly description?: string;
    readonly agentID?: string;
    readonly signal?: AbortSignal;
  }) => Effect.Effect<PermissionResult | null>;
  readonly requestUserDialog: (
    request: UserDialogRequest,
    options?: { readonly signal?: AbortSignal; readonly requestId?: string },
  ) => Effect.Effect<UserDialogResult>;
  readonly requestElicitation: (
    request: ElicitationRequest,
    options?: { readonly signal?: AbortSignal; readonly requestId?: string },
  ) => Effect.Effect<ElicitationResult | null>;
  readonly openedInputs: () => ReadonlyArray<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput>;
  readonly latestOptions: () => ClaudeAdapter.ClaudeAgentSdkQueryOptions | undefined;
  readonly offers: () => ReadonlyArray<SDKUserMessage>;
  readonly promptUuid: (index: number) => string;
  readonly interrupts: () => number;
  readonly modelWrites: () => ReadonlyArray<string>;
  readonly flagSettingsWrites: () => ReadonlyArray<ClaudeFlagSettings>;
  readonly selectionWrites: () => ReadonlyArray<{ readonly model: string } | ClaudeFlagSettings>;
  readonly permissionModeWrites: () => ReadonlyArray<PermissionMode>;
  readonly renames: () => ReadonlyArray<string>;
  readonly stoppedTaskIds: () => ReadonlyArray<string>;
  readonly closeCount: () => number;
  readonly forkCalls: () => ReadonlyArray<ClaudeAdapter.ClaudeAgentSdkSessionForkInput>;
}

type StreamEntry =
  | { readonly _tag: "Message"; readonly message: SDKMessage }
  | { readonly _tag: "Fail"; readonly error: ClaudeAdapter.ClaudeAgentSdkQueryRunnerError }
  | { readonly _tag: "End" };

interface ProcessSlot {
  readonly queue: Queue.Queue<StreamEntry>;
  readonly exited: Deferred.Deferred<void>;
}

function extractPromptText(message: SDKUserMessage): string {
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

export const makeFakeClaudeQueryRunner = Effect.fn("ClaudeQueryFake.make")(function* (
  options: FakeClaudeQueryOptions = {},
): Effect.fn.Return<
  {
    readonly runner: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape;
    readonly layer: Layer.Layer<ClaudeAdapter.ClaudeAgentSdkQueryRunner>;
    readonly controller: FakeClaudeQueryController;
  },
  never,
  Scope.Scope
> {
  const sessionId = options.sessionId ?? DEFAULT_SESSION_ID;
  const model = options.model ?? DEFAULT_MODEL;
  const fibers = yield* FiberSet.make();

  const processes: Array<ProcessSlot> = [];
  const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
  const openedInputs: Array<ClaudeAdapter.ClaudeAgentSdkQueryOpenInput> = [];
  const offers: Array<SDKUserMessage> = [];
  const modelWrites: Array<string> = [];
  const flagSettingsWrites: Array<ClaudeFlagSettings> = [];
  const selectionWrites: Array<{ readonly model: string } | ClaudeFlagSettings> = [];
  const permissionModeWrites: Array<PermissionMode> = [];
  const renames: Array<string> = [];
  const stoppedTaskIds: Array<string> = [];
  const forkCalls: Array<ClaudeAdapter.ClaudeAgentSdkSessionForkInput> = [];
  let interruptCount = 0;
  let closes = 0;
  let callbackCounter = 0;

  const resolveProcess = (processIndex?: number): ProcessSlot => {
    const slot = processIndex === undefined ? processes.at(-1) : processes.at(processIndex);
    if (slot === undefined) {
      throw new Error(
        `FakeClaudeQuery: no opened process at index ${String(processIndex ?? -1)} (opened=${processes.length})`,
      );
    }
    return slot;
  };

  const offerEntry = (entry: StreamEntry, processIndex?: number): Effect.Effect<void> =>
    Effect.suspend(() =>
      Queue.offer(resolveProcess(processIndex).queue, entry).pipe(Effect.asVoid),
    );

  const endSlot = (processIndex?: number) =>
    Effect.suspend(() => {
      const slot = resolveProcess(processIndex);
      return Deferred.succeed(slot.exited, undefined).pipe(
        Effect.andThen(Queue.offer(slot.queue, { _tag: "End" })),
        Effect.asVoid,
      );
    });

  const controller: FakeClaudeQueryController = {
    sessionId,
    processCount: () => processes.length,
    emit: (message, processIndex) => offerEntry({ _tag: "Message", message }, processIndex),
    emitTo: (processIndex, message) => offerEntry({ _tag: "Message", message }, processIndex),
    emitAll: (messages, processIndex) =>
      Effect.forEach(
        messages,
        (message) => offerEntry({ _tag: "Message", message }, processIndex),
        { discard: true },
      ),
    emitAndWait: Effect.fn("ClaudeQueryFake.emitAndWait")(function* (
      message: SDKMessage,
      processIndex?: number,
    ) {
      const processed = yield* Deferred.make<void>();
      processedMessages.set(message, processed);
      yield* offerEntry({ _tag: "Message", message }, processIndex);
      yield* Deferred.await(processed);
    }),
    emitInit: (overrides = {}, processIndex) =>
      Effect.suspend(() =>
        offerEntry(
          {
            _tag: "Message",
            message: ClaudeSdkFrames.init({
              session_id: sessionId,
              model,
              cwd: openedInputs.at(-1)?.options.cwd ?? process.cwd(),
              ...overrides,
            }),
          },
          processIndex,
        ),
      ),
    emitAssistantText: (text, messageId, processIndex) =>
      offerEntry(
        {
          _tag: "Message",
          message: ClaudeSdkFrames.assistantText(text, {
            sessionId,
            model,
            ...(messageId === undefined ? {} : { messageId }),
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        },
        processIndex,
      ),
    emitResult: (overrides = {}, processIndex) =>
      offerEntry(
        {
          _tag: "Message",
          message: ClaudeSdkFrames.result({
            sessionId,
            result: overrides.result ?? "Done",
            usage: { input_tokens: 10, output_tokens: 5 },
            ...overrides,
          }),
        },
        processIndex,
      ),
    schedule: (effect) =>
      FiberSet.run(fibers)(
        Effect.yieldNow.pipe(
          Effect.andThen(effect),
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const squashed = Cause.squash(cause);
            const error = isClaudeRunnerError(squashed)
              ? squashed
              : new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({
                  method: "schedule",
                  cause: squashed,
                });
            return offerEntry({ _tag: "Fail", error });
          }),
        ),
      ).pipe(Effect.asVoid),
    failProcess: (processIndex, error) => offerEntry({ _tag: "Fail", error }, processIndex),
    failStream: (error) => offerEntry({ _tag: "Fail", error }),
    endProcess: (processIndex) => endSlot(processIndex),
    endStream: endSlot(),
    requestToolPermission: (input) =>
      Effect.suspend(() => {
        const canUseTool = openedInputs.at(-1)?.options.canUseTool;
        if (canUseTool === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.canUseTool");
        const id = input.toolUseID ?? `toolu_fake_${++callbackCounter}`;
        return Effect.promise((fiberSignal) =>
          canUseTool(input.toolName, input.toolInput, {
            signal: input.signal ?? fiberSignal,
            toolUseID: id,
            requestId: input.requestId ?? `req-${id}`,
            ...defined({
              decisionReason: input.decisionReason,
              matchedAskRule: input.matchedAskRule,
              suggestions: input.suggestions,
              suppressAlwaysAllowRule: input.suppressAlwaysAllowRule,
              description: input.description,
              agentID: input.agentID,
            }),
          } as CanUseToolOptions),
        );
      }),
    requestUserDialog: (request, dialogOptions = {}) =>
      Effect.suspend(() => {
        const onUserDialog = openedInputs.at(-1)?.options.onUserDialog;
        if (onUserDialog === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.onUserDialog");
        return Effect.promise((fiberSignal) =>
          onUserDialog(request, {
            signal: dialogOptions.signal ?? fiberSignal,
            requestId: dialogOptions.requestId ?? `dialog-fake-${++callbackCounter}`,
          }),
        );
      }),
    requestElicitation: (request, elicitOptions = {}) =>
      Effect.suspend(() => {
        const onElicitation = openedInputs.at(-1)?.options.onElicitation;
        if (onElicitation === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.onElicitation");
        return Effect.promise((fiberSignal) =>
          onElicitation(request, {
            signal: elicitOptions.signal ?? fiberSignal,
            requestId: elicitOptions.requestId ?? `elicit-fake-${++callbackCounter}`,
          }),
        );
      }),
    openedInputs: () => openedInputs.slice(),
    latestOptions: () => openedInputs.at(-1)?.options,
    offers: () => offers.slice(),
    promptUuid: (index) => {
      const uuid = offers[index]?.uuid;
      if (uuid === undefined) throw new Error(`Expected offered prompt #${index} to carry a uuid.`);
      return uuid;
    },
    interrupts: () => interruptCount,
    modelWrites: () => modelWrites.slice(),
    flagSettingsWrites: () => flagSettingsWrites.slice(),
    selectionWrites: () => selectionWrites.slice(),
    permissionModeWrites: () => permissionModeWrites.slice(),
    renames: () => renames.slice(),
    stoppedTaskIds: () => stoppedTaskIds.slice(),
    closeCount: () => closes,
    forkCalls: () => forkCalls.slice(),
  };

  const runner: ClaudeAdapter.ClaudeAgentSdkQueryRunnerShape = {
    allocateSessionId: options.allocateSessionId ?? Effect.succeed(sessionId),
    open: Effect.fn("ClaudeQueryFake.open")(function* (input) {
      const processIndex = processes.length;
      const queue = yield* Queue.unbounded<StreamEntry>();
      const exited = yield* Deferred.make<void>();
      processes.push({ queue, exited });
      openedInputs.push(input);

      if (options.onOpen !== undefined) yield* options.onOpen(input, controller, processIndex);
      else if (options.manual !== true) yield* controller.emitInit({}, processIndex);

      const messages: Stream.Stream<SDKMessage, ClaudeAdapter.ClaudeAgentSdkQueryRunnerError> =
        Stream.fromQueue(queue).pipe(
          Stream.takeUntil((entry) => entry._tag === "End" || entry._tag === "Fail"),
          Stream.flatMap((entry) => {
            if (entry._tag === "Fail") return Stream.fail(entry.error);
            if (entry._tag === "End") return Stream.empty;
            return Stream.make(entry.message).pipe(
              Stream.concat(
                Stream.fromEffect(
                  Effect.suspend(() => {
                    const processed = processedMessages.get(entry.message);
                    return processed === undefined
                      ? Effect.void
                      : Deferred.succeed(processed, undefined);
                  }),
                ).pipe(Stream.drain),
              ),
            );
          }),
        );

      const shouldEndOnClose =
        typeof options.closeEndsStream === "function"
          ? options.closeEndsStream(processIndex)
          : (options.closeEndsStream ?? true);

      const querySession: ClaudeAdapter.ClaudeAgentSdkQuerySession = {
        messages,
        offer: Effect.fn("ClaudeQueryFake.offer")(function* (message, onQueued) {
          offers.push(message);
          if (options.onOffer !== undefined) {
            yield* options.onOffer(message, controller, processIndex);
            onQueued?.();
            return;
          }
          onQueued?.();
          if (options.manual !== true) {
            const text = extractPromptText(message);
            yield* controller.emitAssistantText(`Reply to: ${text}`, undefined, processIndex);
            yield* controller.emitResult({ result: `Reply to: ${text}` }, processIndex);
          }
        }),
        setModel: (nextModel) =>
          Effect.sync(() => {
            modelWrites.push(nextModel);
            selectionWrites.push({ model: nextModel });
          }).pipe(
            Effect.andThen(
              options.onSetModel?.(nextModel, controller, processIndex) ?? Effect.void,
            ),
          ),
        applyFlagSettings: (settings) =>
          Effect.sync(() => {
            flagSettingsWrites.push(settings);
            selectionWrites.push(settings);
          }).pipe(
            Effect.andThen(
              options.onApplyFlagSettings?.(settings, controller, processIndex) ?? Effect.void,
            ),
          ),
        setPermissionMode: (mode) =>
          Effect.sync(() => {
            permissionModeWrites.push(mode);
          }).pipe(
            Effect.andThen(
              options.onSetPermissionMode?.(mode, controller, processIndex) ?? Effect.void,
            ),
          ),
        renameSession: (title) =>
          Effect.sync(() => {
            renames.push(title);
          }).pipe(
            Effect.andThen(
              options.onRenameSession?.(title, controller, processIndex) ?? Effect.void,
            ),
          ),
        backgroundTasks: (toolUseId) =>
          options.onBackgroundTasks?.(toolUseId, controller, processIndex) ?? Effect.succeed(false),
        stopTask: (taskId) =>
          Effect.sync(() => {
            stoppedTaskIds.push(taskId);
          }).pipe(
            Effect.andThen(options.onStopTask?.(taskId, controller, processIndex) ?? Effect.void),
          ),
        lostStdioRoute: options.mcp?.lostStdioRoute ?? (() => false),
        mcpServerStatus: options.mcp?.mcpServerStatus ?? Effect.succeed([]),
        readMcpResource:
          options.mcp?.readMcpResource ??
          (() => Effect.die("ClaudeQueryFake: unexpected readMcpResource")),
        mcpAuthenticate: () => Effect.succeed(null),
        mcpSubmitOAuthCallbackUrl: () => Effect.void,
        reconnectMcpServer: () => Effect.void,
        callMcpTool:
          options.mcp?.callMcpTool ?? (() => Effect.die("ClaudeQueryFake: unexpected callMcpTool")),
        listPermissionRules: options.mcp?.listPermissionRules ?? Effect.succeed([]),
        ...(options.usesOAuthToken && { usesOAuthToken: options.usesOAuthToken }),
        ...(options.mcp?.unavailableMcpServers === undefined
          ? {}
          : { unavailableMcpServers: options.mcp.unavailableMcpServers }),
        interrupt: Effect.suspend(() => {
          interruptCount += 1;
          return options.onInterrupt?.(controller, processIndex) ?? Effect.void;
        }),
        close: Effect.suspend(() => {
          closes += 1;
          const finish = shouldEndOnClose ? controller.endProcess(processIndex) : Effect.void;
          return options.onClose !== undefined
            ? options.onClose(controller, processIndex).pipe(Effect.andThen(finish))
            : finish;
        }),
        exited: Deferred.await(exited),
        hasListeningServer: options.hasListeningServer ?? Effect.succeed(false),
        ...(options.hasWindowsShellProcess === undefined
          ? {}
          : { hasWindowsShellProcess: options.hasWindowsShellProcess }),
      };
      return querySession;
    }),
    forkSession: (input) =>
      Effect.sync(() => {
        forkCalls.push(input);
      }).pipe(
        Effect.andThen(
          options.onForkSession?.(input) ?? Effect.die("ClaudeQueryFake: unexpected forkSession"),
        ),
      ),
    subagentLaunchToolUseId: options.subagentLaunchToolUseId ?? (() => Effect.succeed(null)),
    subagentModel: options.subagentModel ?? (() => Effect.succeed(null)),
    assertComplete: Effect.void,
  };

  return {
    runner,
    layer: Layer.succeed(ClaudeAdapter.ClaudeAgentSdkQueryRunner, runner),
    controller,
  };
});

export const claudeRunnerError = (method: string, message: string) =>
  new ClaudeAdapter.ClaudeAgentSdkQueryRunnerError({ method, cause: new Error(message) });
