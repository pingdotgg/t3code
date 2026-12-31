import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  INITIAL_RUN_FOLDS,
  toggleRunFold,
  type RunFolds,
} from "@t3tools/client-runtime/work-log/run-folds";
import type { RunId } from "@t3tools/contracts/baseSchemas";

export interface RunFoldExpansionState {
  readonly runFolds: RunFolds;
  /** Maps each failed run fold to the joined anchor IDs key that failed. */
  readonly failedAnchorsByRun: ReadonlyMap<RunId, string>;
}

export const INITIAL_RUN_FOLD_EXPANSION_STATE: RunFoldExpansionState = {
  runFolds: INITIAL_RUN_FOLDS,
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

export interface RunFoldExpansionController {
  readonly getState: () => RunFoldExpansionState;
  readonly toggle: (runId: RunId, deferredWorkItemIds?: ReadonlyArray<string>) => void;
  /**
   * Applies client-runtime's fold rules for the pass presenting them, so it notifies only when a
   * closed fold drops its load failure.
   */
  readonly updateFolds: (update: (folds: RunFolds) => RunFolds) => RunFolds;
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

  /** Drops the load records of folds that just closed, so opening one again loads its work again. */
  const withFolds = (runFolds: RunFolds): RunFoldExpansionState => {
    const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
    for (const runId of state.runFolds.expandedRunIds) {
      if (runFolds.expandedRunIds.has(runId)) continue;
      failedAnchorsByRun.delete(runId);
      inFlight.delete(runId);
      attemptedByRun.delete(runId);
    }
    return { runFolds, failedAnchorsByRun };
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
      if (!state.runFolds.expandedRunIds.has(runId)) return;
      const failed = results.some((ok) => !ok);
      if (failed) {
        if (state.failedAnchorsByRun.get(runId) === anchorsKey) return;
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.set(runId, anchorsKey);
        setState({ ...state, failedAnchorsByRun });
      } else if (state.failedAnchorsByRun.has(runId)) {
        const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
        failedAnchorsByRun.delete(runId);
        setState({ ...state, failedAnchorsByRun });
      }
    });
  };

  return {
    getState: () => state,
    toggle: (runId, deferredWorkItemIds) => {
      if (disposed) return;
      const anchors = deferredWorkItemIds ?? [];
      const anchorsKey = deferredWorkAnchorsKey(anchors);
      if (state.runFolds.expandedRunIds.has(runId)) {
        if (anchorsKey.length > 0 && state.failedAnchorsByRun.get(runId) === anchorsKey) {
          const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
          failedAnchorsByRun.delete(runId);
          setState({ ...state, failedAnchorsByRun });
          loadAnchors(runId, anchors, true);
          return;
        }
        setState(withFolds(toggleRunFold(state.runFolds, runId)));
        return;
      }
      const failedAnchorsByRun = new Map(state.failedAnchorsByRun);
      failedAnchorsByRun.delete(runId);
      setState({ runFolds: toggleRunFold(state.runFolds, runId), failedAnchorsByRun });
      if (anchorsKey.length > 0) {
        loadAnchors(runId, anchors, true);
      }
    },
    updateFolds: (update) => {
      const runFolds = update(state.runFolds);
      if (runFolds !== state.runFolds) {
        const next = withFolds(runFolds);
        if (next.failedAnchorsByRun.size < state.failedAnchorsByRun.size) setState(next);
        else state = next;
      }
      return runFolds;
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
