import type {
  OrchestrationThreadSearchMatch,
  OrchestrationV2SearchThreadResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  findMessagePhrase,
  findSearchTokenRanges,
  isMessagePhraseMatch,
  isMessageWordAt,
  isMessageWordStartAt,
  messageSearchTokens,
} from "@t3tools/shared/paletteSearch";
import { create, useStore } from "zustand";
import { useOwnerWindow } from "~/lib/ownerWindow";
import type { ThemeAppearance } from "~/themePalette";
import { rightPanelHostRef } from "../../rightPanelStore";
import { threadPopoutWindow } from "../../threadPopoutStore";
import type { ThreadFindPositionReader, ThreadFindStart } from "./threadFind";

export interface ThreadFindLocalSelection {
  readonly theme: ThemeAppearance;
  readonly base: OrchestrationV2SearchThreadResult;
  readonly baseNavigationId: number;
  readonly activeIndex: number;
  readonly match: NonNullable<OrchestrationV2SearchThreadResult["match"]>;
  readonly navigationId: number;
}

/** Find is open in at most one thread of a window: the one its chat view shows. */
export interface ThreadFindState {
  readonly threadKey: string | null;
  readonly query: string;
  readonly seed: { readonly threadKey: string; readonly query: string } | null;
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
  seed: null,
  offset: 0,
  start: undefined,
  focusRequestId: 0,
  navigationId: 0,
  requestId: 0,
  localSelection: null,
};

/** The main window's find. */
export const useThreadFindStore = create<ThreadFindState>(() => CLOSED_THREAD_FIND);

// Each thread pop-out has its own find, so a search in one window leaves the others alone.
const popoutFindStores = new WeakMap<Window, typeof useThreadFindStore>();

export function threadFindStoreOf(view: Window): typeof useThreadFindStore {
  if (view === globalThis.window) return useThreadFindStore;
  const existing = popoutFindStores.get(view);
  if (existing) return existing;
  const store = create<ThreadFindState>(() => CLOSED_THREAD_FIND);
  popoutFindStores.set(view, store);
  return store;
}

/** The find of the window that shows the thread. */
function findStoreFor(threadKey: string, view?: Window): typeof useThreadFindStore {
  if (view !== undefined) return threadFindStoreOf(view);
  const threadRef = parseScopedThreadKey(threadKey);
  const popout = threadRef ? threadPopoutWindow(threadRef) : undefined;
  return popout ? threadFindStoreOf(popout) : useThreadFindStore;
}

/** What find needs from the timeline that shows a thread. */
interface ThreadFindTimeline {
  readonly threadKey: string;
  readonly view?: Window | undefined;
  readonly readPosition: ThreadFindPositionReader;
  /** Opening find is manual navigation: it releases live follow. */
  readonly navigate: () => void;
}

// One per mounted timeline, as a side chat shows its own beside the thread's.
const attachedTimelines = new Set<ThreadFindTimeline>();

function timelineFor(threadKey: string, view?: Window): ThreadFindTimeline | null {
  const threadRef = view === undefined ? parseScopedThreadKey(threadKey) : null;
  const targetView =
    view ?? (threadRef ? threadPopoutWindow(threadRef) : undefined) ?? globalThis.window;
  let found: ThreadFindTimeline | null = null;
  for (const timeline of attachedTimelines) {
    if (timeline.threadKey !== threadKey) continue;
    if (timeline.view !== undefined && timeline.view !== targetView) continue;
    found = timeline;
  }
  return found;
}

/** Attaches the timeline showing a thread; returns the detach. */
export function attachThreadFindTimeline(timeline: ThreadFindTimeline): () => void {
  attachedTimelines.add(timeline);
  return () => {
    attachedTimelines.delete(timeline);
  };
}

function readThreadFindPosition(
  threadKey: string,
  query: string,
  view?: Window,
): ThreadFindStart | undefined {
  return timelineFor(threadKey, view)?.readPosition(query);
}

/**
 * Navigates the timeline showing the thread when find newly opens there. A
 * timeline that starts showing the thread later (a search result opened find
 * before the route switched or the thread painted) releases follow itself as
 * it opens on the thread.
 */
function announceOpening(previous: ThreadFindState, threadKey: string, view?: Window): void {
  if (previous.threadKey !== threadKey) timelineFor(threadKey, view)?.navigate();
}

/** Opens find, or refocuses it and restarts its search from the viewport when already open. */
export function openThreadFind(threadKey: string, view?: Window): void {
  const store = findStoreFor(threadKey, view);
  const previous = store.getState();
  const current = previous.threadKey === threadKey ? previous : CLOSED_THREAD_FIND;
  const value = previous.seed?.threadKey === threadKey ? previous.seed.query : current.query;
  const query = value.trim();
  const start = query ? readThreadFindPosition(threadKey, query, view) : undefined;
  announceOpening(previous, threadKey, view);
  store.setState({
    ...current,
    threadKey,
    query: value,
    seed: previous.seed?.threadKey === threadKey ? null : previous.seed,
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

const NEAR_LENGTH = 120;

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
  const store = findStoreFor(threadKey);
  const previous = store.getState();
  announceOpening(previous, threadKey);
  store.setState({
    ...(previous.threadKey === threadKey ? previous : CLOSED_THREAD_FIND),
    threadKey,
    query: find.query,
    seed: previous.seed?.threadKey === threadKey ? null : previous.seed,
    offset: 0,
    start: find.start,
    localSelection: null,
    focusRequestId: previous.focusRequestId + 1,
    navigationId: previous.navigationId + 1,
    requestId: previous.navigationId + 1,
  });
}

/** Cmd+E changes the query without opening or focusing Find. */
export function setThreadFindSelection(threadKey: string, query: string, view?: Window): void {
  const store = findStoreFor(threadKey, view);
  if (store.getState().threadKey === threadKey) setThreadFindQuery(threadKey, query, view);
  else store.setState({ seed: { threadKey, query } });
}

export function setThreadFindQuery(threadKey: string, query: string, view?: Window): void {
  const start = readThreadFindPosition(threadKey, query.trim(), view);
  findStoreFor(threadKey, view).setState((previous) => ({
    query,
    offset: 0,
    start,
    localSelection: null,
    navigationId: previous.navigationId + 1,
    requestId: previous.navigationId + 1,
  }));
}

/** Closes the main window's find. */
export function closeThreadFind(): void {
  useThreadFindStore.setState(CLOSED_THREAD_FIND);
}

/** Closes find if it is open in `threadKey`, leaving another thread's find alone. */
export function closeThreadFindIn(threadKey: string, view?: Window): void {
  const store = findStoreFor(threadKey, view);
  const state = store.getState();
  if (state.threadKey === threadKey) store.setState({ ...CLOSED_THREAD_FIND, seed: state.seed });
  else if (state.seed?.threadKey === threadKey) store.setState({ seed: null });
}

/**
 * Find belongs to the thread it was opened in: a route showing anything else
 * closes it. Settings and Usage draw over the thread, so they keep it, and a
 * side chat is shown by its parent's route while its pane is open there. This
 * is the main window's find: a thread pop-out has its own, off the route.
 */
export function retainThreadFindForRoute(route: {
  readonly modalPage: boolean;
  readonly threadRef: ScopedThreadRef | null;
}): void {
  if (route.modalPage) return;
  const state = useThreadFindStore.getState();
  if (!state.threadKey && !state.seed) return;
  const shownKey = route.threadRef ? scopedThreadKey(route.threadRef) : null;
  const isShown = (threadKey: string) => {
    if (threadKey === shownKey) return true;
    const ref = parseScopedThreadKey(threadKey);
    return ref !== null && scopedThreadKey(rightPanelHostRef(ref)) === shownKey;
  };
  const seed = state.seed && isShown(state.seed.threadKey) ? state.seed : null;
  if (state.threadKey && !isShown(state.threadKey)) {
    useThreadFindStore.setState({ ...CLOSED_THREAD_FIND, seed });
  } else if (seed !== state.seed) {
    useThreadFindStore.setState({ seed });
  }
}

/** Whether find is open in `thread`, as long as find is available there. */
export function useThreadFindOpen(thread: ScopedThreadRef | null, enabled: boolean): boolean {
  const openThreadKey = useStore(threadFindStoreOf(useOwnerWindow()), (state) => state.threadKey);
  return enabled && thread !== null && openThreadKey === scopedThreadKey(thread);
}

/**
 * The find a message search result opens, on the snippet's hit: the whole query
 * when the snippet holds it as typed ("vp run dev"), else its longest word in the snippet
 * ("sidebar" in "fix sidebar"), written as the snippet writes it ("Café").
 */
export function findForMessageMatch(
  match: Pick<OrchestrationThreadSearchMatch, "snippet" | "messageId" | "quality">,
  query: string,
): PendingThreadFind {
  const { snippet, messageId, quality } = match;
  // The snippet collapses paragraph breaks, which find does not search across.
  const together = quality === undefined || isMessagePhraseMatch(quality);
  const tokens = messageSearchTokens(query);
  const long = tokens.long.toSorted((a, b) => b.length - a.length);
  const word = long.find((token) => findSearchTokenRanges(snippet, token)[0]) ?? long[0] ?? query;
  const words = findSearchTokenRanges(snippet, word, true);
  const shown =
    (tokens.exact ? findSearchTokenRanges(snippet, query)[0] : undefined) ??
    (together ? findMessagePhrase(snippet, query) : null) ??
    // As search ranked it: a whole word ("Café"), then a word start ("Cafeteria"), then "decafe".
    words.find((range) => isMessageWordAt(snippet, range)) ??
    words.find((range) => isMessageWordStartAt(snippet, range)) ??
    words[0];
  if (!shown)
    return { query: word, ...(messageId ? { start: { entryId: messageId, occurrence: 0 } } : {}) };
  return {
    query: snippet.slice(shown.start, shown.end),
    ...(messageId
      ? {
          start: {
            entryId: messageId,
            occurrence: 0,
            // The message can hold the same text earlier, as in "décafé, then café".
            near: {
              before: snippet.slice(0, shown.start).slice(-NEAR_LENGTH),
              after: snippet.slice(shown.end, shown.end + NEAR_LENGTH),
            },
          },
        }
      : {}),
  };
}
