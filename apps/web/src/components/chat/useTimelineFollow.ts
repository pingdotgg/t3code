import { useStableCallback } from "../../hooks/useStableCallback";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import { Debouncer } from "@tanstack/react-pacer";
import {
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type LegendListRef } from "@legendapp/list/react";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  timelineContentOverflowsViewport,
  readTimelinePosition,
  observeTimelineRun,
  type TimelineRunObservation,
} from "./timelineScrollAnchoring";
import {
  animatePageScroll,
  createPageScrollController,
  getPageScrollEnv,
  type PageScrollKey,
  type TimelineScrollKey,
} from "./pageScrollController";
import {
  FOLLOWING,
  initialTimelineFollow,
  navigationReleasesFollow,
  transitionTimelineFollow,
  type TimelineFollow,
  type TimelineFollowEvent,
  type TimelineNavigation,
  type TimelineViewport,
} from "./timelineViewport";
import { resolveTimelineIsAtEnd, type MessagesTimelineRow } from "./MessagesTimeline.logic";
import { measuredEndOffset, settleListScroll } from "./useTimelinePositionRestore";
import {
  releaseChatTimelineAnchor,
  shouldReleaseTimelineAnchorForToolActivity,
} from "../ChatView.logic";
import type { Dispatch, RefObject } from "react";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/shell";
import type { deriveThreadActivityRun } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { TimelineEntry } from "../../session-logic";

interface TimelineAnchor {
  readonly threadKey: string | null;
  readonly messageId: MessageId | null;
}

/** One visit to a thread; a switch starts a new one from the remembered position. */
interface TimelineFollowVisit {
  readonly threadKey: string | null;
  readonly followEnd: boolean;
}

/**
 * Scroll bookkeeping that belongs to one visit. Handlers fetch it for the
 * current visit, so a thread switch leaves the old one behind instead of
 * resetting it.
 */
function createVisitScrollState(
  visit: TimelineFollowVisit,
  showScrollToBottom: (visit: TimelineFollowVisit) => void,
) {
  return {
    visit,
    // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
    // thread switches. LegendList fires scroll events with isAtEnd=false while
    // initialScrollAtEnd is settling; hiding is always immediate.
    showScrollDebouncer: new Debouncer(() => showScrollToBottom(visit), { wait: 150 }),
    positionedAnchor: null as MessageId | null,
    settledAnchor: null as MessageId | null,
    releaseAnchorScrollHold: null as (() => void) | null,
    pendingAnchorScrollRestore: null as {
      readonly messageId: MessageId;
      readonly offset: number;
    } | null,
    anchorScrollRestoreFrame: null as number | null,
    footerGrowCheckFrame: null as number | null,
    activeEndScroll: null as symbol | null,
  };
}
type VisitScrollState = ReturnType<typeof createVisitScrollState>;

function stopAnchorPositioning(scroll: VisitScrollState) {
  scroll.positionedAnchor = null;
  scroll.settledAnchor = null;
  scroll.releaseAnchorScrollHold?.();
  scroll.releaseAnchorScrollHold = null;
}

function cancelFooterGrowCheck(scroll: VisitScrollState | null) {
  if (scroll !== null && scroll.footerGrowCheckFrame !== null) {
    cancelAnimationFrame(scroll.footerGrowCheckFrame);
    scroll.footerGrowCheckFrame = null;
  }
}

/** Whether the list still shows the anchored message; a thread switch replaces its data. */
function listShowsMessage(list: LegendListRef | null, messageId: MessageId): boolean {
  const rows = list?.getState().data as ReadonlyArray<MessagesTimelineRow> | undefined;
  return rows?.some((row) => row.kind === "message" && row.message.id === messageId) === true;
}

/**
 * The follow mode, read by scroll listeners at event time and by render
 * through useSyncExternalStore. State recorded for an earlier visit is
 * discarded, so a thread switch needs no reset step.
 */
function createTimelineFollowStore() {
  let snapshot: { readonly visit: TimelineFollowVisit | null; readonly follow: TimelineFollow } = {
    visit: null,
    follow: FOLLOWING,
  };
  const listeners = new Set<() => void>();
  // Page keys read the overlay at keypress time; it changes no rendered state.
  let composerOverlay: HTMLElement | null = null;
  const read = (visit: TimelineFollowVisit) =>
    snapshot.visit === visit ? snapshot.follow : initialTimelineFollow(visit.followEnd);
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    /** Ref callback for the composer overlay. */
    attachComposerOverlay: (element: HTMLElement | null) => {
      composerOverlay = element;
    },
    readComposerOverlayHeight: () => composerOverlay?.getBoundingClientRect().height ?? 0,
    dispatch: (visit: TimelineFollowVisit, event: TimelineFollowEvent) => {
      const before = read(visit);
      const after = transitionTimelineFollow(before, event);
      if (snapshot.visit !== visit || after !== snapshot.follow) {
        snapshot = { visit, follow: after };
        for (const listener of listeners) listener();
      }
      return { before, after };
    },
  };
}

function sameRunObservation(
  next: TimelineRunObservation,
  previous: TimelineRunObservation | null,
): boolean {
  return (
    previous !== null &&
    next.threadKey === previous.threadKey &&
    next.hydrated === previous.hydrated &&
    next.runId === previous.runId
  );
}

interface TimelineFollowInput {
  readonly legendListRef: RefObject<LegendListRef | null>;
  readonly loadOldestHistory?: ((signal: AbortSignal) => Promise<unknown> | undefined) | undefined;
  readonly composerTimelineInset: number;
  readonly routeThreadKey: string;
  readonly activeThreadKey: string | null;
  readonly isServerThread: boolean;
  readonly detailLoaded: boolean;
  /** User messages and question cards; held through tool calls. */
  readonly conversationRows: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  /** Every row while a message is anchored, else empty: only the anchor reads work rows. */
  readonly workRows: ReadonlyArray<ThreadStructureVisibleTurnItem>;
  readonly threadStatus: EnvironmentThreadStatus;
  readonly activeActivityRun: ReturnType<typeof deriveThreadActivityRun>;
  readonly activeRunningTurnId: RunId | null;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly timelineAnchorMessageId: MessageId | null;
  readonly setTimelineAnchor: Dispatch<SetStateAction<TimelineAnchor>>;
  /** Live follow is temporarily paused externally (e.g. while Find in thread is open). */
  readonly liveFollowPaused?: boolean;
}

async function scrollToTimelineBoundary(
  viewport: TimelineViewport,
  list: LegendListRef,
  key: "Home" | "End",
  signal: AbortSignal,
  loadOldestHistory: TimelineFollowInput["loadOldestHistory"],
) {
  if (key === "Home" && loadOldestHistory) await loadOldestHistory(signal);
  // Let the list lay out prepended history or remove the anchored end space.
  const view = viewport.scrollNode.ownerDocument.defaultView ?? window;
  await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()));
  if (signal.aborted) return;

  const releaseHold = viewport.holdProgrammaticScroll();
  const cancelListScroll = () => list.cancelScroll();
  signal.addEventListener("abort", cancelListScroll, { once: true });
  const target = key === "Home" ? () => 0 : measuredEndOffset;
  try {
    const start = viewport.scrollNode.scrollTop;
    if (start !== target(viewport.scrollNode)) {
      // A frame can cross the entire render buffer. Let the list mount its rows before paint.
      await animatePageScroll(
        (progress) => {
          const offset = start + (target(viewport.scrollNode) - start) * progress;
          void list.scrollToOffset({ offset, animated: false });
        },
        signal,
        getPageScrollEnv(view),
      );
    }
    if (!signal.aborted) await settleListScroll(list, target, () => signal.aborted);
  } finally {
    signal.removeEventListener("abort", cancelListScroll);
    releaseHold();
  }
}

/**
 * Keeps the timeline following the live end, anchoring a newly sent turn near
 * the top, and letting the user scroll away. Follow lives in a store the
 * viewport's navigation signal writes, so a scroll gesture does not re-render
 * ChatView unless the follow mode flips.
 */
export function useTimelineFollow(input: TimelineFollowInput) {
  const {
    legendListRef,
    loadOldestHistory,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    detailLoaded,
    conversationRows,
    workRows,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
    liveFollowPaused = false,
  } = input;
  const [visitState, setVisit] = useState<TimelineFollowVisit>(() => ({
    threadKey: activeThreadKey,
    followEnd: readTimelinePosition(routeThreadKey)?.atEnd !== false,
  }));
  let visit = visitState;
  if (visit.threadKey !== activeThreadKey) {
    visit = {
      threadKey: activeThreadKey,
      followEnd: readTimelinePosition(routeThreadKey)?.atEnd !== false,
    };
    setVisit(visit);
  }
  // Keyed by visit, so a pill decision from the previous thread (a pending
  // debounce) never shows here.
  const [pill, setPill] = useState<{ readonly visit: TimelineFollowVisit; readonly show: boolean }>(
    () => ({ visit, show: !visit.followEnd }),
  );
  const showScrollToBottom = pill.visit === visit ? pill.show : !visit.followEnd;
  // Called on every streamed chunk while following; an unchanged pill must
  // bail out instead of re-rendering ChatView.
  const setShowScrollToBottom = (show: boolean) =>
    setPill((current) =>
      current.visit === visit && current.show === show ? current : { visit, show },
    );
  const [followStore] = useState(createTimelineFollowStore);
  // Only the mode is rendered; the whole state would re-render ChatView on every atEnd flip while scrolling.
  const timelineLiveFollowEnabled = useSyncExternalStore(
    followStore.subscribe,
    () => followStore.read(visit).mode === "following",
  );
  const readFollow = () => followStore.read(visit);
  // Async settles outlive their render; this reads the visit shown now.
  const readCurrentFollow = useStableCallback(readFollow);
  const readCurrentVisit = useStableCallback(() => visit);
  const isTimelineAtLogicalEnd = () => {
    const current = readFollow();
    return (
      resolveTimelineIsAtEnd(legendListRef.current?.getState()) ??
      (current.mode === "following" || current.atEnd)
    );
  };
  const visitScrollRef = useRef<VisitScrollState | null>(null);
  /** Only from handlers: the bookkeeping of the visit they run in. */
  const visitScroll = () => {
    if (visitScrollRef.current?.visit !== visit) {
      cancelFooterGrowCheck(visitScrollRef.current);
      visitScrollRef.current = createVisitScrollState(visit, (shownVisit) => {
        // A debounce that outlived its visit must not overwrite the current one's pill.
        if (visitScrollRef.current?.visit === shownVisit)
          setPill({ visit: shownVisit, show: true });
      });
    }
    return visitScrollRef.current;
  };
  // The anchor whose list position LegendList reported ready; until then a
  // newly started run must not re-anchor.
  const [laidOutAnchor, setLaidOutAnchor] = useState<MessageId | null>(null);
  const anchorPending =
    timelineAnchorMessageId !== null && laidOutAnchor !== timelineAnchorMessageId;
  const viewportRef = useRef<TimelineViewport | null>(null);
  const boundaryScrollRef = useRef<{
    key: "Home" | "End";
    visit: TimelineFollowVisit;
    controller: AbortController;
  } | null>(null);
  const isEndScrollInFlight = (scroll: VisitScrollState) =>
    scroll.activeEndScroll !== null ||
    (boundaryScrollRef.current?.visit === visit && boundaryScrollRef.current.key === "End");
  const releaseFollowForNavigation = (interruptedBoundaryEnd = false) => {
    const scroll = visitScroll();
    const interruptedEndScroll = interruptedBoundaryEnd || isEndScrollInFlight(scroll);
    scroll.activeEndScroll = null;
    cancelFooterGrowCheck(scroll);
    const { before } = followStore.dispatch(visit, { type: "navigated" });
    if (before.mode === "following") viewportRef.current?.followReleased();
    stopAnchorPositioning(scroll);
    scroll.pendingAnchorScrollRestore = null;
    if (scroll.anchorScrollRestoreFrame !== null) {
      cancelAnimationFrame(scroll.anchorScrollRestoreFrame);
      scroll.anchorScrollRestoreFrame = null;
    }
    if (before.mode === "following") legendListRef.current?.cancelScroll();
    if (
      interruptedEndScroll &&
      resolveTimelineIsAtEnd(legendListRef.current?.getState()) === false
    ) {
      const { before: releasedBefore, after } = followStore.dispatch(visit, { type: "leftEnd" });
      if (after !== releasedBefore && after.mode === "released") {
        scroll.showScrollDebouncer.maybeExecute();
      }
    }
  };

  // A run that starts while the live end is followed anchors its user message
  // near the top, unless the previous anchor has not been laid out yet.
  const [observedRun, setObservedRun] = useState<TimelineRunObservation | null>(null);
  const dispatchedUserItem =
    observedRun?.hydrated &&
    observedRun.threadKey === activeThreadKey &&
    activeActivityRun !== null &&
    observedRun.runId !== activeActivityRun.runId
      ? conversationRows.find(
          (row) => row.item.type === "user_message" && row.item.runId === activeActivityRun.runId,
        )
      : undefined;
  const runObservation = observeTimelineRun(observedRun, {
    threadKey: activeThreadKey,
    hydrated: !isServerThread || (detailLoaded && threadStatus === "live"),
    runId: activeActivityRun?.runId ?? null,
    queued: activeActivityRun?.status === "queued",
    messageId:
      dispatchedUserItem?.item.type === "user_message" ? dispatchedUserItem.item.messageId : null,
  });
  if (!sameRunObservation(runObservation.observation, observedRun)) {
    setObservedRun(runObservation.observation);
    const startedRunAnchor = runObservation.anchorMessageId;
    if (startedRunAnchor !== null && !anchorPending && timelineLiveFollowEnabled) {
      setShowScrollToBottom(false);
      setTimelineAnchor({ threadKey: activeThreadKey, messageId: startedRunAnchor });
    }
  }
  const timelineRealContentOverflowsViewport = () =>
    timelineContentOverflowsViewport(legendListRef.current?.getState(), {
      composerInset: composerTimelineInset,
      anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
    });
  const pageScrollControllerRef = useRef<ReturnType<typeof createPageScrollController> | null>(
    null,
  );
  const handlePageScrollStart = useStableCallback((key: PageScrollKey) => {
    if ((key === "PageUp" && timelineRealContentOverflowsViewport()) || !isTimelineAtLogicalEnd()) {
      // Through the viewport, so a running position restore stops too.
      viewportRef.current?.navigate({ releasesFollow: true });
    }
  });
  const onComposerPageScrollKeyUp = (key: string) => {
    pageScrollControllerRef.current?.handleKeyUp(key);
  };
  const onComposerPageScrollKeyUpStable = useStableCallback(onComposerPageScrollKeyUp);
  const onComposerPageScrollRelease = () => {
    pageScrollControllerRef.current?.releaseActiveKey();
  };
  const onComposerPageScrollReleaseStable = useStableCallback(onComposerPageScrollRelease);
  const followEnd = () => {
    // Stops a running position restore; follow itself is re-armed below.
    viewportRef.current?.navigate({ releasesFollow: false });
    followStore.dispatch(visit, { type: "followEnd" });
    const scroll = visitScroll();
    scroll.activeEndScroll = null;
    cancelFooterGrowCheck(scroll);
    scroll.showScrollDebouncer.cancel();
    setShowScrollToBottom(false);
    setTimelineAnchor(releaseChatTimelineAnchor);
  };
  const syncPausedFollow = useStableCallback((completedVisit: TimelineFollowVisit) => {
    if (!liveFollowPaused || visit !== completedVisit) return;
    if (timelineAnchorMessageId !== null || readFollow().mode !== "following") return;
    const scroll = visitScroll();
    if (isEndScrollInFlight(scroll)) return;
    if (resolveTimelineIsAtEnd(legendListRef.current?.getState()) !== false) return;
    releaseFollowForNavigation();
    const { before, after } = followStore.dispatch(visit, { type: "leftEnd" });
    if (after !== before && after.mode === "released") {
      scroll.showScrollDebouncer.maybeExecute();
    }
  });
  const scrollToEnd = (animated: boolean = false) => {
    followEnd();
    const scroll = visitScroll();
    const token = Symbol("end-scroll");
    scroll.activeEndScroll = token;
    const finishEndScroll = () => {
      if (scroll.activeEndScroll === token) {
        scroll.activeEndScroll = null;
        syncPausedFollow(visit);
      }
    };
    // The anchored end space must be gone before the scroll measures, or the
    // list lands short of the real end.
    requestAnimationFrame(() => {
      const list = legendListRef.current;
      const isCancelled = () =>
        readCurrentVisit() !== visit ||
        readCurrentFollow().mode !== "following" ||
        scroll.activeEndScroll !== token;
      if (!list || isCancelled()) {
        finishEndScroll();
        return;
      }
      void Promise.resolve(
        list.scrollToEnd?.({
          animated: animated && !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        }),
      )
        .then(() =>
          settleListScroll(
            list,
            measuredEndOffset,
            () => isCancelled() || legendListRef.current !== list,
          ),
        )
        .finally(finishEndScroll);
    });
  };
  const scrollToEndStable = useStableCallback(scrollToEnd);

  const cancelBoundaryScroll = () => {
    boundaryScrollRef.current?.controller.abort();
    boundaryScrollRef.current = null;
  };
  const cancelBoundaryScrollStable = useStableCallback(cancelBoundaryScroll);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending history fetch or scroll when its visit ends
  useLayoutEffect(
    () => () => {
      if (boundaryScrollRef.current?.visit === visit) cancelBoundaryScrollStable();
      if (visitScrollRef.current?.visit === visit) cancelFooterGrowCheck(visitScrollRef.current);
    },
    [visit, cancelBoundaryScrollStable],
  );

  const scrollToBoundary = (key: "Home" | "End") => {
    const viewport = viewportRef.current;
    const list = legendListRef.current;
    if (!viewport || !list || boundaryScrollRef.current?.key === key) return;
    if (key === "Home") viewport.navigate({ releasesFollow: true });
    else followEnd();
    const scroll = new AbortController();
    boundaryScrollRef.current = { key, visit, controller: scroll };
    void scrollToTimelineBoundary(viewport, list, key, scroll.signal, loadOldestHistory).finally(
      () => {
        if (boundaryScrollRef.current?.controller === scroll) {
          boundaryScrollRef.current = null;
          if (key === "End") syncPausedFollow(visit);
        }
      },
    );
  };
  const onComposerPageScrollKeyDown = (key: TimelineScrollKey, repeat: boolean) => {
    if (key === "Home" || key === "End") {
      if (
        !timelineRealContentOverflowsViewport() &&
        !loadOldestHistory &&
        timelineAnchorMessageId === null
      ) {
        return false;
      }
      if (repeat) return true;
      pageScrollControllerRef.current?.dispose();
      scrollToBoundary(key);
      return true;
    }
    cancelBoundaryScroll();
    pageScrollControllerRef.current?.handleKeyDown(key);
    return true;
  };
  const onComposerPageScrollKeyDownStable = useStableCallback(onComposerPageScrollKeyDown);
  // The list does not follow footer layout, so the resting composer cannot scroll it. Growth
  // above the composer (a new notice) would cover the last rows instead.
  const followedInsetRef = useRef(composerTimelineInset);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list after its bottom inset grows
  useLayoutEffect(() => {
    const grew = composerTimelineInset > followedInsetRef.current;
    followedInsetRef.current = composerTimelineInset;
    if (grew && readCurrentFollow().mode === "following") scrollToEndStable();
  }, [composerTimelineInset, readCurrentFollow, scrollToEndStable]);

  const handleNavigation = (navigation: TimelineNavigation) => {
    const interruptedBoundaryEnd =
      boundaryScrollRef.current?.visit === visit && boundaryScrollRef.current.key === "End";
    cancelBoundaryScroll();
    const awayFromEnd = () => resolveTimelineIsAtEnd(legendListRef.current?.getState()) === false;
    const releases = navigationReleasesFollow(navigation, {
      contentScrollsUp: timelineRealContentOverflowsViewport,
      awayFromEnd,
    });
    if (releases) releaseFollowForNavigation(interruptedBoundaryEnd);
  };
  const handleNavigationStable = useStableCallback(handleNavigation);
  /**
   * Attached by the timeline's list ref callback, so follow hears the
   * viewport's navigation exactly as long as the scroll node exists.
   */
  const attachTimelineViewport = (viewport: TimelineViewport) => {
    viewportRef.current = viewport;
    const unsubscribe = viewport.subscribe(handleNavigationStable);
    const controller = createPageScrollController({
      getContainer: () => viewport.scrollNode,
      getScrollPaddingBottomPx: followStore.readComposerOverlayHeight,
      onScrollStart: handlePageScrollStart,
    });
    pageScrollControllerRef.current = controller;
    return () => {
      unsubscribe();
      controller.dispose();
      cancelBoundaryScroll();
      if (pageScrollControllerRef.current === controller) pageScrollControllerRef.current = null;
      if (viewportRef.current === viewport) viewportRef.current = null;
      const scroll = visitScrollRef.current;
      cancelFooterGrowCheck(scroll);
      scroll?.releaseAnchorScrollHold?.();
      if (scroll) scroll.releaseAnchorScrollHold = null;
    };
  };

  const onTimelineAnchorReady = (messageId: MessageId, anchorIndex: number) => {
    setLaidOutAnchor(messageId);
    const scroll = visitScroll();
    if (scroll.positionedAnchor === messageId) {
      return;
    }
    stopAnchorPositioning(scroll);
    scroll.positionedAnchor = messageId;
    const isPositioning = () =>
      scroll.positionedAnchor === messageId && listShowsMessage(legendListRef.current, messageId);
    const abandon = () => {
      if (scroll.positionedAnchor === messageId) stopAnchorPositioning(scroll);
    };
    const positionAnchor = (remainingAttempts: number) => {
      requestAnimationFrame(() => {
        if (!isPositioning()) {
          abandon();
          return;
        }
        const list = legendListRef.current;
        if (!list) {
          if (remainingAttempts > 0) {
            positionAnchor(remainingAttempts - 1);
          } else {
            abandon();
          }
          return;
        }
        // A wheel can still cancel positioning while we wait for layout. Only the
        // scroll itself can move the timeline up without user input.
        const releaseHold = viewportRef.current?.holdProgrammaticScroll() ?? (() => {});
        scroll.releaseAnchorScrollHold = releaseHold;
        void list
          .scrollToIndex({
            index: anchorIndex,
            animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
            viewPosition: 0,
            viewOffset: CHAT_LIST_ANCHOR_OFFSET,
          })
          .then(() => {
            releaseHold();
            if (legendListRef.current === list && isPositioning()) {
              scroll.settledAnchor = messageId;
              scroll.releaseAnchorScrollHold = null;
            } else {
              abandon();
            }
          });
      });
    };
    requestAnimationFrame(() => positionAnchor(12));
  };
  const onTimelineAnchorReadyStable = useStableCallback(onTimelineAnchorReady);
  const onTimelineAnchorSizeChanged = (messageId: MessageId) => {
    const scroll = visitScroll();
    if (scroll.settledAnchor !== messageId || readFollow().mode === "following") {
      return;
    }
    const scrollOffset = legendListRef.current?.getState().scroll;
    if (scrollOffset === undefined) {
      return;
    }
    if (scroll.pendingAnchorScrollRestore === null) {
      scroll.pendingAnchorScrollRestore = { messageId, offset: scrollOffset };
    }
    if (scroll.anchorScrollRestoreFrame !== null) {
      return;
    }
    scroll.anchorScrollRestoreFrame = requestAnimationFrame(() => {
      scroll.anchorScrollRestoreFrame = null;
      const pending = scroll.pendingAnchorScrollRestore;
      scroll.pendingAnchorScrollRestore = null;
      if (pending && scroll.settledAnchor === pending.messageId) {
        const list = legendListRef.current;
        const currentScrollOffset = list?.getState().scroll;
        if (
          typeof currentScrollOffset === "number" &&
          Math.abs(currentScrollOffset - pending.offset) <= 2
        ) {
          void list?.scrollToOffset({ offset: pending.offset, animated: false });
        }
      }
    });
  };
  const onTimelineAnchorSizeChangedStable = useStableCallback(onTimelineAnchorSizeChanged);

  // The list ignores footer layout, so a new queued turn or status line there would land
  // under the composer. Follow it when the reader was following the end, or recheck once
  // layout settles while live follow is paused so Scroll to end reappears without scrolling.
  const onTimelineFooterGrow = () => {
    if (readFollow().mode !== "following") return;
    if (!liveFollowPaused) {
      scrollToEndStable();
      return;
    }
    const scroll = visitScroll();
    if (scroll.footerGrowCheckFrame !== null) return;
    const currentVisit = visit;
    scroll.footerGrowCheckFrame = requestAnimationFrame(() => {
      scroll.footerGrowCheckFrame = null;
      syncPausedFollow(currentVisit);
    });
  };
  const onTimelineFooterGrowStable = useStableCallback(onTimelineFooterGrow);

  const onIsAtEndChange = (isAtEnd: boolean) => {
    const scroll = visitScroll();
    if (!isAtEnd && readFollow().mode === "following") {
      // While live follow is paused (Find open), the list does not chase new
      // content; once no explicit end-scroll or sent-turn anchor holds it,
      // release follow so Scroll to end reappears instead of staying hidden.
      if (!liveFollowPaused || isEndScrollInFlight(scroll) || timelineAnchorMessageId !== null) {
        scroll.showScrollDebouncer.cancel();
        setShowScrollToBottom(false);
        return;
      }
      releaseFollowForNavigation();
    }
    const { before, after } = followStore.dispatch(visit, {
      type: isAtEnd ? "reachedEnd" : "leftEnd",
    });
    if (after === before) return;
    if (after.mode === "following") {
      setTimelineAnchor(releaseChatTimelineAnchor);
      scroll.showScrollDebouncer.cancel();
      setShowScrollToBottom(false);
    } else {
      scroll.showScrollDebouncer.maybeExecute();
    }
  };
  const onIsAtEndChangeStable = useStableCallback(onIsAtEndChange);

  // timelineEntries leave out reasoning rows (their text is not in the
  // structure), and reasoning counts as tool activity, like any work row.
  const runningTurnHasReasoning =
    activeRunningTurnId !== null &&
    workRows.some((row) => row.item.type === "reasoning" && row.item.runId === activeRunningTurnId);
  // Z: the release scrolls, and that scroll must follow the commit that drops
  // the anchored end space; the trigger is streamed thread data. A
  // totalSize listener cannot replace it: the anchored end space can already
  // be 0, so dropping it changes no size and no list event fires.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the timeline to the end after the commit that drops anchored end space
  useLayoutEffect(() => {
    if (timelineAnchorMessageId === null || !timelineLiveFollowEnabled) return;
    if (
      runningTurnHasReasoning ||
      shouldReleaseTimelineAnchorForToolActivity({
        anchorMessageId: timelineAnchorMessageId,
        liveFollowEnabled: timelineLiveFollowEnabled,
        runningTurnId: activeRunningTurnId,
        timelineEntries,
      })
    ) {
      scrollToEndStable();
    }
  }, [
    activeRunningTurnId,
    runningTurnHasReasoning,
    scrollToEndStable,
    timelineAnchorMessageId,
    timelineEntries,
    timelineLiveFollowEnabled,
  ]);

  /** Arms the anchor for a message the user just sent, before its run exists. */
  const anchorNewTurn = (threadKey: string, messageId: MessageId) => {
    if (boundaryScrollRef.current?.visit === visit) cancelBoundaryScroll();
    followStore.dispatch(visit, { type: "followEnd" });
    const scroll = visitScroll();
    scroll.activeEndScroll = null;
    cancelFooterGrowCheck(scroll);
    scroll.showScrollDebouncer.cancel();
    setShowScrollToBottom(false);
    setTimelineAnchor({ threadKey, messageId });
  };

  return {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd: scrollToEndStable,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: followStore.attachComposerOverlay,
  };
}
