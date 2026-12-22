import {
  latestProviderTurnForAttempt,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  withMessageSenderNote,
} from "@t3tools/contracts";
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

// Codex loads a skill named in user input and none named in tool output, so a scheduled prompt
// with any `$name` stays as sent. Wider than SKILL_MENTION_PATTERN on purpose: a missed mention
// loses the skill, a false match only keeps the text inline.
const SKILL_SIGIL = /\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z]/u;

/**
 * Another thread's message or a scheduled prompt, unless it opens the conversation: that one is
 * the task. Commands and leading skill mentions get no sender note and must reach the provider as
 * sent.
 */
function isReferencedMessage(message: PromptMessage, opensConversation: boolean) {
  return (
    !opensConversation &&
    // t3_thread_read returns the stored text without attached composer records.
    !message.context?.records.length &&
    ((message.createdBy === "agent" &&
      (message.senderThreadId !== undefined || message.linkedSender !== undefined)) ||
      (message.scheduledTaskId !== undefined && !SKILL_SIGIL.test(message.text))) &&
    withMessageSenderNote(message, message.text) !== message.text
  );
}

export function withMessageReferences<Message extends PromptMessage>(
  message: Message,
  input: {
    readonly session: ProviderAdapterSessionRuntime;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly opensConversation: boolean;
  },
): Message {
  if (input.session.prefersMessageReferences?.(input.providerThread) !== true) return message;
  if ("delegatedCompletion" in message && message.delegatedCompletion !== undefined) {
    return { ...message, text: delegatedCompletionText(message.delegatedCompletion.taskIds) };
  }
  if (!isReferencedMessage(message, input.opensConversation)) return message;
  const text = threadMessageReference(message);
  return text.length < message.text.length ? { ...message, text } : message;
}

/** The text a reference stands for, as the provider would have received it inline. */
export function referencedText(stored: PromptMessage, sent: PromptMessage): ReadonlyArray<string> {
  return sent.text === stored.text ? [] : [withMessageSenderNote(stored, stored.text)];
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
