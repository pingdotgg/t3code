import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { botMessageFromToolItem } from "@t3tools/shared/toolOutput";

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

const finalBotReplies = new WeakMap<ToolItem, string | null>();
const botReplyCopiesByRows = new WeakMap<object, ReadonlySet<string>>();

function finalBotReply(item: ToolItem): string | null {
  let reply = finalBotReplies.get(item);
  if (reply === undefined) {
    const sent = botMessageFromToolItem(item);
    reply = sent?.final === true ? sent.text.trim() : null;
    finalBotReplies.set(item, reply);
  }
  return reply;
}

/**
 * Rows hidden so a final `send_message` reply shows once: its same-turn copy while it streams,
 * then the sent message once the copy is complete, so the settled turn folds like any other.
 * A later row can hide an earlier one, so a cached feed rebuilds whenever this set changes.
 */
export function botReplyCopyItemIds(
  rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>,
): ReadonlySet<string> {
  const cached = botReplyCopiesByRows.get(rows);
  if (cached !== undefined) return cached;
  const replies = new Map<string, { readonly itemId: string; readonly text: string }>();
  const hidden = new Set<string>();
  for (const { item } of rows) {
    if (item.type === "user_message") replies.clear();
    if (item.providerTurnId === null) continue;
    if (item.type === "dynamic_tool" && item.status === "completed") {
      const text = finalBotReply(item);
      if (text !== null) replies.set(item.providerTurnId, { itemId: item.id, text });
    } else if (item.type === "assistant_message") {
      const reply = replies.get(item.providerTurnId);
      const text = item.text.trim();
      if (reply === undefined || !reply.text.startsWith(text)) continue;
      hidden.add(!item.streaming && text === reply.text ? reply.itemId : item.id);
    }
  }
  botReplyCopiesByRows.set(rows, hidden);
  return hidden;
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
