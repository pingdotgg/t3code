import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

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

/** The run that can go on in the project folder: its worktree is still being set up, or never was. */
export function workLocallyRunId(
  runs: Parameters<typeof workspacePreparationRetryRunIds>[0],
  items: ReadonlyArray<ThreadStructureTurnItem>,
  worktreePath: string | null,
): OrchestrationV2Run["id"] | null {
  if (worktreePath !== null) return null;
  const retryable = workspacePreparationRetryRunIds(runs, items);
  const run = runs.findLast(
    (candidate) =>
      candidate.workspacePreparation?.type === "worktree" &&
      (candidate.status === "preparing" || retryable.has(candidate.id)),
  );
  return run?.id ?? null;
}

/** What the row of an ended setup offers: null once the run went on. */
export function workspacePreparationChoice(
  projection: Pick<ThreadStructure, "runs" | "turnItems"> & {
    readonly thread: Pick<ThreadStructure["thread"], "worktreePath">;
  },
  runId: OrchestrationV2Run["id"],
): "retry" | "retry-or-work-locally" | null {
  const { runs, turnItems, thread } = projection;
  // Rows ask this on every stream update, so a run that is not stopped must not walk the thread.
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined || !workspacePreparationRetryRunIds([run], turnItems).has(runId))
    return null;
  return workLocallyRunId(runs, turnItems, thread.worktreePath) === runId
    ? "retry-or-work-locally"
    : "retry";
}
