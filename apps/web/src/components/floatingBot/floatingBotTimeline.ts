import {
  botReplyCopyItemIds,
  botReplyMetadataByAssistantItemId,
  turnItemIsWithdrawnReply,
  turnItemIsWorkspacePreparation,
} from "@t3tools/client-runtime/state/turn-item-presentation";
import type {
  OrchestrationV2MessageMediaSizes,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  botMessageFromToolItem,
  sentMessageFromToolItem,
  type BotSentMessageMeta,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export interface FloatingBotAttachmentChip {
  readonly id: string;
  readonly name: string;
  readonly kind: "image" | "file";
}

export interface FloatingBotOptimisticMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<FloatingBotAttachmentChip>;
  readonly createdAt: string;
}

export interface FloatingBotWorkStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly status: "running" | "done" | "error";
}

export type FloatingBotBubble =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly messageId: string;
      readonly text: string;
      readonly attachments: ReadonlyArray<FloatingBotAttachmentChip>;
      readonly pending: boolean;
      readonly createdAt: string;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly itemId?: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly botMessage?: BotSentMessageMeta;
      readonly mediaSizes?: OrchestrationV2MessageMediaSizes;
      readonly createdAt: string;
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly steps: ReadonlyArray<FloatingBotWorkStep>;
      readonly running: boolean;
      readonly summary: string;
    }
  | {
      readonly kind: "error";
      readonly id: string;
      readonly message: string;
    }
  | {
      readonly kind: "notice";
      readonly id: string;
      readonly label: string;
    };

function isItemRunning(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "running" || status === "pending" || status === "waiting";
}

function isItemFailed(status: OrchestrationV2TurnItem["status"]): boolean {
  return status === "failed" || status === "interrupted" || status === "cancelled";
}

function toStepStatus(status: OrchestrationV2TurnItem["status"]): FloatingBotWorkStep["status"] {
  if (isItemRunning(status)) return "running";
  if (isItemFailed(status)) return "error";
  return "done";
}

function compactSingleLine(raw: string, maxChars = 72): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function baseFileName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts.at(-1) || filePath;
}

function summarizeWorkItem(
  item: OrchestrationV2TurnItem,
  m: MessageResolver,
): FloatingBotWorkStep | null {
  const status = toStepStatus(item.status);
  switch (item.type) {
    case "command_execution": {
      const label = item.description?.trim()
        ? compactSingleLine(item.description, 56)
        : compactSingleLine(item.input, 56);
      return {
        id: item.id,
        label: label || m(msg("Run command")),
        ...(item.description?.trim() && item.input.trim()
          ? { detail: compactSingleLine(item.input, 90) }
          : {}),
        status: item.outputIndicatesFailure ? "error" : status,
      };
    }
    case "file_change": {
      const additions = item.additions ?? 0;
      const deletions = item.deletions ?? 0;
      const diffSummary =
        additions > 0 || deletions > 0 ? `+${additions} -${deletions}` : undefined;
      return {
        id: item.id,
        label: m(msg`Edit ${{ file: baseFileName(item.fileName) }}`),
        ...(diffSummary !== undefined ? { detail: diffSummary } : {}),
        status,
      };
    }
    case "file_search": {
      return {
        id: item.id,
        label: item.pattern
          ? m(msg`Search ${{ query: compactSingleLine(item.pattern, 44) }}`)
          : m(msg("Search files")),
        status,
      };
    }
    case "web_search": {
      const first = item.patterns?.[0];
      return {
        id: item.id,
        label: first
          ? m(msg`Web: ${{ query: compactSingleLine(first, 48) }}`)
          : m(msg("Web search")),
        status,
      };
    }
    case "dynamic_tool": {
      return {
        id: item.id,
        label: item.toolName ? compactSingleLine(item.toolName, 48) : m(msg("Tool call")),
        status,
      };
    }
    case "subagent": {
      return {
        id: item.id,
        label: m(msg`Subagent · ${{ task: compactSingleLine(item.prompt || item.driver, 44) }}`),
        status,
      };
    }
    case "reasoning": {
      const snippet = compactSingleLine(item.text.replace(/[#*`>_~]/g, ""), 56);
      return {
        id: item.id,
        label: snippet ? m(msg`Thinking · ${{ detail: snippet }}`) : m(msg("Thinking")),
        status,
      };
    }
    case "todo_list": {
      const completed = item.steps.filter((step) => step.status === "completed").length;
      return {
        id: item.id,
        label: m(msg`Plan (${{ completed }}/${{ total: item.steps.length }})`),
        status,
      };
    }
    default:
      return null;
  }
}

export function deriveFloatingBotBubbles(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly optimisticMessages: ReadonlyArray<FloatingBotOptimisticMessage>;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<FloatingBotBubble> {
  const m = input.resolve ?? mSource;
  const foldedAnswerRunIdByMessageId = new Map<string, OrchestrationV2TurnItem["runId"]>(
    input.visibleTurnItems.flatMap(({ item }) =>
      item.type === "user_input_request" && item.questionAnswer
        ? [[`async-answer:${item.questionAnswer.requestId}`, item.runId] as const]
        : [],
    ),
  );
  const botReplyCopies = botReplyCopyItemIds(input.visibleTurnItems);
  const botReplyMeta = botReplyMetadataByAssistantItemId(input.visibleTurnItems);
  const committedMessageIds = new Set<string>();
  const bubbles: FloatingBotBubble[] = [];

  let pendingWorkSteps: FloatingBotWorkStep[] = [];
  const flushWorkSteps = () => {
    if (pendingWorkSteps.length === 0) return;
    const steps = pendingWorkSteps;
    pendingWorkSteps = [];
    const running = steps.some((step) => step.status === "running");
    const active = [...steps].reverse().find((step) => step.status === "running") ?? steps.at(-1)!;
    const summary =
      steps.length === 1
        ? active.label
        : m(
            msg`${plural(steps.length, {
              one: part`${{ count: steps.length }} step`,
              other: part`${{ count: steps.length }} steps`,
            })} · ${{ label: active.label }}`,
          );
    bubbles.push({
      kind: "work",
      id: `work:${steps[0]!.id}`,
      steps,
      running,
      summary,
    });
  };

  for (const row of input.visibleTurnItems) {
    const { item } = row;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "checkpoint") continue;
    if (turnItemIsWithdrawnReply(item) || botReplyCopies.has(item.id)) continue;
    if (
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      item.status === "pending"
    ) {
      continue;
    }
    if (
      item.type === "user_message" &&
      foldedAnswerRunIdByMessageId.get(item.messageId) === item.runId
    ) {
      continue;
    }

    const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);

    if (item.type === "user_message") {
      flushWorkSteps();
      committedMessageIds.add(item.messageId);
      const attachments: FloatingBotAttachmentChip[] = (item.attachments ?? []).map(
        (attachment) => ({
          id: attachment.id,
          name: attachment.name,
          kind: attachment.type === "image" ? "image" : "file",
        }),
      );
      bubbles.push({
        kind: "user",
        id: item.id,
        messageId: item.messageId,
        text: item.text,
        attachments,
        pending: false,
        createdAt,
      });
      continue;
    }

    if (item.type === "assistant_message") {
      flushWorkSteps();
      const meta = botReplyMeta.get(item.id);
      bubbles.push({
        kind: "assistant",
        id: item.id,
        itemId: item.id,
        text: item.text,
        streaming: item.streaming,
        ...(meta !== undefined ? { botMessage: meta } : {}),
        ...(item.mediaSizes !== undefined ? { mediaSizes: item.mediaSizes } : {}),
        createdAt,
      });
      continue;
    }

    if (item.type === "proposed_plan") {
      flushWorkSteps();
      bubbles.push({
        kind: "assistant",
        id: item.id,
        text: item.markdown,
        streaming: item.streaming,
        createdAt,
      });
      continue;
    }

    if (item.type === "dynamic_tool" && item.status === "completed") {
      const sentMessage = sentMessageFromToolItem(item);
      if (sentMessage !== undefined) {
        flushWorkSteps();
        const botSent = botMessageFromToolItem(item);
        const botMessage: BotSentMessageMeta | undefined =
          botSent === undefined
            ? undefined
            : { emotion: botSent.emotion?.label, final: botSent.final };
        bubbles.push({
          kind: "assistant",
          id: item.id,
          text: sentMessage,
          streaming: false,
          ...(botMessage !== undefined ? { botMessage } : {}),
          createdAt,
        });
        continue;
      }
    }

    if (item.type === "error") {
      flushWorkSteps();
      bubbles.push({
        kind: "error",
        id: item.id,
        message: item.failure.message || m(msg("Turn failed")),
      });
      continue;
    }

    if (item.type === "notification") {
      flushWorkSteps();
      bubbles.push({
        kind: "notice",
        id: item.id,
        label: item.summary,
      });
      continue;
    }

    if (item.type === "system_notice") {
      flushWorkSteps();
      bubbles.push({
        kind: "notice",
        id: item.id,
        label: item.message,
      });
      continue;
    }

    if (item.type === "compaction") {
      flushWorkSteps();
      bubbles.push({
        kind: "notice",
        id: item.id,
        label: m(msg("Conversation compacted")),
      });
      continue;
    }

    const workStep = summarizeWorkItem(item, m);
    if (workStep !== null) {
      pendingWorkSteps.push(workStep);
    }
  }

  flushWorkSteps();

  for (const optimistic of input.optimisticMessages) {
    if (committedMessageIds.has(optimistic.id)) continue;
    bubbles.push({
      kind: "user",
      id: `optimistic:${optimistic.id}`,
      messageId: optimistic.id,
      text: optimistic.text,
      attachments: optimistic.attachments,
      pending: true,
      createdAt: optimistic.createdAt,
    });
  }

  return bubbles;
}

export const FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX = 140;

export function shouldAutoLoadEarlierFloatingBotHistory(input: {
  readonly scrollTop: number;
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly thresholdPx?: number;
}): boolean {
  if (!input.hasMoreHistory || input.loading || input.hasError) return false;
  return input.scrollTop <= (input.thresholdPx ?? FLOATING_BOT_INFINITE_SCROLL_THRESHOLD_PX);
}

/**
 * Preserves the reader's exact visual bubble position when older turns prepend at the top
 * during upward infinite scroll.
 */
export function computePreservedUpwardScrollTop(
  prevScrollHeight: number,
  prevScrollTop: number,
  nextScrollHeight: number,
): number {
  const growth = Math.max(0, nextScrollHeight - prevScrollHeight);
  return prevScrollTop + growth;
}
