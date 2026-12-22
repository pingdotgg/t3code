import {
  latestProviderTurnForAttempt,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RuntimeMode,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return taskIds.length === 1
    ? `Delegated task finished. Read the result with task_status ${JSON.stringify({ taskId: taskIds[0] })}`
    : `Delegated tasks finished. Call task_status once per taskId in ${JSON.stringify(taskIds)}`;
}

type PromptMessage =
  | OrchestrationV2ConversationMessage
  | Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

function threadMessageReference(message: PromptMessage): string {
  const read = {
    threadId: message.threadId,
    itemId:
      "messageId" in message
        ? message.id
        : IdAllocator.derive.userTurnItem({ messageId: message.id }),
    maxCharsPerItem: 20_000,
  };
  return `Read the message with t3_thread_read ${JSON.stringify(read)}`;
}

/**
 * Another thread's message or a scheduled prompt, unless it opens the conversation: that one is the
 * conversation's task. Commands and skill mentions get no sender note and must reach the provider as
 * sent.
 */
function isReferenceable(
  message: PromptMessage,
  opensConversation: boolean,
  runtimeMode: RuntimeMode | undefined,
) {
  const fromThread =
    message.createdBy === "agent" &&
    (message.senderThreadId !== undefined || message.linkedSender !== undefined);
  // Below Full access the read waits for an approval, and a schedule may run with nobody there.
  // Codex loads a skill only when user input names it, and t3_thread_read withholds webhook tokens.
  const scheduled = () =>
    message.scheduledTaskId !== undefined &&
    runtimeMode === "full-access" &&
    message.text.search(SKILL_MENTION_PATTERN) === -1 &&
    withoutWebhookUrlToken(message.text) === message.text;
  return (
    !opensConversation &&
    // t3_thread_read returns the stored text without attached composer records.
    !message.context?.records.length &&
    (fromThread || scheduled()) &&
    withMessageSenderNote(message, message.text) !== message.text
  );
}

export function withMessageReferences<Message extends PromptMessage>(
  message: Message,
  session: ProviderAdapterSessionRuntime,
  opensConversation: boolean,
  runtimeMode: RuntimeMode | undefined,
): Message {
  if (session.prefersMessageReferences !== true) return message;
  if ("delegatedCompletion" in message && message.delegatedCompletion !== undefined) {
    return { ...message, text: delegatedCompletionText(message.delegatedCompletion.taskIds) };
  }
  const text = threadMessageReference(message);
  return text.length < message.text.length &&
    isReferenceable(message, opensConversation, runtimeMode)
    ? { ...message, text }
    : message;
}

export function isLaunchCompletion(
  message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification">,
) {
  return (
    message.creationSource === "server" &&
    message.notification?.source.kind === "system" &&
    message.notification.source.launchedThreadId !== undefined
  );
}

export function isLaunchNoticeItem(item: OrchestrationV2TurnItem) {
  return (
    item.type === "notification" &&
    item.source.kind === "system" &&
    item.source.launchedThreadId !== undefined
  );
}

export function isUnreadSteer(item: OrchestrationV2TurnItem) {
  if (item.type === "notification") {
    return isLaunchNoticeItem(item) && item.status === "pending";
  }
  return (
    item.type === "user_message" &&
    item.status === "pending" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
  );
}

export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

/** Acceptance and receipts cannot commit atomically; reuse message ids for at-least-once delivery. */
export function isUndeliveredMailboxSteer(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  messageId: MessageId,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === messageId);
  if (message?.delegatedCompletion === undefined) return false;
  const run = projection.runs.find((candidate) => candidate.id === message.runId);
  return (
    run !== undefined &&
    run.userMessageId !== message.id &&
    (["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status) ||
      latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status ===
        "completed")
  );
}
