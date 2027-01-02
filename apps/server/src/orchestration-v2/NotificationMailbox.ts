import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  withMessageSenderNote,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

import { openQuestionsOpening } from "../peer/remoteQuestion.ts";

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return taskIds.length === 1
    ? `Delegated task finished. Read the result with task_status ${JSON.stringify({ taskId: taskIds[0] })}`
    : `Delegated tasks finished. Call task_status once per taskId in ${JSON.stringify(taskIds)}`;
}

/** Tells an agent that the provider refused its message to keep that thread's background work. */
export function refusedMessageNotice(
  target: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId },
  text: string,
) {
  const where =
    target.environmentId === undefined ? "" : ` in linked environment ${target.environmentId}`;
  return {
    text: `Your message to thread ${target.threadId}${where} was not delivered: that thread has background or scheduled work that starting this turn would have cancelled. T3 Code will not retry it. Sending it again now would likely fail the same way. Wait until that work ends, then send it again with t3_thread_send if it still matters: "${text}"`,
    notification: {
      source: { kind: "system" as const },
      outcome: "failed" as const,
      summary: "Message not delivered",
      threads: [target],
    },
  };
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

// Codex loads a skill from `$name` anywhere in user input, even inside quotes or backticks, where
// the composer's SKILL_MENTION_PATTERN sees none. Tool output loads no skills.
const SKILL_SIGIL = /\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z]/u;

/**
 * Another thread's message or a scheduled prompt, unless it opens the conversation: that one is
 * the task. Commands and leading skill mentions get no sender note and must reach the provider as
 * sent. Below Full access Codex can ask before t3_thread_read, which would leave an unattended
 * scheduled run waiting for a person before it knows its task.
 */
function isReferencedMessage(
  message: PromptMessage,
  opensConversation: boolean,
  runtimeMode: RuntimeMode | undefined,
) {
  const automated =
    (message.scheduledTaskId !== undefined &&
      runtimeMode === "full-access" &&
      !SKILL_SIGIL.test(message.text)) ||
    (message.createdBy === "agent" &&
      (message.senderThreadId !== undefined || message.linkedSender !== undefined));
  return (
    !opensConversation &&
    // t3_thread_read returns the stored text without attached composer records.
    !message.context?.records.length &&
    automated &&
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
    return {
      ...message,
      text:
        openQuestionsOpening(message.text) +
        delegatedCompletionText(message.delegatedCompletion.taskIds),
    };
  }
  if (!isReferencedMessage(message, opensConversation, runtimeMode)) return message;
  const text = threadMessageReference(message);
  return text.length < message.text.length ? { ...message, text } : message;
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

/** A question notice shares the source kind, but only it reports `updated`. */
export function isDelegatedResultItem(item: OrchestrationV2TurnItem) {
  return (
    item.type === "notification" &&
    item.source.kind === "delegated_task" &&
    item.outcome !== "updated"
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
