import type { LegendListRef } from "@legendapp/list/react";
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { TimelineEntry } from "../../session-logic";
import type { ThreadFindMatch } from "./threadFind";
import { useThreadFindHighlights } from "./threadFindHighlights";
import type { TimelineViewport } from "./timelineViewport";

const FIND_MATCH_VIEW_MARGIN = 96;
const FIND_SCROLL_VIEWPORT_SELECTOR =
  'pre, .chat-markdown-table-container [data-slot="scroll-area-viewport"]';

const LATE_REPLY_ID_PREFIX = "async-answer:";

type FindEntries = readonly TimelineEntry[];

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
  /** The match `activeRange` was painted for. A redrawn reply leaves it behind until the next paint. */
  activeRangeKey: string | null;
  pagingPosition: { key: string; entries: FindEntries; top: number } | null;
  revealedMatch: string | null;
  positionedEntries: FindEntries | null;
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
  },
): void {
  const { state, listRef, readInputs } = context;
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
  state.activeRange = range;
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
  if (state.revealedMatch === matchKey) return;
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
        revealAgain();
      });
  };
  if (!range) {
    if (container) materialize();
    return;
  }

  for (
    let horizontalViewport = range.startContainer.parentElement?.closest<HTMLElement>(
      FIND_SCROLL_VIEWPORT_SELECTOR,
    );
    horizontalViewport;
    horizontalViewport = horizontalViewport.parentElement?.closest<HTMLElement>(
      FIND_SCROLL_VIEWPORT_SELECTOR,
    )
  ) {
    const rect = range.getBoundingClientRect();
    const viewport = horizontalViewport.getBoundingClientRect();
    if (rect.left < viewport.left) horizontalViewport.scrollLeft += rect.left - viewport.left - 16;
    else if (rect.right > viewport.right)
      horizontalViewport.scrollLeft += rect.right - viewport.right + 16;
  }
  const rect = range.getBoundingClientRect();
  const viewport = container?.getBoundingClientRect();
  if (!viewport || rect.height === 0) return;
  const margin = Math.min(
    FIND_MATCH_VIEW_MARGIN,
    Math.max(0, (viewport.height - contentInsetEndAdjustment - rect.height) / 2),
  );
  const top = viewport.top + margin;
  const bottom = viewport.bottom - margin - contentInsetEndAdjustment;
  // A match taller than the space above the composer aligns its top; aligning its bottom would
  // push the top out and the next pass would scroll back, so the timeline would oscillate.
  const delta =
    rect.top < top
      ? rect.top - top
      : rect.bottom > bottom
        ? Math.min(rect.bottom - bottom, rect.top - top)
        : 0;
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
  viewport,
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
}: {
  container: HTMLElement | null;
  viewport: TimelineViewport | null;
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
}) {
  const matchEntry = match && entries.find((entry) => entry.id === match.entryId);
  const lateReply = matchEntry?.kind === "message" ? matchEntry.message : undefined;
  const matchKey = match ? `${navigationId}:${query}:${match.entryId}:${match.occurrence}` : null;
  const historyLoading = historyControls?.loading ?? false;
  const historyError = historyControls?.error ?? null;
  const stateRef = useRef<RevealState>({
    positioning: null,
    settledMatch: null,
    activeRange: null,
    activeRangeKey: null,
    pagingPosition: null,
    revealedMatch: null,
    positionedEntries: null,
  });
  const requestedPagesRef = useRef<{
    key: string | null;
    pages: Set<string>;
    /** The load of a late reply's question. It moves the reply, so its end reveals the match again. */
    question?: "asked" | "loading" | "returning" | undefined;
    /** The reader scrolled during that load, so their place is kept instead. */
    reading?: boolean;
  }>({
    key: null,
    pages: new Set(),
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
    // The list keeps no place of its own while find is open, and a scroll drops this anchor.
    const holdPlace = () => {
      const { question, reading } = requestedPagesRef.current;
      if (reading && question !== "returning") listRef.current?.anchorVisibleContent();
    };
    const unsubscribe = viewport?.subscribe((navigation) => {
      const requested = requestedPagesRef.current;
      if (!requested.question || (navigation.source === "pointer" && !navigation.onScrollbar))
        return;
      requested.reading = true;
      stateRef.current.revealedMatch = requested.key;
      stateRef.current.pagingPosition = null;
      holdPlace();
    });
    viewport?.scrollNode.addEventListener("scroll", holdPlace, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      viewport?.scrollNode.removeEventListener("scroll", holdPlace);
      unsubscribe?.();
    };
  }, [container, listRef, viewport]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- requests earlier history pages until the active match's entry is loaded
  useEffect(() => {
    const selected = requestedPagesRef.current.key !== matchKey;
    if (selected) requestedPagesRef.current = { key: matchKey, pages: new Set() };
    if (!match || !listReady || !historyControls) return;
    // A loaded late reply still shows raw values until its question arrives.
    const requestId =
      matchEntry?.id.startsWith(LATE_REPLY_ID_PREFIX) && !lateReply?.answeredQuestion
        ? matchEntry.id.slice(LATE_REPLY_ID_PREFIX.length)
        : undefined;
    if (historyControls.loading) {
      if (selected && requestId !== undefined) requestedPagesRef.current.question = "loading";
      return;
    }
    const loaded =
      requestId === undefined
        ? rowIndex >= 0 || matchEntry != null
        : entries.some(
            (row) => row.kind === "work" && row.entry.questionAnswer?.requestId === requestId,
          );
    if (loaded) return;
    // An entry the timeline lacks is above its top, in a gap a jump left, or inside a deferred turn.
    const unloaded =
      historyControls.hasMoreHistory ||
      (historyControls.gaps?.length ?? 0) > 0 ||
      deferredTurnKey !== null;
    if (!unloaded) return;
    // A failed request is not retried for the same match and page; a new match retries.
    // A question is asked for once per match, because an older server cannot find it.
    const cursor = requestId ?? `${entries[0]?.id ?? "first"}:${deferredTurnKey ?? ""}`;
    if (requestedPagesRef.current.pages.has(cursor)) return;
    requestedPagesRef.current.pages.add(cursor);
    if (requestId !== undefined) requestedPagesRef.current.question = "asked";

    historyControls.onLoadEarlier(
      requestId ?? match.entryId,
      requestId === undefined ? match.runId : undefined,
    );
  }, [
    deferredTurnKey,
    entries,
    historyControls,
    lateReply,
    listReady,
    match,
    matchEntry,
    matchKey,
    rowIndex,
  ]);
  const reveal = useEffectEvent((range: Range | null, inputs: RevealInputs) =>
    revealThreadFindMatch(range, inputs, { state: stateRef.current, listRef, readInputs }),
  );

  useThreadFindHighlights({
    container,
    query,
    activeRowId: match?.entryId ?? null,
    activeOccurrence: match?.occurrence ?? 0,
    navigationId,
    onActiveRange: (range) => {
      const inputs = readInputs();
      stateRef.current.activeRangeKey = inputs.matchKey;
      reveal(range, inputs);
    },
  });
  // Positioning also depends on the list: a loaded page or a shifted row must
  // retry the jump for the same selection. Declared after the highlight
  // effects so it reuses the range they just resolved.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to the active match after commit when rows or the loaded page change
  useEffect(() => {
    const requested = requestedPagesRef.current;
    if (requested.question === "asked" && historyLoading) requested.question = "loading";
    else if (requested.question === "loading" && !historyLoading) {
      requested.question = historyError || requested.reading ? undefined : "returning";
      requested.reading = false;
      if (requested.question) {
        stateRef.current.revealedMatch = null;
        stateRef.current.activeRangeKey = null;
        stateRef.current.pagingPosition = null;
      }
    }
    const { activeRange, activeRangeKey } = stateRef.current;
    reveal(activeRangeKey === matchKey ? activeRange : null, {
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
