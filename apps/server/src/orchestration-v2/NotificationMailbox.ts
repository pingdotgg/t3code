import {
  latestProviderTurnForAttempt,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterV2SessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return taskIds.length === 1
    ? `Delegated task finished. Read the result with task_status ${JSON.stringify({ taskId: taskIds[0] })}`
    : `Delegated tasks finished. Call task_status once per taskId in ${JSON.stringify(taskIds)}`;
}

function threadMessageReference(message: OrchestrationV2ConversationMessage): string {
  const read = {
    threadId: message.threadId,
    itemId: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    maxCharsPerItem: 20_000,
  };
  return `Read the message with t3_thread_read ${JSON.stringify(read)}`;
}

/**
 * Another thread's message, unless it opens this thread: that one is the thread's task. Commands
 * and skill mentions get no sender note and must reach the provider as sent.
 */
function isThreadMessage(message: OrchestrationV2ConversationMessage, opensThread: boolean) {
  return (
    !opensThread &&
    message.createdBy === "agent" &&
    (message.senderThreadId !== undefined || message.linkedSender !== undefined) &&
    withMessageSenderNote(message, message.text) !== message.text
  );
}

export function withMessageReferences(
  message: OrchestrationV2ConversationMessage,
  session: Pick<ProviderAdapterV2SessionRuntime, "prefersMessageReferences">,
  opensThread: boolean,
): OrchestrationV2ConversationMessage {
  if (session.prefersMessageReferences !== true) return message;
  if (message.delegatedCompletion !== undefined) {
    return { ...message, text: delegatedCompletionText(message.delegatedCompletion.taskIds) };
  }
  if (!isThreadMessage(message, opensThread)) return message;
  const text = threadMessageReference(message);
  if (text.length >= message.text.length) return message;
  const { context: _context, ...rest } = message;
  return { ...rest, text };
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
