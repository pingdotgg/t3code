import type {
  OrchestrationThreadSearchMatch,
  OrchestrationV2SearchThreadResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  findMessagePhrase,
  findSearchTokenRanges,
  isMessageWordAt,
  messageSearchTokens,
} from "@t3tools/shared/paletteSearch";
import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { create } from "zustand";
import type { ThemeAppearance } from "~/themePalette";
import { rightPanelHostRef } from "../../rightPanelStore";
import { isThreadPoppedOut } from "../../threadPopoutStore";
import type { ThreadFindPositionReader, ThreadFindStart } from "./threadFind";

export interface ThreadFindLocalSelection {
  readonly theme: ThemeAppearance;
  readonly base: OrchestrationV2SearchThreadResult;
  readonly baseNavigationId: number;
  readonly activeIndex: number;
  readonly match: NonNullable<OrchestrationV2SearchThreadResult["match"]>;
  readonly navigationId: number;
}

/** Find is open in at most one thread: the one the chat view shows. */
export interface ThreadFindState {
  readonly threadKey: string | null;
  readonly query: string;
  readonly offset: number;
  readonly start: ThreadFindStart | undefined;
  readonly focusRequestId: number;
  readonly navigationId: number;
  readonly requestId: number;
  readonly localSelection: ThreadFindLocalSelection | null;
}

export const CLOSED_THREAD_FIND: ThreadFindState = {
  threadKey: null,
  query: "",
  offset: 0,
  start: undefined,
  focusRequestId: 0,
  navigationId: 0,
  requestId: 0,
  localSelection: null,
};

export const useThreadFindStore = create<ThreadFindState>(() => CLOSED_THREAD_FIND);

/** What find needs from the timeline that shows a thread. */
interface ThreadFindTimeline {
  readonly threadKey: string;
  readonly readPosition: ThreadFindPositionReader;
  /** Opening find is manual navigation: it releases live follow. */
  readonly navigate: () => void;
}

// One per mounted timeline, as a side chat shows its own beside the thread's.
const attachedTimelines = new Set<ThreadFindTimeline>();

function timelineFor(threadKey: string): ThreadFindTimeline | null {
  let found: ThreadFindTimeline | null = null;
  for (const timeline of attachedTimelines) if (timeline.threadKey === threadKey) found = timeline;
  return found;
}

/** Attaches the timeline showing a thread; returns the detach. */
export function attachThreadFindTimeline(timeline: ThreadFindTimeline): () => void {
  attachedTimelines.add(timeline);
  return () => {
    attachedTimelines.delete(timeline);
  };
}

function readThreadFindPosition(threadKey: string, query: string): ThreadFindStart | undefined {
  return timelineFor(threadKey)?.readPosition(query);
}

/**
 * Navigates the timeline showing the thread when find newly opens there. A
 * timeline that starts showing the thread later (a search result opened find
 * before the route switched or the thread painted) releases follow itself as
 * it opens on the thread.
 */
function announceOpening(previous: ThreadFindState, threadKey: string): void {
  if (previous.threadKey !== threadKey) timelineFor(threadKey)?.navigate();
}

/** Opens find, or refocuses it and restarts its search from the viewport when already open. */
export function openThreadFind(threadKey: string): void {
  const previous = useThreadFindStore.getState();
  const current = previous.threadKey === threadKey ? previous : CLOSED_THREAD_FIND;
  const query = current.query.trim();
  const start = query ? readThreadFindPosition(threadKey, query) : undefined;
  announceOpening(previous, threadKey);
  useThreadFindStore.setState({
    ...current,
    threadKey,
    focusRequestId: previous.focusRequestId + 1,
    ...(query
      ? {
          start,
          offset: 0,
          localSelection: null,
          navigationId: current.navigationId + 1,
          requestId: current.navigationId + 1,
        }
      : {}),
  });
}

export interface PendingThreadFind {
  readonly query: string;
  /** Where find starts, such as the message a palette result came from. */
  readonly start?: ThreadFindStart;
}

/**
 * Opens find on `query` in the thread, such as at the message a search result
 * came from. The thread's view shows it once it is on screen.
 */
export function openThreadFindOnQuery(threadKey: string, find: PendingThreadFind): void {
  const previous = useThreadFindStore.getState();
  announceOpening(previous, threadKey);
  useThreadFindStore.setState({
    ...(previous.threadKey === threadKey ? previous : CLOSED_THREAD_FIND),
    threadKey,
    query: find.query,
    offset: 0,
    start: find.start,
    localSelection: null,
    focusRequestId: previous.focusRequestId + 1,
    navigationId: previous.navigationId + 1,
    requestId: previous.navigationId + 1,
  });
}

export function setThreadFindQuery(threadKey: string, query: string): void {
  const start = readThreadFindPosition(threadKey, query.trim());
  useThreadFindStore.setState((previous) => ({
    query,
    offset: 0,
    start,
    localSelection: null,
    navigationId: previous.navigationId + 1,
    requestId: previous.navigationId + 1,
  }));
}

export function closeThreadFind(): void {
  useThreadFindStore.setState(CLOSED_THREAD_FIND);
}

/** Closes find if it is open in `threadKey`, leaving another thread's find alone. */
export function closeThreadFindIn(threadKey: string): void {
  if (useThreadFindStore.getState().threadKey === threadKey) closeThreadFind();
}

/**
 * Find belongs to the thread it was opened in: a route showing anything else
 * closes it. Settings and Usage draw over the thread, so they keep it, a
 * side chat is shown by its parent's route while its pane is open there, and a
 * thread in its own window does not follow the main window's route.
 */
export function retainThreadFindForRoute(route: {
  readonly modalPage: boolean;
  readonly threadRef: ScopedThreadRef | null;
}): void {
  if (route.modalPage) return;
  const { threadKey } = useThreadFindStore.getState();
  if (threadKey === null) return;
  const shownKey = route.threadRef ? scopedThreadKey(route.threadRef) : null;
  const findRef = parseScopedThreadKey(threadKey);
  if (findRef && isThreadPoppedOut(findRef)) return;
  const hostKey = findRef ? scopedThreadKey(rightPanelHostRef(findRef)) : threadKey;
  if (threadKey !== shownKey && hostKey !== shownKey) closeThreadFind();
}

/** Whether find is open in `thread`, as long as find is available there. */
export function useThreadFindOpen(thread: ScopedThreadRef | null, enabled: boolean): boolean {
  const openThreadKey = useThreadFindStore((state) => state.threadKey);
  return enabled && thread !== null && openThreadKey === scopedThreadKey(thread);
}

/**
 * The find a message search result opens, at the matched message: the whole
 * query when the snippet holds it as typed ("vp run dev"), else its longest
 * word, as the most telling ("sidebar" in "fix sidebar"), written as the
 * snippet writes it ("Café" for "cafe", since find matches accents).
 */
export function findForMessageMatch(
  match: Pick<OrchestrationThreadSearchMatch, "snippet" | "messageId">,
  query: string,
): PendingThreadFind {
  const { snippet, messageId } = match;
  // Find counts every hit, inside words too, so start at the shown one: "café" after "décafé" is the second.
  const at = (range: { readonly start: number; readonly end: number }): PendingThreadFind => {
    const shown = snippet.slice(range.start, range.end);
    if (!messageId) return { query: shown };
    const occurrence = findThreadSearchOccurrences(snippet, shown).filter(
      (offset) => offset < range.start,
    ).length;
    return { query: shown, start: { entryId: messageId, occurrence } };
  };
  if (messageSearchTokens(query).exact) {
    const range = findSearchTokenRanges(snippet, query)[0];
    if (range) return at(range);
  }
  const together = findMessagePhrase(snippet, query);
  if (together) return at(together);
  const word =
    messageSearchTokens(query).long.reduce(
      (longest, token) => (token.length > longest.length ? token : longest),
      "",
    ) || query;
  const ranges = findSearchTokenRanges(snippet, word);
  // A whole word first, as search ranked it: "Café", not "Cafe" in "Cafeteria" or "decafe".
  const shown = ranges.find((range) => isMessageWordAt(snippet, range)) ?? ranges[0];
  if (shown) return at(shown);
  return messageId
    ? { query: word, start: { entryId: messageId, occurrence: 0 } }
    : { query: word };
}
