import type * as EffectAcpSchema from "effect-acp/compat";

/** Enough for a long build log; older output scrolls away, as in a terminal. */
const MAX_RUNNING_OUTPUT_CHARS = 262_144;

/**
 * Bob Shell 2.1.0 streams a running command's output as one `tool_call_update`
 * per chunk, each carrying only the new text, where ACP has `content` replace
 * what came before. This joins the chunks so the running call shows all of its
 * output. The call's final update carries the full result and passes through.
 */
export function makeBobCommandOutputAccumulator() {
  const running = new Map<string, string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification => {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    const key = `${notification.sessionId}\n${update.toolCallId}`;
    if (
      update.sessionUpdate === "tool_call" ||
      update.status === "completed" ||
      update.status === "failed"
    ) {
      running.delete(key);
      return notification;
    }
    const content = update.content;
    if (content === undefined || content === null || content.length === 0) return notification;
    const chunks: Array<string> = [];
    for (const entry of content) {
      if (entry.type !== "content" || entry.content.type !== "text") return notification;
      chunks.push(entry.content.text);
    }
    const joined = `${running.get(key) ?? ""}${chunks.join("")}`;
    const text =
      joined.length > MAX_RUNNING_OUTPUT_CHARS
        ? joined.slice(joined.length - MAX_RUNNING_OUTPUT_CHARS)
        : joined;
    running.set(key, text);
    return {
      ...notification,
      update: { ...update, content: [{ type: "content", content: { type: "text", text } }] },
    };
  };
}
