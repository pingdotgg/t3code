// apps/mobile's features/review/useNativeReviewDiffHighlighting.ts, without its tracing. The
// Nitro view reports a patch's delivery through setTokensPatchJson's promise instead of events.
import type { HighlightScheme } from "../../lib/highlights.ts";

import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useRef, useState } from "react";

import {
  highlightNativeReviewDiffVisibleRows,
  type NativeReviewDiffHighlightChunk,
} from "./nativeReviewDiffHighlighter.ts";
import type { NativeReviewDiffFile, NativeReviewDiffRow } from "./nativeReviewDiffTypes.ts";

import {
  createReviewDiffHighlightScheduler,
  type NativeReviewVisibleRange,
} from "./reviewDiffHighlightScheduler.ts";

/** A token patch for the native view, with the keys its delivery is acknowledged by. */
export interface NativeReviewTokenPatch {
  readonly resetKey: string;
  readonly chunkIndex: number;
  readonly json: string;
}

interface PendingTokenPatch extends NativeReviewTokenPatch {
  readonly rowIds: string[];
}

function createEmptyTokenPatch(resetKey: string): NativeReviewTokenPatch {
  return { resetKey, chunkIndex: -1, json: JSON.stringify({ resetKey, tokensByRowId: {} }) };
}

export function useNativeReviewDiffHighlighting(input: {
  readonly files: ReadonlyArray<NativeReviewDiffFile>;
  readonly rows: ReadonlyArray<NativeReviewDiffRow>;
  readonly scheme: HighlightScheme;
  readonly collapsedFileIds: ReadonlySet<string>;
  readonly resetKey: string;
  readonly enabled: boolean;
}) {
  const { collapsedFileIds, enabled, files, resetKey, rows, scheme } = input;
  const highlightedRowIdsRef = useRef<Set<string>>(new Set());
  const viewportScope = `${enabled}:${resetKey}:${rows.length}`;
  const [viewport, setViewport] = useState<{
    scope: string;
    range: NativeReviewVisibleRange | null;
  }>(() => ({ scope: viewportScope, range: null }));
  const visibleChunkIndexRef = useRef(0);
  // Keep undelivered chunks, rather than repeatedly serializing every highlighted row.
  const pendingPatchesRef = useRef<PendingTokenPatch[]>([]);
  const [tokensPatch, setTokensPatch] = useState(() => createEmptyTokenPatch(resetKey));
  const [scheduler] = useState(() =>
    createReviewDiffHighlightScheduler((range) =>
      setViewport((current) => ({ ...current, range })),
    ),
  );

  // Effect on purpose: the native highlighter's token stream and the scheduler's timers must
  // reset with the diff the view shows, and be cancelled when it unmounts.
  useEffect(() => {
    const previousRange = scheduler.reset();
    highlightedRowIdsRef.current = new Set();
    pendingPatchesRef.current = [];
    // oxlint-disable-next-line react/set-state-in-effect -- Resetting the native highlighter clears the viewport and token-patch snapshots together.
    setViewport({ scope: viewportScope, range: null });
    setTokensPatch(createEmptyTokenPatch(resetKey));
    // A token reset need not produce another native range event. Reuse only an
    // observed viewport, with the same coalescing that lets a new jump replace it.
    if (previousRange) scheduler.update(previousRange);
    return () => scheduler.cancel();
  }, [resetKey, scheduler, viewportScope]);

  // Effect on purpose: abortable async highlighting tied to the visible range's lifetime.
  useEffect(() => {
    if (!enabled || rows.length === 0 || !viewport.range || viewport.scope !== viewportScope) {
      return;
    }

    const abortController = new AbortController();
    const requestRange = viewport.range;

    const enqueueChunk = (result: NativeReviewDiffHighlightChunk) => {
      if (abortController.signal.aborted || result.rowCount === 0) return;
      const retryableRowIds = new Set(result.retryableRowIds);
      const rowIds = Object.keys(result.tokensByRowId);
      for (const rowId of rowIds) {
        if (!retryableRowIds.has(rowId)) highlightedRowIdsRef.current.add(rowId);
      }
      const chunkIndex = visibleChunkIndexRef.current++;
      const json = JSON.stringify({
        resetKey,
        chunkIndex,
        fileId: "visible",
        filePath: "visible rows",
        language: "diff",
        lineCount: result.rowCount,
        durationMs: result.durationMs,
        tokensByRowId: result.tokensByRowId,
      });
      const patch = { resetKey, chunkIndex, json, rowIds };
      pendingPatchesRef.current.push(patch);
      if (pendingPatchesRef.current.length === 1) setTokensPatch(patch);
    };

    void (async () => {
      // Deliver viewport tokens before offscreen source fetches can delay them.
      let retryableViewportRowIds: ReadonlyArray<string> = [];
      for (const overscanRows of [0, undefined]) {
        const deliveredRowIds = new Set<string>();
        const settled = await settlePromise(() =>
          highlightNativeReviewDiffVisibleRows({
            files,
            rows,
            scheme,
            collapsedFileIds,
            firstRowIndex: requestRange.firstRowIndex,
            lastRowIndex: requestRange.lastRowIndex,
            overscanRows,
            alreadyHighlightedRowIds:
              retryableViewportRowIds.length > 0
                ? new Set([...highlightedRowIdsRef.current, ...retryableViewportRowIds])
                : highlightedRowIdsRef.current,
            signal: abortController.signal,
            onChunk: (chunk) => {
              // Provisional rows still need the final result's tokens.
              const retryable = new Set(chunk.retryableRowIds);
              for (const rowId of Object.keys(chunk.tokensByRowId)) {
                if (!retryable.has(rowId)) deliveredRowIds.add(rowId);
              }
              enqueueChunk(chunk);
            },
          }),
        );
        if (abortController.signal.aborted) return;
        if (AsyncResult.isFailure(settled)) {
          console.warn("[review-sheet] native visible highlight failed", {
            error: squashAtomCommandFailure(settled),
            resetKey,
            scheme,
            collapsedFileIds,
            firstRowIndex: requestRange.firstRowIndex,
            lastRowIndex: requestRange.lastRowIndex,
          });
          return;
        }
        const result = settled.value;
        if (result.rowCount === 0) continue;
        retryableViewportRowIds = result.retryableRowIds;

        const remaining = Object.fromEntries(
          Object.entries(result.tokensByRowId).filter(([rowId]) => !deliveredRowIds.has(rowId)),
        );
        enqueueChunk({
          ...result,
          tokensByRowId: remaining,
          rowCount: Object.keys(remaining).length,
        });
      }
    })();

    return () => {
      abortController.abort();
    };
  }, [collapsedFileIds, enabled, files, resetKey, rows, scheme, viewport, viewportScope]);

  const acknowledgeTokenPatch = (payload: Omit<NativeReviewTokenPatch, "json">) => {
    const pending = pendingPatchesRef.current;
    const head = pending[0];
    if (!head || payload.resetKey !== head.resetKey || payload.chunkIndex !== head.chunkIndex)
      return;
    pending.shift();
    setTokensPatch(pending[0] ?? createEmptyTokenPatch(head.resetKey));
  };

  const rejectTokenPatch = (payload: Omit<NativeReviewTokenPatch, "json">) => {
    const head = pendingPatchesRef.current[0];
    if (!head || payload.resetKey !== head.resetKey || payload.chunkIndex !== head.chunkIndex)
      return;
    for (const rowId of head.rowIds) highlightedRowIdsRef.current.delete(rowId);
    // Retry these rows only on a later viewport request, not in a failure loop.
    acknowledgeTokenPatch(payload);
  };

  return {
    rejectTokenPatch,
    acknowledgeTokenPatch,
    tokensPatch,
    updateVisibleRange: scheduler.update,
  };
}
