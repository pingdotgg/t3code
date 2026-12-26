import { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";

export interface RunFolds {
  readonly expandedRunIds: ReadonlySet<RunId>;
  /** Folds the timeline opened by itself, so only those close by themselves. */
  readonly autoExpandedRunIds: ReadonlySet<RunId>;
}

interface LatestTurn {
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
const runIsActive = (run: LatestTurn) => ACTIVE_RUN_STATUSES.has(run.status);

const RUNLESS_FOLD_PREFIX = "runless:";

/** The key a response with no app run folds under: the prompt above it. */
export function runlessFoldRunId(promptId: string): RunId {
  return RunId.make(`${RUNLESS_FOLD_PREFIX}${promptId}`);
}

export function isRunlessFoldRunId(runId: RunId): boolean {
  return runId.startsWith(RUNLESS_FOLD_PREFIX);
}

/**
 * The turn the fold rule follows. A provider-native child thread never gets app runs, so its live
 * response stands in for one, and stays the latest turn as completed once its work stops. Returns
 * `previous` itself while neither the turn nor its status changed.
 */
export function latestFoldTurn(
  latestRun: LatestTurn | null,
  liveRunlessFoldId: RunId | null,
  previous: LatestTurn | null,
): LatestTurn | null {
  let latest = latestRun;
  if (latest === null && liveRunlessFoldId !== null) {
    latest = { runId: liveRunlessFoldId, status: "running" };
  } else if (latest === null && previous !== null && isRunlessFoldRunId(previous.runId)) {
    latest = { runId: previous.runId, status: "completed" };
  }
  return latest?.runId === previous?.runId && latest?.status === previous?.status
    ? previous
    : latest;
}

/** Whether the previous latest turn ended in this change, including when the next one replaced it at once. */
function latestTurnEnded(previous: LatestTurn, latest: LatestTurn): boolean {
  return runIsActive(previous) && (latest.runId !== previous.runId || !runIsActive(latest));
}

/**
 * An interrupted run opens its fold, and so does any run that ends while the reader is scrolled
 * away from the end: folding it would remove the rows being read and drop the reader at the end.
 * The next run closes them again once the reader follows the end. Folds the reader opened stay.
 */
export function runFoldsAfterLatestTurnChange(
  folds: RunFolds,
  previous: LatestTurn | null,
  latest: LatestTurn | null,
  reader: {
    readonly followsEnd: boolean;
    /** Every fold holding the ended run's rows; steers and wakes fold under other keys. */
    readonly endedRunFoldIds: (runId: RunId) => ReadonlyArray<RunId>;
  },
): RunFolds {
  if (previous === null || latest === null) return folds;
  let next = folds;
  if (latest.runId !== previous.runId && reader.followsEnd && folds.autoExpandedRunIds.size > 0) {
    next = {
      expandedRunIds: new Set(
        [...folds.expandedRunIds].filter((runId) => !folds.autoExpandedRunIds.has(runId)),
      ),
      autoExpandedRunIds: new Set(),
    };
  }
  if (!latestTurnEnded(previous, latest)) return next;
  if (!reader.followsEnd) {
    return autoExpandRunFolds(next, reader.endedRunFoldIds(previous.runId));
  }
  return latest.runId === previous.runId && latest.status === "interrupted"
    ? autoExpandRunFolds(next, [latest.runId])
    : next;
}
