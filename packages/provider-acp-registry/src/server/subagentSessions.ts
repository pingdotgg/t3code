import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import {
  acpUnfinishedStopMessage,
  type AcpSubagentSessionEvent,
} from "@t3tools/provider-acp/server/adapter";

const decodeChildState = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    title: Schema.optionalKey(Schema.NullOr(Schema.String)),
    description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    state: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          state: Schema.String,
          stopReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
          error: Schema.optionalKey(Schema.NullOr(Schema.Struct({ message: Schema.String }))),
        }),
      ),
    ),
  }),
);
const decodeDelegation = Schema.decodeUnknownOption(
  Schema.Struct({
    messageId: Schema.String,
    senderSessionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    recipientSessionId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
  }),
);

// The standard ACP v2 subagent_update and session_message updates.
export function extractAcpSubagentSessionEvent(
  notification: AcpSchema.SessionNotification,
): AcpSubagentSessionEvent | undefined {
  const update = notification.update;
  if (update.sessionUpdate !== "_t3_unknown") return;
  if (update.originalSessionUpdate === "subagent_update") {
    const child = decodeChildState(update.raw);
    if (Option.isNone(child)) return;
    const { sessionId, title, description } = child.value;
    // Only running, requires_action and idle report activity. "unknown" is not an outcome in ACP,
    // and an agent's own state value says nothing T3 can act on.
    const state = ["running", "requires_action", "idle"].includes(child.value.state?.state ?? "")
      ? child.value.state
      : null;
    const unfinishedMessage = acpUnfinishedStopMessage(state?.stopReason);
    return {
      type: "state",
      childSessionId: sessionId,
      parentSessionId: notification.sessionId,
      // An omitted or null state leaves the child's activity as it was.
      ...(state == null
        ? {}
        : {
            status:
              state.state === "running" || state.state === "requires_action"
                ? "running"
                : state.stopReason === "error" || unfinishedMessage !== undefined
                  ? "failed"
                  : state.stopReason === "cancelled"
                    ? "cancelled"
                    : "completed",
          }),
      result: state?.error?.message ?? unfinishedMessage ?? null,
      ...(title === undefined && description === undefined
        ? {}
        : { title: title ?? description ?? null }),
    };
  }
  if (update.originalSessionUpdate === "session_message") {
    const delegation = decodeDelegation(update.raw);
    if (Option.isNone(delegation)) return;
    const { senderSessionId, recipientSessionId } = delegation.value;
    // Only a message the child received delegates to it, not one it sent.
    if (
      senderSessionId === notification.sessionId ||
      (recipientSessionId != null && recipientSessionId !== notification.sessionId)
    )
      return {
        type: "message",
        senderSessionId: senderSessionId ?? null,
        recipientSessionId: recipientSessionId ?? null,
      };
    return {
      type: "delegation",
      childSessionId: notification.sessionId,
      parentSessionId: delegation.value.senderSessionId ?? null,
      delegationId: delegation.value.messageId,
      prompt: delegation.value.content
        .flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : []))
        .join("\n"),
    };
  }
}
