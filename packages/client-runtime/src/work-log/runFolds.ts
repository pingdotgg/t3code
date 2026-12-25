import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";

export interface RunFolds {
  readonly expandedRunIds: ReadonlySet<RunId>;
  /** Folds the timeline opened by itself, so only those close by themselves. */
  readonly autoExpandedRunIds: ReadonlySet<RunId>;
}

interface LatestRun {
  readonly runId: RunId;
  readonly status: OrchestrationV2RunStatus;
}

export const INITIAL_RUN_FOLDS: RunFolds = {
  expandedRunIds: new Set(),
  autoExpandedRunIds: new Set(),
};

export function expandRunFold(folds: RunFolds, runId: RunId): RunFolds {
  if (folds.expandedRunIds.has(runId)) return folds;
  return { ...folds, expandedRunIds: new Set(folds.expandedRunIds).add(runId) };
}

function collapseRunFold(folds: RunFolds, runId: RunId): RunFolds {
  const expandedRunIds = new Set(folds.expandedRunIds);
  expandedRunIds.delete(runId);
  const autoExpandedRunIds = new Set(folds.autoExpandedRunIds);
  autoExpandedRunIds.delete(runId);
  return { expandedRunIds, autoExpandedRunIds };
}

export function toggleRunFold(folds: RunFolds, runId: RunId): RunFolds {
  return folds.expandedRunIds.has(runId)
    ? collapseRunFold(folds, runId)
    : expandRunFold(folds, runId);
}

function autoExpandRunFolds(folds: RunFolds, runIds: ReadonlyArray<RunId>): RunFolds {
  const opened = runIds.filter((runId) => !folds.expandedRunIds.has(runId));
  if (opened.length === 0) return folds;
  return {
    expandedRunIds: new Set([...folds.expandedRunIds, ...opened]),
    autoExpandedRunIds: new Set([...folds.autoExpandedRunIds, ...opened]),
  };
}

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const runIsActive = (run: LatestRun) => ACTIVE_RUN_STATUSES.has(run.status);

/** Whether the previous latest run ended in this change, including when the next run replaced it at once. */
export function latestRunEnded(previous: LatestRun, latest: LatestRun): boolean {
  return runIsActive(previous) && (latest.runId !== previous.runId || !runIsActive(latest));
}

/**
 * An interrupted run opens its fold, and so does any run that ends while the reader is scrolled
 * away from the end: folding it would remove the rows being read and drop the reader at the end.
 * The next run closes them again once the reader follows the end. Folds the reader opened stay.
 */
export function runFoldsAfterLatestRunChange(
  folds: RunFolds,
  previous: LatestRun,
  latest: LatestRun,
  reader: {
    readonly followsEnd: boolean;
    /** Every fold holding the ended run's rows; steers and wakes fold under other keys. */
    readonly endedRunFoldIds: ReadonlyArray<RunId>;
  },
): RunFolds {
  let next = folds;
  if (latest.runId !== previous.runId && reader.followsEnd) {
    for (const runId of folds.autoExpandedRunIds) next = collapseRunFold(next, runId);
  }
  if (!latestRunEnded(previous, latest)) return next;
  if (!reader.followsEnd) return autoExpandRunFolds(next, reader.endedRunFoldIds);
  return latest.runId === previous.runId && latest.status === "interrupted"
    ? autoExpandRunFolds(next, [latest.runId])
    : next;
}
