import type { ProviderApprovalOption } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterV2ExtensionContext,
  AcpAdapterV2Flavor,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";

// The opt-in raw feed identifies each chunk by the preceding assistant.*_delta task call id.

const COPILOT_META_KEY = "github.com/copilot";
const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";
const COPILOT_STEER_METHOD = "_session/steering";

const decodeCopilotSteeringCapability = Schema.decodeUnknownOption(
  Schema.Struct({ steering: Schema.Struct({ supported: Schema.Literal(true) }) }),
);

const decodeCopilotSteeringResult = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("injected") }),
    Schema.Struct({ outcome: Schema.Literal("promptRequired") }),
  ]),
);

/**
 * Copilot advertises `_meta.steering.supported` on `initialize` and accepts
 * `_session/steering` content blocks while a turn is running; `promptRequired` declines so
 * orchestration falls back to a normal `session/prompt`.
 */
export const copilotSteering: NonNullable<AcpAdapterV2Flavor["steering"]> = {
  supported: (initializeResult) =>
    Option.isSome(decodeCopilotSteeringCapability(initializeResult._meta)),
  send: (runtime, sessionId, text, images) => {
    const prompt: Array<AcpSchema.ContentBlock> = [
      ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
      ...images,
    ];
    if (prompt.length === 0) {
      return Effect.fail(
        new AcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: "Copilot steering requires text or image content.",
          method: COPILOT_STEER_METHOD,
        }),
      );
    }
    return runtime.request(COPILOT_STEER_METHOD, { sessionId, prompt }).pipe(
      Effect.flatMap((result) =>
        Option.match(decodeCopilotSteeringResult(result), {
          onSome: (decoded) =>
            Effect.succeed(
              decoded.outcome === "promptRequired" ? { declined: true as const } : undefined,
            ),
          onNone: () =>
            Effect.fail(
              new AcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: "Copilot did not accept the steering message.",
                method: COPILOT_STEER_METHOD,
                data: result,
              }),
            ),
        }),
      ),
    );
  },
};

export const copilotClientCapabilitiesMeta = {
  [COPILOT_META_KEY]: {
    interactive: true,
    events: [
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "assistant.message_delta",
      "assistant.reasoning_delta",
      "session.compaction_complete",
      "assistant.turn_start",
      "assistant.idle",
      "session.idle",
      "tool.execution_start",
    ],
  },
};

export function isCopilotReadOnlyShellPermission(
  request: AcpSchema.RequestPermissionRequest,
): boolean {
  return (
    request.toolCall.kind === "execute" &&
    record(record(request._meta)?.[COPILOT_META_KEY])?.readOnly === true
  );
}

/**
 * Copilot keeps `toolCall.kind: "execute"` on manual-mode read-only shell requests; treat them as
 * reads when policy does not require explicit approval, while keeping `approval-required` asking.
 */
export function copilotPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: AcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const requiresApproval =
    policy.approvalPolicy === undefined
      ? policy.runtimeMode === "approval-required"
      : policy.approvalPolicy !== "never";
  if (
    !requiresApproval &&
    isCopilotReadOnlyShellPermission(request) &&
    request.options.some((option) => option.kind === "allow_once")
  ) {
    return acpPermissionDisposition(policy, {
      ...request,
      toolCall: { ...request.toolCall, kind: "read" },
    });
  }
  return acpPermissionDisposition(policy, request);
}

/**
 * Omit session-scoped approval choices when Copilot only offers single-run approval (such as
 * manual-mode read-only shell requests); return `undefined` for standard three-choice requests so
 * clients keep their translated defaults.
 */
export function copilotApprovalOptions(
  request: AcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> | undefined {
  const has = (kind: AcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind);
  const hasAllowOnce = has("allow_once");
  const hasAllowAlways = has("allow_always");
  const hasRejectOnce = has("reject_once");
  if (hasAllowOnce && hasAllowAlways && hasRejectOnce) {
    return undefined;
  }
  return [
    ...(hasAllowOnce ? [{ decision: "accept", label: "Allow once" } as const] : []),
    ...(hasAllowAlways ? [{ decision: "acceptForSession", label: "Always allow" } as const] : []),
    ...(hasRejectOnce ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

/** Copilot keeps failing every prompt with these until its process is replaced. */
const COPILOT_LOST_SESSION_MARKERS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];

export function isCopilotLostSessionError(error: unknown): boolean {
  if (!isAcpRequestError(error) || error.method !== "session/prompt" || error.code !== -32603) {
    return false;
  }
  // Older Copilot reports the cause in data.details; its native ACP layer (1.0.105) in the message.
  return [error.errorMessage, record(error.data)?.details].some(
    (text) =>
      typeof text === "string" &&
      COPILOT_LOST_SESSION_MARKERS.some((marker) => text.includes(marker)),
  );
}

const CopilotSessionEvent = Schema.Struct({
  sessionId: Schema.String,
  type: Schema.String,
  agentId: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const childSessionId = (taskToolCallId: string) => `copilot-task:${taskToolCallId}`;

// Copilot's tool_call reports MCP calls and glob/grep as kind "read" under a flattened title.
type CopilotToolIdentity =
  | { readonly kind: "mcp"; readonly server: string; readonly tool: string }
  | { readonly kind: "search" };

const COPILOT_SEARCH_TOOLS = new Set(["glob", "grep", "rg"]);

interface CopilotSessionAttribution {
  delta: { readonly kind: string; readonly text: string; readonly task?: string } | undefined;
  readonly taskByAgentId: Map<string, string>;
  readonly toolIdentityByCallId: Map<string, CopilotToolIdentity>;
}

function copilotToolIdentity(data: Record<string, unknown>): CopilotToolIdentity | undefined {
  const server = typeof data.mcpServerName === "string" ? data.mcpServerName.trim() : "";
  const tool = typeof data.mcpToolName === "string" ? data.mcpToolName.trim() : "";
  if (server.length > 0 && tool.length > 0) return { kind: "mcp", server, tool };
  return typeof data.toolName === "string" && COPILOT_SEARCH_TOOLS.has(data.toolName)
    ? { kind: "search" }
    : undefined;
}

export function makeCopilotSubagentRouting() {
  const sessionsByRuntime = new WeakMap<object, Map<string, CopilotSessionAttribution>>();
  const session = (sessions: Map<string, CopilotSessionAttribution>, sessionId: string) => {
    let current = sessions.get(sessionId);
    if (current === undefined) {
      current = { delta: undefined, taskByAgentId: new Map(), toolIdentityByCallId: new Map() };
      sessions.set(sessionId, current);
    }
    return current;
  };
  const release = (
    sessions: Map<string, CopilotSessionAttribution>,
    sessionId: string,
    current: CopilotSessionAttribution,
  ) => {
    if (
      current.delta === undefined &&
      current.taskByAgentId.size === 0 &&
      current.toolIdentityByCallId.size === 0
    ) {
      sessions.delete(sessionId);
    }
  };

  const registerExtensions = (context: AcpAdapterV2ExtensionContext) => {
    const runtimeSessions = new Map<string, CopilotSessionAttribution>();
    sessionsByRuntime.set(context.runtime, runtimeSessions);
    return context.runtime.handleExtNotification(
      COPILOT_SESSION_EVENT,
      CopilotSessionEvent,
      (event) => {
        const data = event.data ?? {};
        switch (event.type) {
          case "assistant.message_delta":
          case "assistant.reasoning_delta": {
            if (typeof data.deltaContent !== "string") return Effect.void;
            const current = session(runtimeSessions, event.sessionId);
            // Copilot 1.0.114+ names a subagent's deltas only by agentId, without parentToolCallId.
            const task =
              typeof data.parentToolCallId === "string"
                ? data.parentToolCallId
                : event.agentId === undefined
                  ? undefined
                  : current.taskByAgentId.get(event.agentId);
            current.delta = {
              kind: event.type,
              text: data.deltaContent,
              ...(task === undefined ? {} : { task }),
            };
            return Effect.void;
          }
          case "subagent.started": {
            if (event.agentId !== undefined && typeof data.toolCallId === "string") {
              session(runtimeSessions, event.sessionId).taskByAgentId.set(
                event.agentId,
                data.toolCallId,
              );
            }
            return Effect.void;
          }
          case "tool.execution_start": {
            const identity = copilotToolIdentity(data);
            if (identity !== undefined && typeof data.toolCallId === "string") {
              session(runtimeSessions, event.sessionId).toolIdentityByCallId.set(
                data.toolCallId,
                identity,
              );
            }
            return Effect.void;
          }
          case "subagent.completed":
          case "subagent.failed": {
            const current = runtimeSessions.get(event.sessionId);
            if (current !== undefined && event.agentId !== undefined) {
              current.taskByAgentId.delete(event.agentId);
              release(runtimeSessions, event.sessionId, current);
            }
            if (typeof data.toolCallId !== "string") return Effect.void;
            // Background tasks end only here; their tool call settles at launch.
            return context.finishSubagent({
              sessionId: event.sessionId,
              childSessionId: childSessionId(data.toolCallId),
              status: event.type === "subagent.failed" ? "failed" : "completed",
              result: typeof data.error === "string" ? data.error : null,
            });
          }
          // Copilot sends no ACP compaction_update; agentId marks a subagent's own compaction.
          // Older Copilot builds report a successful compaction without `outcome`.
          case "session.compaction_complete": {
            if (
              event.agentId !== undefined ||
              data.success !== true ||
              (data.outcome !== undefined && data.outcome !== "applied")
            ) {
              return Effect.void;
            }
            return context.markSessionCompacted(event.sessionId);
          }
          // Copilot holds session/prompt while an attached async shell runs (github/copilot-cli#5293).
          case "assistant.turn_start":
          case "assistant.idle": {
            if (event.agentId !== undefined || data.aborted === true) return Effect.void;
            return context.reportForegroundWork({
              sessionId: event.sessionId,
              state: event.type === "assistant.idle" ? "idle" : "running",
            });
          }
          // session.idle fires once the whole session (including attached shells) is quiescent,
          // including after an aborted turn when no background work survived.
          case "session.idle": {
            if (event.agentId !== undefined) return Effect.void;
            return context.reportSessionIdle(event.sessionId);
          }
          default:
            return Effect.void;
        }
      },
    );
  };

  const normalizeSessionUpdate = (
    notification: AcpSchema.SessionNotification,
    runtime: object,
  ): AcpSchema.SessionNotification => {
    const update = notification.update;
    const sessions = sessionsByRuntime.get(runtime);
    const current = sessions?.get(notification.sessionId);
    if (current === undefined) return notification;
    let task: string | undefined;
    let normalized = notification;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk"
    ) {
      const delta = current.delta;
      current.delta = undefined;
      release(sessions!, notification.sessionId, current);
      const kind =
        update.sessionUpdate === "agent_message_chunk"
          ? "assistant.message_delta"
          : "assistant.reasoning_delta";
      if (
        delta?.kind === kind &&
        update.content.type === "text" &&
        update.content.text === delta.text
      ) {
        task = delta.task;
      }
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const agentId = record(record(update._meta)?.[COPILOT_META_KEY])?.agentId;
      task = typeof agentId === "string" ? current.taskByAgentId.get(agentId) : undefined;
      const identity = current.toolIdentityByCallId.get(update.toolCallId);
      if (identity !== undefined) {
        if (update.status === "completed" || update.status === "failed") {
          current.toolIdentityByCallId.delete(update.toolCallId);
          release(sessions!, notification.sessionId, current);
        }
        normalized = {
          ...notification,
          update:
            identity.kind === "search"
              ? { ...update, kind: "search" }
              : {
                  ...update,
                  _meta: { ...update._meta, serverId: identity.server, toolName: identity.tool },
                },
        };
      }
    }
    return task === undefined ? normalized : { ...normalized, sessionId: childSessionId(task) };
  };

  return { registerExtensions, normalizeSessionUpdate };
}

export function extractCopilotSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterV2SubagentUpdate | undefined {
  const input = record(tool.data.rawInput);
  if (typeof input?.agent_type !== "string" || typeof input.prompt !== "string") return undefined;
  const output = record(tool.data.rawOutput)?.content;
  const background = input.mode === "background";
  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status === "completed" && !background
        ? "completed"
        : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: childSessionId(tool.toolCallId),
    prompt: input.prompt,
    title: typeof input.description === "string" ? input.description : null,
    model: typeof input.model === "string" ? input.model : null,
    status,
    result: status !== "running" && typeof output === "string" ? output : null,
  };
}
