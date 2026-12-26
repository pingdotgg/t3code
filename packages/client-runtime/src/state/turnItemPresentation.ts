import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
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

/** What a run whose workspace preparation failed or was stopped can still do. */
export type WorkspacePreparationRecovery = "retry" | "retry_or_work_locally";

/**
 * A stopped preparation is read from its run and the thread, not from its step: step retention
 * deletes that step, and the run still never got a worktree.
 */
export function workspacePreparationRecoveries(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
  worktreePath: string | null,
): ReadonlyMap<OrchestrationV2Run["id"], WorkspacePreparationRecovery> {
  const recoveries = new Map<OrchestrationV2Run["id"], WorkspacePreparationRecovery>();
  const undecided = new Map<OrchestrationV2Run["id"], (typeof runs)[number]>();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    const forWorktree = run.workspacePreparation.type === "worktree";
    if (run.status === "interrupted" && run.startedAt === null && forWorktree) {
      if (worktreePath === null) recoveries.set(run.id, "retry_or_work_locally");
      else undecided.set(run.id, run);
    } else if (run.status === "failed") {
      undecided.set(run.id, run);
    }
  }
  if (undecided.size === 0) return recoveries;
  for (const item of items) {
    if (item.runId === null) continue;
    const run = undecided.get(item.runId);
    if (
      (run?.status === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (run?.status === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      recoveries.set(
        run.id,
        worktreePath === null &&
          run.startedAt === null &&
          run.workspacePreparation?.type === "worktree"
          ? "retry_or_work_locally"
          : "retry",
      );
    }
  }
  return recoveries;
}
