import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { RunId } from "@t3tools/contracts/baseSchemas";

export interface RunFoldExpansionState {
  readonly expandedRuns: ReadonlySet<RunId>;
  /** Maps each failed run fold to the joined anchor IDs key that failed. */
  readonly failedAnchorsByRun: ReadonlyMap<RunId, string>;
}

export const INITIAL_RUN_FOLD_EXPANSION_STATE: RunFoldExpansionState = {
  expandedRuns: new Set(),
  failedAnchorsByRun: new Map(),
};

export function deferredWorkAnchorsKey(
  deferredWorkItemIds: ReadonlyArray<string> | undefined,
): string {
  if (deferredWorkItemIds === undefined || deferredWorkItemIds.length === 0) return "";
  return deferredWorkItemIds.filter((id) => id.length > 0).join("\n");
}

export function isRunFoldLoadFailed(
  entry: ThreadFeedEntry,
  failedAnchorsByRun: ReadonlyMap<RunId, string>,
): boolean {
  if (entry.type !== "run-fold") return false;
  const key = deferredWorkAnchorsKey(entry.deferredWorkItemIds);
  return key.length > 0 && failedAnchorsByRun.get(entry.runId) === key;
}

// Four 32 pt calls come close to the timeline's 140 pt estimate, which keeps its scroll range right.
const CALLS_PER_ROW = 4;
const workDetailRows = new WeakMap<ThreadFeedEntry, ReadonlyArray<ThreadFeedEntry>>();

export function splitWorkDetails(entry: ThreadFeedEntry): ReadonlyArray<ThreadFeedEntry> {
  if (
    entry.type !== "activity-group" ||
    !entry.id.startsWith("work-details:") ||
    entry.activities.length <= CALLS_PER_ROW
  ) {
    return [entry];
  }
  let parts = workDetailRows.get(entry);
  if (parts === undefined) {
    const { activities } = entry;
    parts = Array.from({ length: Math.ceil(activities.length / CALLS_PER_ROW) }, (_, index) => {
      const end = (index + 1) * CALLS_PER_ROW;
      return {
        ...entry,
        id: index === 0 ? entry.id : `${entry.id}:part-${index}`,
        activities: activities.slice(index * CALLS_PER_ROW, end),
        ...(end < activities.length ? { continuesWorkLog: true } : {}),
      };
    });
    workDetailRows.set(entry, parts);
  }
  return parts;
}

export interface RunFoldExpansionController {
  readonly getState: () => RunFoldExpansionState;
  readonly toggle: (runId: RunId, deferredWorkItemIds?: ReadonlyArray<string>) => void;
  readonly syncPresentedFolds: (presented: ReadonlyArray<ThreadFeedEntry>) => void;
  readonly activate: () => void;
  readonly dispose: () => void;
}

export function createRunFoldExpansionController(input: {
  readonly loadAnchor: (workAnchorId: string) => Promise<boolean>;
  readonly onStateChange: (state: RunFoldExpansionState) => void;
}): RunFoldExpansionController {
  let state: RunFoldExpansionState = INITIAL_RUN_FOLD_EXPANSION_STATE;
  const inFlight = new Map<RunId, { readonly anchorsKey: string; readonly token: number }>();
  const attemptedByRun = new Map<RunId, string>();
  let nextToken = 0;
  let disposed = false;

  const setState = (next: RunFoldExpansionState) => {
    state = next;
    input.onStateChange(state);
  };

  const loadAnchors = (runId: RunId, anchors: ReadonlyArray<string>, force: boolean) => {
    const anchorsKey = deferredWorkAnchorsKey(anchors);
    if (disposed || anchorsKey.length === 0) return;
    if (inFlight.get(runId)?.anchorsKey === anchorsKey) return;
    if (!force && attemptedByRun.get(runId) === anchorsKey) return;
    const anchorIds = anchorsKey.split("\n");
    const token = ++nextToken;
    inFlight.set(runId, { anchorsKey, token });
    attemptedByRun.set(runId, anchorsKey);
    void Promise.all(
      anchorIds.map((workAnchorId) => input.loadAnchor(workAnchorId).catch(() => false)),
    ).then((results) => {
      if (disposed || inFlight.get(runId)?.token !== token) return;
      inFlight.delete(runId);
      if (!state.expandedRuns.has(runId)) return;
      const failed = results.some((ok) => !ok);
      if (failed) {
        if (state.failedAnchorsByRun.get(runId) === anchorsKey) return;
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.set(runId, anchorsKey);
        setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
      } else if (state.failedAnchorsByRun.has(runId)) {
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.delete(runId);
        setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
      }
    });
  };

  return {
    getState: () => state,
    toggle: (runId, deferredWorkItemIds) => {
      if (disposed) return;
      const anchors = deferredWorkItemIds ?? [];
      const anchorsKey = deferredWorkAnchorsKey(anchors);
      if (state.expandedRuns.has(runId)) {
        if (anchorsKey.length > 0 && state.failedAnchorsByRun.get(runId) === anchorsKey) {
          const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
          failedAnchorsByRun.delete(runId);
          setState({ expandedRuns: state.expandedRuns, failedAnchorsByRun });
          loadAnchors(runId, anchors, true);
          return;
        }
        const expandedRuns = new Set(state.expandedRuns);
        expandedRuns.delete(runId);
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.delete(runId);
        inFlight.delete(runId);
        attemptedByRun.delete(runId);
        setState({ expandedRuns, failedAnchorsByRun });
        return;
      }
      const expandedRuns = new Set(state.expandedRuns);
      expandedRuns.add(runId);
      const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
      failedAnchorsByRun.delete(runId);
      setState({ expandedRuns, failedAnchorsByRun });
      if (anchorsKey.length > 0) {
        loadAnchors(runId, anchors, true);
      }
    },
    syncPresentedFolds: (presented) => {
      if (disposed) return;
      const activeAnchorsByRun = new Map<RunId, string>();
      for (const entry of presented) {
        if (entry.type !== "run-fold") continue;
        const anchorsKey = deferredWorkAnchorsKey(entry.deferredWorkItemIds);
        if (anchorsKey.length > 0) activeAnchorsByRun.set(entry.runId, anchorsKey);
        if (
          entry.expanded &&
          anchorsKey.length > 0 &&
          state.failedAnchorsByRun.get(entry.runId) !== anchorsKey
        ) {
          loadAnchors(entry.runId, entry.deferredWorkItemIds ?? [], false);
        }
      }
      for (const runId of attemptedByRun.keys()) {
        if (activeAnchorsByRun.get(runId) !== attemptedByRun.get(runId)) {
          attemptedByRun.delete(runId);
        }
      }
    },
    activate: () => {
      disposed = false;
    },
    dispose: () => {
      disposed = true;
      inFlight.clear();
      attemptedByRun.clear();
    },
  };
}
