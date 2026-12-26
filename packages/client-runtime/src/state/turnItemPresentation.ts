import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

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

/**
 * Whether the rows already shown keep their run attempts. An attempt is found by walking node
 * parents, so a changed status or a node for a new row keeps them; a node that arrives after its
 * row, or after its children, does not.
 */
export function sameAttemptNodes(
  nodes: ReadonlyArray<OrchestrationV2ExecutionNode> = [],
  before: ReadonlyArray<OrchestrationV2ExecutionNode> = [],
  shownRows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): boolean {
  if (nodes === before) return true;
  if (
    nodes.length < before.length ||
    !before.every((node, index) => {
      const after = nodes[index]!;
      return (
        node === after ||
        (node.id === after.id &&
          node.parentNodeId === after.parentNodeId &&
          node.rootNodeId === after.rootNodeId)
      );
    })
  ) {
    return false;
  }
  if (nodes.length === before.length) return true;
  const addedIds = new Set(nodes.slice(before.length).map((node) => node.id));
  return (
    !before.some(
      ({ parentNodeId }, index) =>
        parentNodeId !== null &&
        parentNodeId !== before[index - 1]?.parentNodeId &&
        addedIds.has(parentNodeId),
    ) && !shownRows.some(({ item }) => item.nodeId !== null && addedIds.has(item.nodeId))
  );
}
