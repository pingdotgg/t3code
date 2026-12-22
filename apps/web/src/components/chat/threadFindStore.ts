import type {
  OrchestrationThreadSearchMatch,
  OrchestrationV2SearchThreadResult,
  RunId,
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

/** Where a thread opens for a command a search found, as find itself does not read commands. */
interface ThreadLanding {
  readonly threadKey: string;
  readonly entryId: string;
  readonly runId: RunId | null;
  /** The message before the command, for a timeline that does not show the command. */
  readonly fallbackEntryId: string | undefined;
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
  /** Set only while find is closed, until the timeline shows the spot. */
  readonly landing: ThreadLanding | null;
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
  landing: null,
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
function findStoreFor(threadKey: string): typeof useThreadFindStore {
  const threadRef = parseScopedThreadKey(threadKey);
  const view = threadRef ? threadPopoutWindow(threadRef) : undefined;
  return view ? threadFindStoreOf(view) : useThreadFindStore;
}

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
  const store = findStoreFor(threadKey);
  const previous = store.getState();
  const current = previous.threadKey === threadKey ? previous : CLOSED_THREAD_FIND;
  const value = previous.seed?.threadKey === threadKey ? previous.seed.query : current.query;
  const query = value.trim();
  const start = query ? readThreadFindPosition(threadKey, query) : undefined;
  announceOpening(previous, threadKey);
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

/** Opens a search result where it matched: find on a message's word, or the spot of a command. */
export function openThreadSearchMatch(
  threadKey: string,
  match: Pick<
    OrchestrationThreadSearchMatch,
    "source" | "snippet" | "messageId" | "quality" | "turnItemId" | "runId" | "findQuery"
  >,
  query: string,
): void {
  if (match.source !== "command") {
    openThreadFindOnQuery(threadKey, findForMessageMatch(match, query));
    return;
  }
  const entryId = match.turnItemId ?? match.messageId;
  if (entryId === undefined) return;
  const store = findStoreFor(threadKey);
  const previous = store.getState();
  timelineFor(threadKey)?.navigate();
  store.setState({
    ...CLOSED_THREAD_FIND,
    navigationId: previous.navigationId + 1,
    landing: {
      threadKey,
      entryId,
      runId: match.runId ?? null,
      fallbackEntryId: match.messageId,
    },
  });
}

/**
 * Lets go of a landing the timeline shows, or moves it to its fallback when it cannot.
 * Returns whether the timeline shows a landing now.
 */
export function finishThreadLanding(threadKey: string, shown: boolean): boolean {
  const store = findStoreFor(threadKey);
  const { landing, navigationId } = store.getState();
  if (landing?.threadKey !== threadKey) return false;
  if (shown || landing.fallbackEntryId === undefined) store.setState({ landing: null });
  else
    store.setState({
      navigationId: navigationId + 1,
      landing: {
        threadKey,
        entryId: landing.fallbackEntryId,
        runId: null,
        fallbackEntryId: undefined,
      },
    });
  return shown;
}

/** Cmd+E changes the query without opening or focusing Find. */
export function setThreadFindSelection(threadKey: string, query: string): void {
  const store = findStoreFor(threadKey);
  if (store.getState().threadKey === threadKey) setThreadFindQuery(threadKey, query);
  else store.setState({ seed: { threadKey, query } });
}

export function setThreadFindQuery(threadKey: string, query: string): void {
  const start = readThreadFindPosition(threadKey, query.trim());
  findStoreFor(threadKey).setState((previous) => ({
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
export function closeThreadFindIn(threadKey: string): void {
  const store = findStoreFor(threadKey);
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
  if (!state.threadKey && !state.seed && !state.landing) return;
  const shownKey = route.threadRef ? scopedThreadKey(route.threadRef) : null;
  const isShown = (threadKey: string) => {
    if (threadKey === shownKey) return true;
    const ref = parseScopedThreadKey(threadKey);
    return ref !== null && scopedThreadKey(rightPanelHostRef(ref)) === shownKey;
  };
  const seed = state.seed && isShown(state.seed.threadKey) ? state.seed : null;
  const landing = state.landing && isShown(state.landing.threadKey) ? state.landing : null;
  if (state.threadKey && !isShown(state.threadKey)) {
    useThreadFindStore.setState({ ...CLOSED_THREAD_FIND, seed });
  } else if (seed !== state.seed || landing !== state.landing) {
    useThreadFindStore.setState({ seed, landing });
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
  match: Pick<OrchestrationThreadSearchMatch, "snippet" | "messageId" | "quality" | "findQuery">,
  query: string,
): PendingThreadFind {
  const { snippet, messageId, quality, findQuery } = match;
  if (findQuery && findQuery.length > 0) {
    const at = snippet.indexOf(findQuery);
    return {
      query: findQuery,
      ...(messageId
        ? {
            start: {
              entryId: messageId,
              occurrence: 0,
              ...(at > 0
                ? {
                    // Leave `after` empty because search snippets append synthetic ` (https://...)`.
                    near: { before: snippet.slice(0, at).slice(-NEAR_LENGTH), after: "" },
                  }
                : {}),
            },
          }
        : {}),
    };
  }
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
