import type { RuntimeMode } from "@t3tools/contracts";
import type * as AcpSchema from "effect-acp/compat";
import type {
  AcpSessionModeState,
  AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import type { AcpAdapterSubagentUpdate } from "@t3tools/provider-acp/server/adapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function normalizeDevinSessionUpdate(
  notification: AcpSchema.SessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  const meta = record("_meta" in update ? update._meta : undefined);
  const parentAgentId = record(meta?.["cognition.ai/subagent_context"])?.parentAgentId;
  const routed =
    typeof parentAgentId === "string" && parentAgentId !== "root"
      ? { ...notification, sessionId: parentAgentId }
      : notification;
  const messageId = meta?.["cognition.ai/streamingMessageId"];
  if (
    (update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk") &&
    typeof messageId === "string"
  ) {
    return { ...routed, update: { ...update, messageId } };
  }
  return routed;
}

export function normalizeDevinToolCall(tool: AcpToolCallState): AcpToolCallState {
  const name = record(tool.data.meta)?.["cognition.ai/inferenceToolName"];
  return typeof name === "string" && (!tool.title || tool.title === "Tool")
    ? { ...tool, title: name }
    : tool;
}

export function extractDevinSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const meta = record(tool.data.meta);
  const completed = record(meta?.["cognition.ai/subagent_completed"]);
  const started = record(meta?.["cognition.ai/subagent_started"]);
  const data = completed ?? started;
  if (typeof data?.agentId !== "string") return undefined;
  return {
    nativeTaskId: data.agentId,
    childSessionId: data.agentId,
    prompt: typeof started?.task === "string" ? started.task : "",
    title: typeof started?.title === "string" ? started.title : null,
    model: typeof started?.model === "string" ? started.model : null,
    status: completed ? (completed.success === false ? "failed" : "completed") : "running",
    result: typeof completed?.summary === "string" ? completed.summary : null,
  };
}

// Devin invokes skills as `/name`; T3 composers insert `$name`.
export function rewriteDevinSkillMentions(text: string, skillNames: ReadonlySet<string>): string {
  return text.replace(SKILL_MENTION_PATTERN, (match, prefix: string, name: string) =>
    skillNames.has(name) ? `${prefix}/${name}` : match,
  );
}

// Devin's plan exit offers several allow_once options in no promised order; T3 never answers with bypass.
export function devinAnswerablePermissionOptions(
  request: AcpSchema.RequestPermissionRequest,
): ReadonlyArray<AcpSchema.PermissionOption> {
  return request.options.filter((option) => option.optionId.trim() !== "plan_bypass");
}

// Devin denies a background subagent's unapproved tools itself instead of asking T3, so Full
// access needs Devin's bypass mode. Only "Code" is swapped; Ask, Smart and Plan picks stay.
export function devinSessionModeForPolicy(
  policy: { readonly runtimeMode: RuntimeMode },
  modeState: AcpSessionModeState | undefined,
): string | undefined {
  const [from, to] =
    policy.runtimeMode === "full-access" ? ["accept-edits", "bypass"] : ["bypass", "accept-edits"];
  return modeState?.currentModeId === from &&
    modeState.availableModes.some((mode) => mode.id === to)
    ? to
    : undefined;
}
