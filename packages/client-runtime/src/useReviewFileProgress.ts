// oxlint-disable effecttsgo/global-timers -- React owns the debounced UI lifecycle and clears its timer on scope changes and unmount.
import { isAtomCommandInterrupted } from "./state/runtime.ts";
import type { AsyncResult } from "effect/reactivity";
import type { PullRequestFilesViewedResult } from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  countViewedPaths,
  isFileViewed,
  isStaleViewedState,
  revertFileViewedOverlay,
  settleFileViewedOverlay,
  toFileViewedBatch,
  toFileViewedStates,
  type FileViewedOverlay,
  type FileViewedStates,
  type FileViewedPress,
} from "./reviewFileViewed.ts";

/**
 * How long presses gather before the host is told. Long enough that ticking down a file list
 * costs one request rather than one per file, short enough that a reader who ticks one file and
 * closes the tab has already been recorded.
 */
const FLUSH_DELAY_MS = 400;

const NO_OVERLAY: FileViewedOverlay = new Map();

export interface PullRequestFilesViewedView {
  /** Whether anything remembers this at all, which is what hides the whole control. */
  readonly enabled: boolean;
  readonly isViewed: (path: string) => boolean;
  /** This file has been pushed to since it was cleared. */
  readonly isStale: (path: string) => boolean;
  readonly setViewed: (path: string, viewed: boolean, revision?: string) => void;
  /** How many of the files on screen are ticked off. */
  readonly viewedCount: number;
  /** The host had more files than the read covered, so the count above may be short. */
  readonly truncated: boolean;
  /**
   * Why the marks could not be read, when they could not. The boxes fall back to the last answer
   * there was, or to empty when there has not been one, and neither of those says so on its own:
   * a reader who sees every box unticked has no way to tell a fresh review from a failed read.
   */
  readonly error: string | null;
  /** Re-ask the host, for the page's refresh button, which goes around the host's cache. */
  readonly refresh: () => void;
}

/**
 * Which files this reader has already cleared. The marks live on the server rather than in this
 * tab, so a review carried on from another machine picks up where it was left. Presses show
 * immediately and are held over the server's answer until a read that could have seen them comes
 * back, so the checkbox never waits on a round trip and never outlasts the record behind it.
 */
export function useReviewFileProgress(options: {
  readonly scopeKey: string;
  readonly enabled: boolean;
  readonly paths: ReadonlyArray<string>;
  readonly headSha?: string | null | undefined;
  readonly query: {
    readonly data: PullRequestFilesViewedResult | null;
    readonly error: string | null;
    readonly refresh: () => void;
  };
  readonly save: (
    files: ReadonlyArray<{ path: string; viewed: boolean }>,
  ) => Promise<AsyncResult.Success<void, unknown> | AsyncResult.Failure<void, unknown>>;
  readonly onError: () => void;
}): PullRequestFilesViewedView {
  const { scopeKey, enabled, paths, query, save, onError } = options;
  const refresh = query.refresh;
  // `query.data` holds the last answer through a failure, so the boxes stay where the host last
  // put them rather than emptying under the reader; the error travels with them, because ticks
  // that stopped being refreshed look exactly like ticks that are current.
  const states = useMemo(() => toFileViewedStates(query.data), [query.data]);
  const truncated = query.data?.truncated === true;
  const error = query.error;
  const [overlay, setOverlay] = useState<FileViewedOverlay>(NO_OVERLAY);

  // Presses waiting for the next flush, and, for every path a request is already carrying, which
  // request that is. A path pressed again while its request is out belongs to the later request
  // from then on, and the earlier one stops answering for it. Both are refs rather than state:
  // nothing on screen reads them, and the flush must see the latest.
  const queued = useRef<Map<string, FileViewedPress>>(new Map());
  const sentBy = useRef<Map<string, number>>(new Map());
  const requests = useRef(0);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Everything held here belongs to one change request on one environment. The environment is
  // part of that: two of them can hand out the same project id, and a press made against one
  // must never be answered for by the other.
  const scope = useRef(scopeKey);

  // The host's answer as it stood when a completed write was acknowledged, per path. The first
  // answer that differs from it is the first read that could have seen the write, which is what
  // retires the press rather than the host happening to agree with it.
  const answeredFrom = useRef<Map<string, FileViewedStates | null>>(new Map());
  const statesRef = useRef(states);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Async write completion must read the latest committed review state.
  useLayoutEffect(() => {
    statesRef.current = states;
  }, [states]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile optimistic writes with authoritative host reads.
  useEffect(() => {
    const pending = new Set([...queued.current.keys(), ...sentBy.current.keys()]);
    const answered = new Set<string>();
    for (const [path, from] of answeredFrom.current) {
      // A truncated read cannot answer for a file it did not include.
      if (pending.has(path) || from === states || (truncated && !states?.has(path))) continue;
      answered.add(path);
      answeredFrom.current.delete(path);
    }
    setOverlay((current) => settleFileViewedOverlay(current, states, pending, answered));
  }, [states, truncated]);

  const flush = useCallback(() => {
    flushTimer.current = null;
    const batch = toFileViewedBatch(queued.current);
    if (batch.length === 0) return;
    queued.current = new Map();
    const sentFrom = scope.current;
    const request = ++requests.current;
    for (const file of batch) sentBy.current.set(file.path, request);
    void save(batch).then((result) => {
      const mine = batch
        .map((file) => file.path)
        .filter((path) => sentBy.current.get(path) === request);
      for (const path of mine) sentBy.current.delete(path);
      // The reader has moved on, and what is on screen now has nothing to do with this answer.
      if (scope.current !== sentFrom) return;
      if (result._tag === "Failure") {
        // The host never heard these, so the ticks go back to whatever it last said. Only the
        // paths this request still answers for: one pressed again since is waiting on a request
        // of its own, or on the next flush, and that press is the one on screen.
        const owned = new Set(mine.filter((path) => !queued.current.has(path)));
        setOverlay((current) => revertFileViewedOverlay(current, batch, owned));
        // Silent when nothing was still this request's to answer for, so nothing on screen went
        // back, and when the connection went away mid-flight, which the reader is already being
        // told about and which the host never refused.
        if (owned.size > 0 && !isAtomCommandInterrupted(result)) {
          onError();
          refresh();
        }
        return;
      }
      // Answered for from the next read on, whatever it says. A push landing between the write
      // and that read comes back as `dismissed`, and the press must not stand over it.
      for (const path of mine) answeredFrom.current.set(path, statesRef.current);
      refresh();
    });
  }, [onError, refresh, save]);

  // Read through a ref rather than closed over: `setViewed` is handed to every file header the
  // viewer draws, and a new identity per render would rebuild all of them.
  const flushRef = useRef(flush);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Scope cleanup must flush through the latest committed writer.
  useLayoutEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  // Leaving a change request, the environment it lives on, or the page itself records what was
  // pressed and then drops the rest. The flush kept here is the one bound to the scope being
  // left, which is what sends those last presses where they were meant to go.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Flush pending network writes before the review scope disappears.
  useEffect(() => {
    const flushScope = flushRef.current;
    scope.current = scopeKey;
    return () => {
      if (flushTimer.current !== null) {
        clearTimeout(flushTimer.current);
        flushScope();
      }
      queued.current = new Map();
      sentBy.current = new Map();
      answeredFrom.current = new Map();
      setOverlay(NO_OVERLAY);
    };
  }, [scopeKey]);

  const refreshRef = useRef(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Host refresh callbacks must use the latest committed reader.
  useLayoutEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  const refreshFromHost = useCallback(() => refreshRef.current(), []);

  const previousHead = useRef(options.headSha);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A changed remote head requires a fresh host review state.
  useEffect(() => {
    if (previousHead.current !== options.headSha && enabled) refreshFromHost();
    previousHead.current = options.headSha;
  }, [enabled, options.headSha, refreshFromHost]);

  const setViewed = useCallback((path: string, viewed: boolean, revision?: string) => {
    setOverlay((current) => new Map(current).set(path, viewed));
    queued.current.set(path, { viewed, revision });
    if (flushTimer.current !== null) clearTimeout(flushTimer.current);
    flushTimer.current = setTimeout(() => flushRef.current(), FLUSH_DELAY_MS);
  }, []);

  const isViewed = useCallback(
    (path: string) => isFileViewed(path, states, overlay),
    [overlay, states],
  );
  const isStale = useCallback(
    (path: string) => !overlay.has(path) && isStaleViewedState(states?.get(path)),
    [overlay, states],
  );
  const viewedCount = useMemo(
    () => countViewedPaths(paths, states, overlay),
    [overlay, paths, states],
  );

  // One identity per change of what it says: the viewer keys every file it draws off this.
  return useMemo(
    () => ({
      enabled,
      isViewed,
      isStale,
      setViewed,
      viewedCount,
      truncated,
      error,
      refresh: refreshFromHost,
    }),
    [enabled, error, isStale, isViewed, refreshFromHost, setViewed, truncated, viewedCount],
  );
}
