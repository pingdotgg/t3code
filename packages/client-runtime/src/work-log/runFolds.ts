import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";

export interface RunFolds {
  readonly expandedRunIds: ReadonlySet<RunId>;
  /** The interrupted run the timeline opened by itself, so only that one closes by itself. */
  readonly autoExpandedRunId: RunId | null;
}

interface LatestRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
}

export const INITIAL_RUN_FOLDS: RunFolds = {
  expandedRunIds: new Set(),
  autoExpandedRunId: null,
};

export function expandRunFold(folds: RunFolds, runId: RunId): RunFolds {
  if (folds.expandedRunIds.has(runId)) return folds;
  return { ...folds, expandedRunIds: new Set(folds.expandedRunIds).add(runId) };
}

function collapseRunFold(folds: RunFolds, runId: RunId): RunFolds {
  const expandedRunIds = new Set(folds.expandedRunIds);
  expandedRunIds.delete(runId);
  return {
    expandedRunIds,
    autoExpandedRunId: folds.autoExpandedRunId === runId ? null : folds.autoExpandedRunId,
  };
}

export function toggleRunFold(folds: RunFolds, runId: RunId): RunFolds {
  return folds.expandedRunIds.has(runId)
    ? collapseRunFold(folds, runId)
    : expandRunFold(folds, runId);
}

/** An interrupted run opens its fold, and the next run closes it again. Folds the reader opened stay. */
export function runFoldsAfterLatestRunChange(
  folds: RunFolds,
  previous: LatestRun,
  latest: LatestRun,
): RunFolds {
  if (latest.runId !== previous.runId) {
    return folds.autoExpandedRunId === previous.runId
      ? collapseRunFold(folds, previous.runId)
      : folds;
  }
  if (
    previous.status !== "running" ||
    latest.status !== "interrupted" ||
    folds.expandedRunIds.has(latest.runId)
  ) {
    return folds;
  }
  return { ...expandRunFold(folds, latest.runId), autoExpandedRunId: latest.runId };
}
