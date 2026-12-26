import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import type { ThreadStructure } from "./models.ts";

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

export interface WorkspacePreparationActions {
  /** Runs whose failed or stopped preparation can be tried again. */
  readonly retryRunIds: ReadonlyArray<OrchestrationV2Run["id"]>;
  /** The run that can go on in the project folder: its worktree is still being set up, or never was. */
  readonly workLocallyRunId: OrchestrationV2Run["id"] | null;
}

const NO_WORKSPACE_PREPARATION_ACTIONS: WorkspacePreparationActions = {
  retryRunIds: [],
  workLocallyRunId: null,
};

/** Pass this itself to `structureValueAtom`, so the screen and its rows share one computation. */
export function workspacePreparationActions(
  structure:
    | (Pick<ThreadStructure, "turnItems"> & {
        readonly runs: ReadonlyArray<
          Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
        >;
        readonly thread: Pick<ThreadStructure["thread"], "worktreePath">;
      })
    | null,
): WorkspacePreparationActions {
  if (structure === null) return NO_WORKSPACE_PREPARATION_ACTIONS;
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  const unfinishedWorktreeRuns: Array<Pick<OrchestrationV2Run, "id" | "status">> = [];
  for (const run of structure.runs) {
    if (run.workspacePreparation === undefined) continue;
    const forWorktree = run.workspacePreparation.type === "worktree";
    if (
      run.status === "failed" ||
      (run.status === "interrupted" && run.startedAt === null && forWorktree)
    ) {
      stoppedRuns.set(run.id, run.status);
    } else if (run.status !== "preparing") continue;
    if (forWorktree) unfinishedWorktreeRuns.push(run);
  }
  if (stoppedRuns.size === 0 && unfinishedWorktreeRuns.length === 0)
    return NO_WORKSPACE_PREPARATION_ACTIONS;
  const retryable = new Set<OrchestrationV2Run["id"]>();
  for (const item of stoppedRuns.size === 0 ? [] : structure.turnItems) {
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
  return {
    retryRunIds: [...retryable],
    workLocallyRunId:
      structure.thread.worktreePath === null
        ? (unfinishedWorktreeRuns.findLast(
            (run) => run.status === "preparing" || retryable.has(run.id),
          )?.id ?? null)
        : null,
  };
}
