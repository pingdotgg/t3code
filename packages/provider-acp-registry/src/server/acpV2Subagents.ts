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
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
  }),
);

// ACP v2 subagent_update and session_message updates, which the SDK leaves undecoded.
export function extractAcpV2SubagentSessionEvent(
  notification: AcpSchema.SessionNotification,
): AcpSubagentSessionEvent | undefined {
  const update = notification.update;
  if (update.sessionUpdate !== "_t3_unknown") return;
  if (update.originalSessionUpdate === "subagent_update") {
    const child = decodeChildState(update.raw);
    if (Option.isNone(child)) return;
    const { sessionId, state } = child.value;
    // Only running, requires_action and idle report activity; any other state (none, "unknown",
    // an agent's own value) changes just the parent link.
    if (state == null || !["running", "requires_action", "idle"].includes(state.state)) {
      return { type: "state", childSessionId: sessionId, parentSessionId: notification.sessionId };
    }
    const unfinishedMessage = acpUnfinishedStopMessage(state.stopReason);
    return {
      type: "state",
      childSessionId: sessionId,
      parentSessionId: notification.sessionId,
      status:
        state.state === "running" || state.state === "requires_action"
          ? "running"
          : state.stopReason === "error" || unfinishedMessage !== undefined
            ? "failed"
            : state.stopReason === "cancelled"
              ? "cancelled"
              : "completed",
      result: state.error?.message ?? unfinishedMessage ?? null,
    };
  }
  if (update.originalSessionUpdate === "session_message") {
    const delegation = decodeDelegation(update.raw);
    if (Option.isNone(delegation)) return;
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
