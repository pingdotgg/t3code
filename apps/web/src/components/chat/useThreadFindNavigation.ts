import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { ThreadFindMatch } from "./threadFind";
import {
  rangeElement,
  THREAD_FIND_SCROLL_SELECTOR,
  useThreadFindHighlights,
} from "./threadFindHighlights";

const FIND_MATCH_VIEW_MARGIN = 96;
const FIND_HORIZONTAL_MARGIN = 16;
const TRUNCATED_TEXT_SELECTOR =
  "[data-thread-find-text].truncate, [data-thread-find-text] .truncate";
const FIND_SCROLL_VIEWPORT_SELECTOR = `pre, .chat-markdown-table-container [data-slot="scroll-area-viewport"], ${TRUNCATED_TEXT_SELECTOR}`;

type FindEntries = readonly { readonly id: string }[];

interface RevealInputs {
  readonly matchKey: string | null;
  readonly rowIndex: number;
  readonly entries: FindEntries;
  readonly listReady: boolean;
  readonly historyLoading: boolean;
  readonly historyError: string | null;
  readonly contentInsetEndAdjustment: number;
  readonly container: HTMLElement | null;
}

/** Positioning bookkeeping that outlives a render: pending jumps and the pinned match during paging. */
interface RevealState {
  positioning: { key: string; rowIndex: number; entries: FindEntries } | null;
  settledMatch: string | null;
  activeRange: Range | null;
  truncatedElement: HTMLElement | null;
  horizontalViewport: HTMLElement | null;
  pagingPosition: { key: string; entries: FindEntries; top: number } | null;
  revealedMatch: string | null;
  positionedEntries: FindEntries | null;
}

/** How far to scroll a viewport spanning `viewStart` to `viewEnd` to show a match with some margin. */
function revealDelta(
  start: number,
  end: number,
  viewStart: number,
  viewEnd: number,
  maxMargin = FIND_MATCH_VIEW_MARGIN,
): number {
  const margin = Math.min(maxMargin, Math.max(0, (viewEnd - viewStart - (end - start)) / 2));
  const before = start - (viewStart + margin);
  const after = end - (viewEnd - margin);
  // A match larger than the viewport aligns its start; aligning its end would push the start out
  // and the next pass would scroll back, so the viewport would oscillate.
  return before < 0 ? before : after > 0 ? Math.min(after, before) : 0;
}

function resetTruncatedElement(state: RevealState): void {
  const previous = state.truncatedElement;
  if (!previous) return;
  previous.scrollLeft = 0;
  previous.style.textOverflow = "";
  state.truncatedElement = null;
}

function revealHorizontally(range: Range): boolean {
  let revealed = true;
  for (
    let horizontalViewport = rangeElement(range.startContainer)?.closest<HTMLElement>(
      FIND_SCROLL_VIEWPORT_SELECTOR,
    );
    horizontalViewport;
    horizontalViewport = horizontalViewport.parentElement?.closest<HTMLElement>(
      FIND_SCROLL_VIEWPORT_SELECTOR,
    )
  ) {
    const rect = range.getBoundingClientRect();
    const viewport = horizontalViewport.getBoundingClientRect();
    if (rect.height === 0 || viewport.width === 0) {
      revealed = false;
      continue;
    }
    const delta = revealDelta(
      rect.left,
      rect.right,
      viewport.left,
      viewport.right,
      FIND_HORIZONTAL_MARGIN,
    );
    if (delta !== 0) horizontalViewport.scrollLeft += delta;
  }
  return revealed;
}

/**
 * Brings the active match into view. Async continuations re-enter with the
 * inputs current by then, and stop once the match changes or the list unmounts.
 */
function revealThreadFindMatch(
  range: Range | null,
  inputs: RevealInputs,
  context: {
    readonly state: RevealState;
    readonly listRef: RefObject<LegendListRef | null>;
    readonly readInputs: () => RevealInputs;
    /** The reveal moved the list; a match already in view scrolls nothing. */
    readonly onJump: () => void;
  },
): void {
  const { state, listRef, readInputs, onJump } = context;
  const {
    matchKey,
    rowIndex,
    entries,
    listReady,
    historyLoading,
    historyError,
    contentInsetEndAdjustment,
    container,
  } = inputs;
  const activeRange = matchKey ? range : null;
  const startElement = activeRange ? rangeElement(activeRange.startContainer) : null;
  const currentTruncated = startElement?.closest<HTMLElement>(TRUNCATED_TEXT_SELECTOR) ?? null;
  if (state.truncatedElement !== currentTruncated) {
    resetTruncatedElement(state);
    // An ellipsis can still hide text even after its range scrolls into view.
    if (currentTruncated) currentTruncated.style.textOverflow = "clip";
    state.truncatedElement = currentTruncated;
  }
  const currentHorizontal =
    startElement?.closest<HTMLElement>(FIND_SCROLL_VIEWPORT_SELECTOR) ?? null;
  const horizontalChanged = state.horizontalViewport !== currentHorizontal;
  if (!currentHorizontal) state.horizontalViewport = null;
  state.activeRange = activeRange;
  if (!matchKey) {
    state.positioning = null;
    state.settledMatch = null;
    state.revealedMatch = null;
    state.pagingPosition = null;
    return;
  }
  const list = listRef.current;
  const stillCurrent = () =>
    list !== null && listRef.current === list && readInputs().matchKey === matchKey;
  const revealAgain = () => revealThreadFindMatch(state.activeRange, readInputs(), context);
  const pagingPosition = state.pagingPosition;
  if (pagingPosition && pagingPosition.key !== matchKey) state.pagingPosition = null;
  if (
    range?.startContainer.isConnected &&
    pagingPosition?.key === matchKey &&
    pagingPosition.entries !== entries
  ) {
    const restore = () => {
      const pinned = state.pagingPosition;
      const currentRange = state.activeRange;
      if (!stillCurrent() || !pinned || !currentRange?.startContainer.isConnected) return;
      const delta = currentRange.getBoundingClientRect().top - pinned.top;
      const scroll = listRef.current?.getState?.().scroll;
      if (Math.abs(delta) >= 1 && typeof scroll === "number")
        listRef.current?.scrollToOffset({ offset: scroll + delta, animated: false });
    };
    pagingPosition.entries = entries;
    restore();
    // The list measures newly inserted activity after the first layout pass.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        restore();
        if (!readInputs().historyLoading && state.pagingPosition === pagingPosition)
          state.pagingPosition = null;
      }),
    );
  }
  if (historyError) state.pagingPosition = null;
  if (state.revealedMatch === matchKey) {
    if (activeRange && currentHorizontal && horizontalChanged) {
      if (revealHorizontally(activeRange)) state.horizontalViewport = currentHorizontal;
    }
    return;
  }
  if (!listReady || rowIndex < 0) return;
  const materialize = () => {
    const previous = state.positioning;
    if (
      !list ||
      (previous?.key === matchKey && previous.rowIndex === rowIndex && previous.entries === entries)
    )
      return;
    // Activity can insert rows during LegendList layout; retarget pending jumps.
    const request = { key: matchKey, rowIndex, entries };
    state.positioning = request;

    void list
      .scrollToIndex({
        index: rowIndex,
        animated: false,
        viewOffset: FIND_MATCH_VIEW_MARGIN,
      })
      .then(() => {
        if (state.positioning !== request || !stillCurrent()) return;

        state.positionedEntries = entries;
        state.settledMatch = matchKey;
        onJump();
        revealAgain();
      });
  };
  if (!activeRange) {
    if (container) materialize();
    return;
  }

  if (revealHorizontally(activeRange)) state.horizontalViewport = currentHorizontal;
  let rect = activeRange.getBoundingClientRect();
  const viewport = container?.getBoundingClientRect();
  if (!viewport || rect.height === 0) return;
  const body = rangeElement(activeRange.startContainer)?.closest(THREAD_FIND_SCROLL_SELECTOR);
  if (body) {
    const bodyRect = body.getBoundingClientRect();
    body.scrollTop += revealDelta(rect.top, rect.bottom, bodyRect.top, bodyRect.bottom);
    rect = activeRange.getBoundingClientRect();
  }
  const delta = revealDelta(
    rect.top,
    rect.bottom,
    viewport.top,
    viewport.bottom - contentInsetEndAdjustment,
  );
  // DOM text can precede settled row sizes; wait before measuring offscreen matches.
  if (
    Math.abs(delta) >= 1 &&
    state.positionedEntries !== entries &&
    state.settledMatch !== matchKey
  ) {
    materialize();
    return;
  }
  const scroll = list?.getState?.().scroll;
  state.positionedEntries = entries;

  state.revealedMatch = matchKey;
  if (historyLoading) state.pagingPosition = { key: matchKey, entries, top: rect.top - delta };
  if (Math.abs(delta) >= 1 && typeof scroll === "number") {
    list?.scrollToOffset({ offset: scroll + delta, animated: false });
    onJump();
    requestAnimationFrame(() => {
      if (!stillCurrent()) return;
      if (
        listRef.current?.getState?.().scroll === scroll &&
        activeRange.getBoundingClientRect().top === rect.top
      )
        return;
      state.revealedMatch = null;
      revealAgain();
    });
  }
}

export function useThreadFindNavigation({
  container,
  query,
  match,
  navigationId,
  rowIndex,
  entries,
  listRef,
  contentInsetEndAdjustment,
  listReady,
  historyControls,
  deferredTurnKey = null,
  onJump,
}: {
  container: HTMLElement | null;
  query: string;
  match: ThreadFindMatch | null;
  navigationId: number;
  rowIndex: number;
  entries: FindEntries;
  listRef: RefObject<LegendListRef | null>;
  contentInsetEndAdjustment: number;
  listReady: boolean;
  historyControls?:
    | {
        readonly hasMoreHistory: boolean;
        readonly gaps?: ReadonlyArray<unknown>;
        readonly loading: boolean;
        readonly error: string | null;
        readonly onLoadEarlier: (throughEntryId?: string, runId?: ThreadFindMatch["runId"]) => void;
      }
    | undefined;
  deferredTurnKey?: string | null;
  onJump: () => void;
}) {
  const matchKey = match ? `${navigationId}:${query}:${match.entryId}:${match.occurrence}` : null;
  const historyLoading = historyControls?.loading ?? false;
  const historyError = historyControls?.error ?? null;
  const stateRef = useRef<RevealState>({
    positioning: null,
    settledMatch: null,
    activeRange: null,
    truncatedElement: null,
    horizontalViewport: null,
    pagingPosition: null,
    revealedMatch: null,
    positionedEntries: null,
  });
  const readInputs = useEffectEvent((): RevealInputs => ({
    matchKey,
    rowIndex,
    entries,
    listReady,
    historyLoading,
    historyError,
    contentInsetEndAdjustment,
    container,
  }));
  // H/Z: stays an effect. The listener compares against the entries rendered at
  // scroll time; the viewport ref callback in MessagesTimeline cannot read
  // them without a latest-ref mirror, and capturing them would re-attach the
  // viewport (observers, citation dismissal) on every streamed entry.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a scroll listener to the timeline container to track the active match position
  useEffect(() => {
    if (!container) return;
    const onScroll = () => {
      const state = stateRef.current;
      const position = state.pagingPosition;
      const range = state.activeRange;
      if (
        !position ||
        position.entries !== readInputs().entries ||
        !range?.startContainer.isConnected
      )
        return;
      const rect = range.getBoundingClientRect();
      const viewport = container.getBoundingClientRect();
      if (rect.bottom < viewport.top || rect.top > viewport.bottom) state.pagingPosition = null;
      else position.top = rect.top;
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      resetTruncatedElement(stateRef.current);
      stateRef.current.horizontalViewport = null;
    };
  }, [container]);
  const requestedPagesRef = useRef<{ key: string | null; pages: Set<string> }>({
    key: null,
    pages: new Set(),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests earlier history pages until the active match's entry is loaded
  useEffect(() => {
    if (requestedPagesRef.current.key !== matchKey)
      requestedPagesRef.current = { key: matchKey, pages: new Set() };
    if (
      !match ||
      !listReady ||
      rowIndex >= 0 ||
      entries.some((entry) => entry.id === match.entryId)
    )
      return;
    // An entry the timeline lacks is above its top, in a gap a jump left, or inside a deferred turn.
    const unloaded =
      historyControls?.hasMoreHistory ||
      (historyControls?.gaps?.length ?? 0) > 0 ||
      deferredTurnKey !== null;
    if (!historyControls || !unloaded || historyControls.loading) return;
    // A failed request is not retried for the same match and page; a new match retries.
    const cursor = `${entries[0]?.id ?? "first"}:${deferredTurnKey ?? ""}`;
    if (requestedPagesRef.current.pages.has(cursor)) return;
    requestedPagesRef.current.pages.add(cursor);

    historyControls.onLoadEarlier(match.entryId, match.runId);
  }, [deferredTurnKey, entries, historyControls, listReady, match, matchKey, rowIndex]);
  const reveal = useEffectEvent((range: Range | null, inputs: RevealInputs) =>
    revealThreadFindMatch(range, inputs, { state: stateRef.current, listRef, readInputs, onJump }),
  );

  useThreadFindHighlights({
    container,
    query,
    activeRowId: match?.entryId ?? null,
    activeOccurrence: match?.occurrence ?? 0,
    navigationId,
    onActiveRange: (range) => reveal(range, readInputs()),
  });
  // Positioning also depends on the list: a loaded page or a shifted row must
  // retry the jump for the same selection. Declared after the highlight
  // effects so it reuses the range they just resolved.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to the active match after commit when rows or the loaded page change
  useEffect(() => {
    reveal(stateRef.current.activeRange, {
      matchKey,
      rowIndex,
      entries,
      listReady,
      historyLoading,
      historyError,
      contentInsetEndAdjustment,
      container,
    });
  }, [
    container,
    matchKey,
    rowIndex,
    entries,
    listReady,
    historyLoading,
    historyError,
    contentInsetEndAdjustment,
  ]);
}
