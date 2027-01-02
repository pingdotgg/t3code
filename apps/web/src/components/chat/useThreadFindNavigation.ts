import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { ThreadFindMatch } from "./threadFind";
import {
  rangeElement,
  THREAD_FIND_SCROLL_SELECTOR,
  useThreadFindHighlights,
} from "./threadFindHighlights";

const FIND_MATCH_VIEW_MARGIN = 96;
const TRUNCATED_TEXT = "[data-thread-find-text].truncate, [data-thread-find-text] .truncate";
const FIND_SCROLL_VIEWPORT_SELECTOR = `pre, .chat-markdown-table-container [data-slot="scroll-area-viewport"], ${TRUNCATED_TEXT}`;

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
  /** The label whose ellipsis is off while it shows the match. */
  truncated: HTMLElement | null;
  /** The scroller last moved to the match; a remounted row brings a new one that needs it again. */
  horizontal: Element | null;
  pagingPosition: { key: string; entries: FindEntries; top: number } | null;
  revealedMatch: string | null;
  positionedEntries: FindEntries | null;
}

function setTruncated(state: RevealState, next: HTMLElement | null) {
  if (state.truncated === next) return;
  if (state.truncated) {
    state.truncated.scrollLeft = 0;
    state.truncated.style.textOverflow = "";
  }
  if (next) next.style.textOverflow = "clip";
  state.truncated = next;
}

/** How far to scroll a viewport spanning `top` to `bottom` to show a match with some margin. */
function revealDelta(rect: DOMRect, top: number, bottom: number): number {
  const margin = Math.min(FIND_MATCH_VIEW_MARGIN, Math.max(0, (bottom - top - rect.height) / 2));
  const above = rect.top - (top + margin);
  const below = rect.bottom - (bottom - margin);
  // A match taller than the viewport aligns its top; aligning its bottom would push the top out
  // and the next pass would scroll back, so the timeline would oscillate.
  return above < 0 ? above : below > 0 ? Math.min(below, above) : 0;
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
  state.activeRange = matchKey ? range : null;
  const start = state.activeRange && rangeElement(state.activeRange.startContainer);
  setTruncated(state, start?.closest<HTMLElement>(TRUNCATED_TEXT) ?? null);
  const horizontal = start?.closest(FIND_SCROLL_VIEWPORT_SELECTOR);
  if (!horizontal) state.horizontal = null;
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
  const revealed = state.revealedMatch === matchKey;
  if (revealed && (!horizontal || horizontal === state.horizontal)) return;
  if (!revealed && (!listReady || rowIndex < 0)) return;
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
  if (!range) {
    if (container) materialize();
    return;
  }

  state.horizontal = horizontal ?? null;
  for (
    let horizontalViewport = horizontal;
    horizontalViewport;
    horizontalViewport = horizontalViewport.parentElement?.closest<HTMLElement>(
      FIND_SCROLL_VIEWPORT_SELECTOR,
    )
  ) {
    const rect = range.getBoundingClientRect();
    const viewport = horizontalViewport.getBoundingClientRect();
    if (!rect.height || !viewport.width) {
      state.horizontal = null;
      continue;
    }
    const left = rect.left - viewport.left;
    const right = rect.right - viewport.right;
    const margin = Math.min(16, Math.max(0, (viewport.width - rect.width) / 2));
    if (left < 0) horizontalViewport.scrollLeft += left - margin;
    else if (right > 0) horizontalViewport.scrollLeft += Math.min(left, right + margin);
  }
  if (revealed) return;
  let rect = range.getBoundingClientRect();
  const viewport = container?.getBoundingClientRect();
  if (!viewport || rect.height === 0) return;
  const body = start?.closest(THREAD_FIND_SCROLL_SELECTOR);
  if (body) {
    const bodyRect = body.getBoundingClientRect();
    body.scrollTop += revealDelta(rect, bodyRect.top, bodyRect.bottom);
    rect = range.getBoundingClientRect();
  }
  const delta = revealDelta(rect, viewport.top, viewport.bottom - contentInsetEndAdjustment);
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
        range.getBoundingClientRect().top === rect.top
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
    truncated: null,
    horizontal: null,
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
      setTruncated(stateRef.current, null);
      stateRef.current.horizontal = null;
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
