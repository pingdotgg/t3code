// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps withMessageReferences pure.
import * as NodeCrypto from "node:crypto";

import type { MessageId, ProviderTurnId, RunAttemptId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  withMessageSenderNote,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterSessionRuntime,
  ProviderAdapterTurnMessage,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { openQuestionsOpening } from "../peer/remoteQuestion.ts";

function delegatedResultLookup(taskIds: ReadonlyArray<string>, fallback: boolean) {
  return taskIds.length === 1
    ? `${fallback ? "read" : "Read"} the result with task_status ${JSON.stringify({ taskId: taskIds[0] })}`
    : `${fallback ? "call" : "Call"} task_status once per taskId in ${JSON.stringify(taskIds)}`;
}

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  return `Delegated ${taskIds.length === 1 ? "task" : "tasks"} finished. ${delegatedResultLookup(taskIds, false)}`;
}

type PromptMessage =
  | OrchestrationV2ConversationMessage
  | Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

function threadMessageReference(message: PromptMessage, fallback = false): string {
  const read = {
    threadId: message.threadId,
    itemId:
      "messageId" in message
        ? message.id
        : IdAllocator.derive.userTurnItem({ messageId: message.id }),
    maxCharsPerItem: 20_000,
  };
  return `${fallback ? "read" : "Read"} the message with t3_thread_read ${JSON.stringify(read)}`;
}

/**
 * Another thread's message, unless it opens this thread: that one is the thread's task. Commands
 * and skill mentions get no sender note and must reach the provider as sent.
 */
function isThreadMessage(message: PromptMessage, opensThread: boolean) {
  return (
    !opensThread &&
    // t3_thread_read returns the stored text without attached composer records.
    !message.context?.records.length &&
    message.createdBy === "agent" &&
    (message.senderThreadId !== undefined || message.linkedSender !== undefined) &&
    withMessageSenderNote(message, message.text) !== message.text
  );
}

/** The notice that stands in for the text and still works in later turns; undefined when it is sent as is. */
export function messageReference(
  message: PromptMessage,
  session: ProviderAdapterSessionRuntime,
  opensThread: boolean,
): string | undefined {
  if (session.prefersMessageReferences !== true) return undefined;
  if ("delegatedCompletion" in message && message.delegatedCompletion !== undefined) {
    return (
      openQuestionsOpening(message.text) +
      delegatedCompletionText(message.delegatedCompletion.taskIds)
    );
  }
  if (!isThreadMessage(message, opensThread)) return undefined;
  const reference = threadMessageReference(message);
  // Keep short messages in the prompt so the adapter still sees inline skill mentions.
  return reference.length < message.text.length ? reference : undefined;
}

/**
 * `deliveryId` names this attempt to deliver the message. Codex skips an attachment whose key and
 * text it still holds, so a resend gets a new key and never depends on what Codex kept.
 */
export function withMessageReferences<Message extends PromptMessage>(
  message: Message,
  session: ProviderAdapterSessionRuntime,
  opensThread: boolean,
  deliveryId: RunAttemptId | ProviderTurnId,
  position = 0,
): Message & Pick<ProviderAdapterTurnMessage, "attachedTexts"> {
  const reference = messageReference(message, session, opensThread);
  if (reference === undefined) return message;
  const taskIds =
    "delegatedCompletion" in message ? message.delegatedCompletion?.taskIds : undefined;
  const withText = (text: string, attachedTexts?: ProviderAdapterTurnMessage["attachedTexts"]) => ({
    ...message,
    text,
    attachedTexts,
  });
  // A recovered completion already is the reference.
  if (message.text !== reference && session.canAttachMessageText?.(message.text) === true) {
    // Codex sorts context keys lexically. A hash alone can reverse successive instructions.
    const order = String(position).padStart(6, "0");
    const key = `t3_message_${order}_${NodeCrypto.createHash("sha256")
      .update(JSON.stringify([deliveryId, message.id]))
      .digest("hex")
      .slice(0, 12)}`;
    const lookup =
      taskIds === undefined
        ? threadMessageReference(message, true)
        : delegatedResultLookup(taskIds, true);
    const text = `${
      taskIds === undefined
        ? "The full message is"
        : `${openQuestionsOpening(message.text)}Delegated ${taskIds.length === 1 ? "task" : "tasks"} finished. Details are`
    } attached above as ${key}. If the attachment is missing, ${lookup}`;
    return withText(text, [{ key, text: message.text }]);
  }
  return withText(reference);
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
