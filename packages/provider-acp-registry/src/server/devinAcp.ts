import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterV2Flavor,
  AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";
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
): AcpAdapterV2SubagentUpdate | undefined {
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

const DevinCompactionNotice = Schema.Struct({ sessionId: Schema.String, status: Schema.String });

/**
 * Devin answers `/compact` before it summarizes and reports the outcome through
 * `_cognition.ai/compaction`, so the turn waits for that notice and the next message queues behind
 * it instead of cancelling it. No notice within 2 seconds means there was nothing to compact.
 */
export const devinCompactSession: NonNullable<AcpAdapterV2Flavor["compactSession"]> = {
  supported: () => true,
  compact: Effect.fn("devinCompactSession")(function* (runtime, sessionId) {
    const statuses = yield* Queue.unbounded<string>();
    yield* runtime.handleExtNotification("_cognition.ai/compaction", DevinCompactionNotice, (n) =>
      n.sessionId === sessionId ? Effect.asVoid(Queue.offer(statuses, n.status)) : Effect.void,
    );
    const terminal = (status: string): Effect.Effect<string> =>
      status === "started"
        ? Effect.flatMap(Queue.take(statuses), terminal)
        : Effect.succeed(status);
    const { stopReason } = yield* runtime.prompt({ prompt: [{ type: "text", text: "/compact" }] });
    const first =
      stopReason === "end_turn"
        ? Option.getOrElse(
            yield* Effect.timeoutOption(Queue.take(statuses), "2 seconds"),
            () => "completed",
          )
        : stopReason;
    const outcome = yield* Effect.timeoutOption(terminal(first), "10 minutes");
    if (Option.getOrElse(outcome, () => "timeout") !== "completed") {
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Devin could not compact the conversation.",
        method: "_cognition.ai/compaction",
      });
    }
  }),
};
