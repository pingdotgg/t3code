import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { botMessageFromToolItem, type BotSentMessageMeta } from "@t3tools/shared/toolOutput";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

type ToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

interface FinalBotReplyInfo {
  readonly text: string;
  readonly meta: BotSentMessageMeta;
}

interface BotReplyPresentation {
  readonly hiddenIds: ReadonlySet<string>;
  readonly metaByAssistantItemId: ReadonlyMap<string, BotSentMessageMeta>;
  readonly assistantItemIdBySentItemId: ReadonlyMap<string, string>;
}

const finalBotReplies = new WeakMap<ToolItem, FinalBotReplyInfo | null>();
const botReplyPresentationByRows = new WeakMap<object, BotReplyPresentation>();

function finalBotReply(item: ToolItem): FinalBotReplyInfo | null {
  let reply = finalBotReplies.get(item);
  if (reply === undefined) {
    const sent = botMessageFromToolItem(item);
    reply =
      sent?.final === true
        ? { text: sent.text.trim(), meta: { emotion: sent.emotion?.label, final: true } }
        : null;
    finalBotReplies.set(item, reply);
  }
  return reply;
}

function analyzeBotReplyCopies(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): BotReplyPresentation {
  const cached = botReplyPresentationByRows.get(rows);
  if (cached !== undefined) return cached;
  const replies = new Map<
    string,
    { readonly itemId: string; readonly text: string; readonly meta: BotSentMessageMeta }
  >();
  const hiddenIds = new Set<string>();
  const metaByAssistantItemId = new Map<string, BotSentMessageMeta>();
  const assistantItemIdBySentItemId = new Map<string, string>();
  for (const { item } of rows) {
    if (item.type === "user_message") replies.clear();
    if (item.providerTurnId === null) continue;
    if (item.type === "dynamic_tool" && item.status === "completed") {
      const reply = finalBotReply(item);
      if (reply !== null) {
        replies.set(item.providerTurnId, {
          itemId: item.id,
          text: reply.text,
          meta: reply.meta,
        });
      }
    } else if (item.type === "assistant_message") {
      const reply = replies.get(item.providerTurnId);
      const text = item.text.trim();
      if (reply === undefined || !reply.text.startsWith(text)) continue;
      if (!item.streaming && text === reply.text) {
        hiddenIds.add(reply.itemId);
        metaByAssistantItemId.set(item.id, reply.meta);
        assistantItemIdBySentItemId.set(reply.itemId, item.id);
      } else {
        hiddenIds.add(item.id);
      }
    }
  }
  const result: BotReplyPresentation = {
    hiddenIds,
    metaByAssistantItemId,
    assistantItemIdBySentItemId,
  };
  botReplyPresentationByRows.set(rows, result);
  return result;
}

/**
 * Rows hidden so a final `send_message` reply shows once: its same-turn copy while it streams,
 * then the sent message once the copy is complete, so the settled turn folds like any other.
 * A later row can hide an earlier one, so a cached feed rebuilds whenever this set changes.
 */
export function botReplyCopyItemIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<string> {
  return analyzeBotReplyCopies(rows).hiddenIds;
}

/**
 * Metadata carried over onto a settled `assistant_message` that replaced a final `send_message`,
 * so clients keep showing the emotion indicator after the turn settles.
 */
export function botReplyMetadataByAssistantItemId(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlyMap<string, BotSentMessageMeta> {
  return analyzeBotReplyCopies(rows).metaByAssistantItemId;
}

/** The settled `assistant_message` the feeds show in place of each hidden final `send_message`. */
export function botReplyAssistantItemIdBySentItemId(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlyMap<string, string> {
  return analyzeBotReplyCopies(rows).assistantItemIdBySentItemId;
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
