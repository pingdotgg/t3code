import * as Schema from "effect/Schema";

import { MessageId, ThreadId } from "../baseSchemas.ts";

/** Prefix on `messageId` for silent system triggers hidden from Chat and Classic timelines. */
export const SILENT_TRIGGER_MESSAGE_ID_PREFIX = "message:silent:" as const;

export function isSilentTriggerMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(SILENT_TRIGGER_MESSAGE_ID_PREFIX);
}

export function silentTriggerMessageId(base: MessageId): MessageId {
  return isSilentTriggerMessageId(base)
    ? base
    : MessageId.make(`${SILENT_TRIGGER_MESSAGE_ID_PREFIX}${base}`);
}

export function isHiddenSilentUserMessage(message: {
  readonly role: string;
  readonly id: string;
}): boolean {
  return message.role === "user" && isSilentTriggerMessageId(message.id);
}

export function isHiddenSilentSteerTurnItem(item: {
  readonly type: string;
  readonly messageId?: string | null | undefined;
  readonly inputIntent?: string | null | undefined;
}): boolean {
  return (
    item.type === "user_message" &&
    isSilentTriggerMessageId(item.messageId) &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
  );
}

export const IdleOnlySkipReason = Schema.Literals([
  "deleted",
  "archived",
  "settled",
  "snoozed",
  "queued_run",
  "live_run",
  "pending_request",
  "worktree_missing",
  "worktree_preparing",
  "provider_disabled",
  "usage_limit",
]);
export type IdleOnlySkipReason = typeof IdleOnlySkipReason.Type;

export const ThreadSendOptionFields = {
  idleOnly: Schema.optional(
    Schema.Boolean.annotate({
      description: "Start only when idle; skip otherwise without queueing.",
    }),
  ),
  silent: Schema.optional(
    Schema.Boolean.annotate({
      description: "Hide trigger from Chat and Classic timelines.",
    }),
  ),
} as const;

export const ThreadSendCommandFields = {
  /** Start only when the thread is idle under lock; skip without creating a message or run. */
  idleOnly: Schema.optional(Schema.Literal(true)),
} as const;

/** An FYI forwarded to an external handler; no run exists. */
export const OrchestratorMcpThreadSendHeldResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  messageId: MessageId,
  delivery: Schema.Literal("held"),
});
export type OrchestratorMcpThreadSendHeldResult = typeof OrchestratorMcpThreadSendHeldResult.Type;

/** An idle-only send skipped because the thread was busy or ineligible. */
export const OrchestratorMcpThreadSendSkippedResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  delivery: Schema.Literal("skipped"),
  reason: IdleOnlySkipReason,
});
export type OrchestratorMcpThreadSendSkippedResult =
  typeof OrchestratorMcpThreadSendSkippedResult.Type;
