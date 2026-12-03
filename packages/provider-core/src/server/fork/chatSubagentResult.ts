import {
  isChatReplyMessageId,
  latestProviderTurnForAttempt,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { derive } from "../IdAllocator.ts";

/**
 * Resolves a run's subagent result when the run published at least one `chat-reply:*` message.
 * Checks all published Chat replies before filtering out empty text so an attachment-only reply
 * never falls back to trailing private assistant text. Returns `null` for Classic runs.
 */
export function chatReplyResultOfRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems" | "providerTurns">,
  run: OrchestrationV2Run,
): {
  readonly text: string;
  readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
  readonly turnItemId: OrchestrationV2TurnItem["id"] | null;
} | null {
  const allPublishedTurnItems = projection.turnItems.filter(
    (
      candidate,
    ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
      candidate.runId === run.id &&
      candidate.type === "assistant_message" &&
      isChatReplyMessageId(candidate.messageId),
  );
  const allPublishedMessages = projection.messages.filter(
    (candidate) =>
      candidate.runId === run.id &&
      candidate.role === "assistant" &&
      isChatReplyMessageId(candidate.id),
  );
  if (allPublishedTurnItems.length === 0 && allPublishedMessages.length === 0) {
    return null;
  }

  const nonEmptyTurnItems = allPublishedTurnItems.filter(
    (candidate) => candidate.text.trim().length > 0,
  );
  const nonEmptyMessages = allPublishedMessages.filter(
    (candidate) => candidate.text.trim().length > 0,
  );
  const hasNonEmpty = nonEmptyTurnItems.length > 0 || nonEmptyMessages.length > 0;
  const candidateTurnItems = hasNonEmpty ? nonEmptyTurnItems : allPublishedTurnItems;
  const candidateMessages = hasNonEmpty ? nonEmptyMessages : allPublishedMessages;

  const turnItem =
    candidateTurnItems.toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const message =
    candidateMessages.find((candidate) => candidate.id === turnItem?.messageId) ??
    candidateMessages.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    )[0] ??
    null;

  const failure =
    run.status === "failed"
      ? projection.turnItems
          .filter((item) => item.runId === run.id && item.type === "error")
          .toSorted((left, right) => right.ordinal - left.ordinal)[0]
      : undefined;
  const rawReport = message?.text ?? turnItem?.text ?? "";
  const report = rawReport.trim().length > 0 ? rawReport : "";
  const reportBeforeFailure =
    failure !== undefined &&
    turnItem !== null &&
    turnItem.ordinal < failure.ordinal &&
    report.length > 0
      ? report
      : undefined;

  const stopNoticeIds = [
    derive.runSignalTurnItem({ runId: run.id, signal: "provider-stop-reason" }),
    derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
  ];
  const stopNotice = projection.turnItems.find(
    (
      item,
    ): item is Extract<
      OrchestrationV2TurnItem,
      { readonly type: "system_notice" | "run_interrupt_result" }
    > =>
      stopNoticeIds.includes(item.id) &&
      item.status !== "cancelled" &&
      (item.type === "system_notice" || item.type === "run_interrupt_result"),
  );

  const baseText =
    failure?.type === "error"
      ? reportBeforeFailure === undefined
        ? failure.failure.message
        : `${failure.failure.message}\n\nLast assistant message before the run failed:\n\n${reportBeforeFailure}`
      : stopNotice === undefined
        ? report
        : report.length === 0
          ? stopNotice.message
          : `${report}\n\n${stopNotice.message}`;

  const executedModel = latestProviderTurnForAttempt(
    projection.providerTurns,
    run.activeAttemptId,
  )?.model;
  const text =
    executedModel == null || executedModel === run.modelSelection.model
      ? baseText
      : baseText.length === 0
        ? `Requested model ${run.modelSelection.model}; the provider reported running ${executedModel}.`
        : `Requested model ${run.modelSelection.model}; the provider reported running ${executedModel}.\n\n${baseText}`;

  return {
    text,
    messageId: failure === undefined ? (message?.id ?? turnItem?.messageId ?? null) : null,
    turnItemId: failure?.id ?? turnItem?.id ?? null,
  };
}
