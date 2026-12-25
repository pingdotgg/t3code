import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  withMessageSenderNote,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return taskIds.length === 1
    ? `Delegated task finished. Read the result with task_status ${JSON.stringify({ taskId: taskIds[0] })}`
    : `Delegated tasks finished. Call task_status once per taskId in ${JSON.stringify(taskIds)}`;
}

type PromptMessage =
  | OrchestrationV2ConversationMessage
  | Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

/**
 * Whether the provider gets this message beside the prompt: a delegated result, or another thread's
 * message unless it opens this thread, where it is the thread's task. Commands and skill mentions
 * at the start get no sender note and must reach the provider as sent.
 */
export function isAgentContextMessage(
  message: PromptMessage,
  session: ProviderAdapterSessionRuntime,
  opensThread: boolean,
): boolean {
  if (session.takesAgentMessagesAsContext !== true) return false;
  if ("delegatedCompletion" in message && message.delegatedCompletion !== undefined) return true;
  return (
    !opensThread &&
    message.createdBy === "agent" &&
    (message.senderThreadId !== undefined || message.linkedSender !== undefined) &&
    withMessageSenderNote(message, message.text) !== message.text
  );
}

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

/** `text` is the message as the provider would read it in a prompt. */
export function agentContextMessage(message: PromptMessage, text: string) {
  if ("delegatedCompletion" in message && message.delegatedCompletion !== undefined) {
    return { text, reference: delegatedCompletionText(message.delegatedCompletion.taskIds) };
  }
  const reference = threadMessageReference(message);
  // t3_thread_read returns the stored text without attached composer records.
  return message.context?.records.length || reference.length >= message.text.length
    ? { text, reference: text }
    : { text, reference: withMessageSenderNote(message, reference) };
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
