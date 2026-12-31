import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  latestProviderTurnForAttempt,
  withMessageSenderNote,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { combinedOutcome } from "@t3tools/provider-core/server/notification";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

import { openQuestionsOpening } from "../peer/remoteQuestion.ts";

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

export function withMessageReferences<Message extends PromptMessage>(
  message: Message,
  session: ProviderAdapterSessionRuntime,
  opensThread: boolean,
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
  if (!isThreadMessage(message, opensThread)) return message;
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

/** A background command's result whose text is the whole prompt, unlike a buffered provider wake. */
export function isCommandResult<
  Message extends Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification">,
>(message: Message): message is Message & { readonly notification: OrchestrationV2Notification } {
  return message.creationSource === "server" && message.notification?.source.kind === "command";
}

const commandCountOf = ({ source }: OrchestrationV2Notification) =>
  source.kind === "command" ? (source.commandCount ?? 1) : 0;

/** The outcome line, with the whole command after it when the line shortens it. */
const commandOutcome = ({ summary, detail }: OrchestrationV2Notification) =>
  detail === undefined || summary.includes(detail) ? summary : `${summary}\n${detail}`;

/** Adds a command result to the ones a queued message already carries, so one turn reads them all. */
export function withCommandResult(
  queued: OrchestrationV2ConversationMessage & {
    readonly notification: OrchestrationV2Notification;
  },
  result: { readonly text: string; readonly notification: OrchestrationV2Notification },
): OrchestrationV2ConversationMessage {
  const { notification: earlier } = queued;
  const commandCount = commandCountOf(earlier) + commandCountOf(result.notification);
  const outcome = combinedOutcome([earlier.outcome, result.notification.outcome]);
  // A lone command's detail is its command line. From two on, it lists each command's outcome.
  const listed =
    commandCountOf(earlier) === 1 ? commandOutcome(earlier) : (earlier.detail ?? earlier.summary);
  return {
    ...queued,
    text: `${queued.text}\n\n${result.text}`,
    notification: {
      source: { kind: "command", commandCount },
      outcome,
      summary: `${commandCount} commands finished${outcome === "failed" ? ", including failures" : ""}`,
      detail: `${listed}\n${commandOutcome(result.notification)}`,
    },
  };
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
