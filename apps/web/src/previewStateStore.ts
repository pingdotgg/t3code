import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type DesktopPreviewColorScheme,
  type DesktopPreviewFavicon,
  type PreviewEvent,
  type PreviewListResult,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { PREVIEW_RECENT_URL_LIMIT } from "./components/preview/previewConstants";
import { registerRendererPreCompactCleanupListener } from "./lib/rendererIdleHeapCompaction";
import { appAtomRegistry } from "./rpc/atomRegistry";

export interface DesktopPreviewOverlay {
  hasWebContents: boolean;
  navStatus: PreviewSessionSnapshot["navStatus"];
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  audible: boolean;
  controller: "human" | "agent" | "none";
  viewerSize: { readonly width: number; readonly height: number } | null;
  favicon: DesktopPreviewFavicon | null;
}

export interface ThreadPreviewState {
  snapshot: PreviewSessionSnapshot | null;
  sessions: Record<string, PreviewSessionSnapshot>;
  /** Tabs intentionally closed by this client. Stale list snapshots must not resurrect them. */
  suppressedTabIds: ReadonlySet<string>;
  /** Tabs this client is closing whose page stays mounted until the server confirms. */
  closingTabIds: ReadonlySet<string>;
  activeTabId: string | null;
  desktopOverlay: DesktopPreviewOverlay | null;
  desktopByTabId: Record<string, DesktopPreviewOverlay>;
  recentlySeenUrls: string[];
  listLoaded: boolean;
  serverEpoch: string | null;
  serverRevision: number;
}

const EMPTY_THREAD_PREVIEW_STATE: ThreadPreviewState = Object.freeze({
  snapshot: null,
  sessions: {},
  suppressedTabIds: new Set<string>(),
  closingTabIds: new Set<string>(),
  activeTabId: null,
  desktopOverlay: null,
  desktopByTabId: {},
  recentlySeenUrls: [] as string[],
  listLoaded: false,
  serverEpoch: null,
  serverRevision: 0,
});

const emptyPreviewStateAtom = Atom.make<ThreadPreviewState>(EMPTY_THREAD_PREVIEW_STATE).pipe(
  Atom.withLabel("preview:empty-thread"),
);

const writtenPreviewStates = new Map<string, ThreadPreviewState>();
const observedPreviewThreadCounts = new Map<string, number>();

function isEmptyPreviewState(state: ThreadPreviewState): boolean {
  return (
    state === EMPTY_THREAD_PREVIEW_STATE ||
    (state.snapshot === null &&
      Object.keys(state.sessions).length === 0 &&
      state.suppressedTabIds.size === 0 &&
      state.activeTabId === null &&
      state.desktopOverlay === null &&
      Object.keys(state.desktopByTabId).length === 0 &&
      state.recentlySeenUrls.length === 0 &&
      !state.listLoaded &&
      state.serverEpoch === null &&
      state.serverRevision === 0)
  );
}

function isPrunableIdlePreviewState(state: ThreadPreviewState): boolean {
  return (
    state.snapshot === null &&
    Object.keys(state.sessions).length === 0 &&
    state.suppressedTabIds.size === 0 &&
    state.activeTabId === null &&
    state.desktopOverlay === null &&
    Object.keys(state.desktopByTabId).length === 0 &&
    state.recentlySeenUrls.length === 0
  );
}

/** Tracks threads whose preview session sync is actively mounted so idle compaction spares them. */
export function markPreviewThreadObserved(threadKey: string): () => void {
  observedPreviewThreadCounts.set(threadKey, (observedPreviewThreadCounts.get(threadKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (observedPreviewThreadCounts.get(threadKey) ?? 0) - 1;
    if (next <= 0) {
      observedPreviewThreadCounts.delete(threadKey);
    } else {
      observedPreviewThreadCounts.set(threadKey, next);
    }
  };
}

export const previewStateAtom = Atom.family((threadKey: string) =>
  Atom.writable(
    (_get): ThreadPreviewState => writtenPreviewStates.get(threadKey) ?? EMPTY_THREAD_PREVIEW_STATE,
    (ctx, value: ThreadPreviewState) => ctx.setSelf(value),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`preview:thread:${threadKey}`)),
);

// Only Electron needs this cross-thread index; separate it to avoid unrelated preview subscriptions.
interface ActivePreviewThreadIndex {
  readonly keys: ReadonlySet<string>;
}

const activePreviewThreadKeysAtom = Atom.make<ActivePreviewThreadIndex>({
  keys: new Set<string>(),
}).pipe(Atom.keepAlive, Atom.withLabel("preview:active-thread-keys"));

const activePreviewSessionsAtom = Atom.make((get) => {
  const byThreadKey: Record<string, ThreadPreviewState> = {};
  for (const threadKey of get(activePreviewThreadKeysAtom).keys) {
    const state = get(previewStateAtom(threadKey));
    if (Object.keys(state.sessions).length > 0) {
      byThreadKey[threadKey] = state;
    }
  }
  return byThreadKey;
}).pipe(Atom.withLabel("preview:active-sessions"));

/**
 * Every thread whose preview state has been written. Panel tabs and the mini
 * player follow those threads' states from a store this one cannot import
 * (rightPanelStore -> closedViewStore -> lib/utils -> composerDraftStore ->
 * previewStateStore is a cycle), so they subscribe through this index.
 */
export const previewThreadRefsAtom = Atom.make<ReadonlyMap<string, ScopedThreadRef>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("preview:thread-refs"));

function syncActivePreviewThread(threadKey: string, state: ThreadPreviewState): void {
  const active = Object.keys(state.sessions).length > 0;
  appAtomRegistry.update(activePreviewThreadKeysAtom, (current) => {
    if (current.keys.has(threadKey) === active) return current;
    const next = new Set(current.keys);
    if (active) next.add(threadKey);
    else next.delete(threadKey);
    return { keys: next };
  });
}

function updateThreadPreviewState(
  ref: ScopedThreadRef,
  update: (current: ThreadPreviewState) => ThreadPreviewState,
): void {
  const threadKey = scopedThreadKey(ref);
  const current = writtenPreviewStates.get(threadKey) ?? EMPTY_THREAD_PREVIEW_STATE;
  const nextState = update(current);
  if (nextState === current) return;

  if (isEmptyPreviewState(nextState)) {
    writtenPreviewStates.delete(threadKey);
    appAtomRegistry.set(previewStateAtom(threadKey), EMPTY_THREAD_PREVIEW_STATE);
    appAtomRegistry.update(previewThreadRefsAtom, (refs) => {
      if (!refs.has(threadKey)) return refs;
      const next = new Map(refs);
      next.delete(threadKey);
      return next;
    });
    syncActivePreviewThread(threadKey, EMPTY_THREAD_PREVIEW_STATE);
    return;
  }

  // Indexed before mutating writtenPreviewStates so a new thread's subscribers initialize from
  // `current` and observe the transition to `nextState`.
  appAtomRegistry.update(previewThreadRefsAtom, (refs) =>
    refs.has(threadKey) ? refs : new Map(refs).set(threadKey, ref),
  );
  writtenPreviewStates.set(threadKey, nextState);
  appAtomRegistry.set(previewStateAtom(threadKey), nextState);
  syncActivePreviewThread(threadKey, nextState);
}

registerRendererPreCompactCleanupListener(() => {
  const prunedKeys: string[] = [];
  for (const [threadKey, state] of writtenPreviewStates) {
    if ((observedPreviewThreadCounts.get(threadKey) ?? 0) > 0) continue;
    if (!isPrunableIdlePreviewState(state)) continue;
    prunedKeys.push(threadKey);
  }
  if (prunedKeys.length === 0) return;
  for (const threadKey of prunedKeys) {
    writtenPreviewStates.delete(threadKey);
  }
  appAtomRegistry.update(previewThreadRefsAtom, (refs) => {
    let next: Map<string, ScopedThreadRef> | null = null;
    for (const threadKey of prunedKeys) {
      if (!refs.has(threadKey)) continue;
      next ??= new Map(refs);
      next.delete(threadKey);
    }
    return next ?? refs;
  });
  for (const threadKey of prunedKeys) {
    syncActivePreviewThread(threadKey, EMPTY_THREAD_PREVIEW_STATE);
  }
});

const dedupeRecentUrls = (existing: string[], url: string): string[] => {
  const next = [url, ...existing.filter((entry) => entry !== url)];
  return next.slice(0, PREVIEW_RECENT_URL_LIMIT);
};

const rememberSnapshotUrl = (
  recentlySeenUrls: string[],
  snapshot: PreviewSessionSnapshot,
): string[] =>
  snapshot.navStatus._tag === "Idle"
    ? recentlySeenUrls
    : dedupeRecentUrls(recentlySeenUrls, snapshot.navStatus.url);

const latestSnapshot = (
  sessions: Record<string, PreviewSessionSnapshot>,
): PreviewSessionSnapshot | null =>
  Object.values(sessions)
    .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .at(-1) ?? null;

const removeSession = (current: ThreadPreviewState, tabId: string): ThreadPreviewState => {
  if (!current.sessions[tabId]) return current;
  const { [tabId]: _closed, ...sessions } = current.sessions;
  const { [tabId]: _desktop, ...desktopByTabId } = current.desktopByTabId;
  const openerTabId = current.sessions[tabId].openerTabId;
  const nextSnapshot = (openerTabId && sessions[openerTabId]) || latestSnapshot(sessions);
  const activeTabId =
    current.activeTabId === tabId ? (nextSnapshot?.tabId ?? null) : current.activeTabId;
  const snapshot = activeTabId ? (sessions[activeTabId] ?? nextSnapshot) : nextSnapshot;
  return {
    ...current,
    sessions,
    desktopByTabId,
    activeTabId: snapshot?.tabId ?? null,
    snapshot,
    desktopOverlay: snapshot ? (desktopByTabId[snapshot.tabId] ?? null) : null,
  };
};

export function useThreadPreviewState(ref: ScopedThreadRef | null | undefined): ThreadPreviewState {
  const atom = ref ? previewStateAtom(scopedThreadKey(ref)) : emptyPreviewStateAtom;
  return useAtomValue(atom);
}

export function useActivePreviewSessions(): Record<string, ThreadPreviewState> {
  return useAtomValue(activePreviewSessionsAtom);
}

export function readActivePreviewSessions(): Record<string, ThreadPreviewState> {
  return appAtomRegistry.get(activePreviewSessionsAtom);
}

export function readThreadPreviewState(ref: ScopedThreadRef): ThreadPreviewState {
  return writtenPreviewStates.get(scopedThreadKey(ref)) ?? EMPTY_THREAD_PREVIEW_STATE;
}

export function applyPreviewServerEvent(ref: ScopedThreadRef, event: PreviewEvent): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.serverEpoch !== null && event.serverEpoch !== current.serverEpoch) return current;
    if (event.revision < current.serverRevision) return current;
    const next = (() => {
      switch (event.type) {
        case "opened":
        case "navigated":
        case "resized": {
          const snapshot = event.snapshot;
          if (current.suppressedTabIds.has(snapshot.tabId)) return current;
          const recentlySeenUrls =
            snapshot.navStatus._tag === "Idle"
              ? current.recentlySeenUrls
              : dedupeRecentUrls(current.recentlySeenUrls, snapshot.navStatus.url);
          const sessions = { ...current.sessions, [snapshot.tabId]: snapshot };
          const activeTabId = event.type === "opened" ? snapshot.tabId : current.activeTabId;
          const activeSnapshot = sessions[activeTabId ?? snapshot.tabId] ?? snapshot;
          return {
            ...current,
            sessions,
            activeTabId: activeTabId ?? snapshot.tabId,
            snapshot: activeSnapshot,
            desktopOverlay: current.desktopByTabId[activeSnapshot.tabId] ?? null,
            recentlySeenUrls,
          };
        }
        case "failed": {
          const existing = current.sessions[event.tabId];
          if (!existing) return current;
          const failedSnapshot = {
            ...existing,
            navStatus: {
              _tag: "LoadFailed" as const,
              url: event.url,
              title: event.title,
              code: event.code,
              description: event.description,
              ...(event.download === undefined ? {} : { download: event.download }),
            },
            canGoBack: event.canGoBack ?? existing.canGoBack,
            canGoForward: event.canGoForward ?? existing.canGoForward,
            updatedAt: event.createdAt,
          };
          const sessions = { ...current.sessions, [event.tabId]: failedSnapshot };
          return {
            ...current,
            sessions,
            snapshot: current.activeTabId === event.tabId ? failedSnapshot : current.snapshot,
          };
        }
        case "closed": {
          const closed = removeSession(current, event.tabId);
          if (!closed.suppressedTabIds.has(event.tabId)) return closed;
          const suppressedTabIds = new Set(closed.suppressedTabIds);
          suppressedTabIds.delete(event.tabId);
          return { ...closed, suppressedTabIds };
        }
      }
    })();
    return next.serverRevision === event.revision && next.serverEpoch === event.serverEpoch
      ? next
      : {
          ...next,
          serverEpoch: event.serverEpoch,
          serverRevision: event.revision,
        };
  });
}

export function applyPreviewServerSnapshot(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (!snapshot && current.snapshot === null) return current;
    if (!snapshot) {
      return {
        ...current,
        snapshot: null,
        sessions: {},
        activeTabId: null,
        desktopOverlay: null,
        desktopByTabId: {},
      };
    }
    if (current.suppressedTabIds.has(snapshot.tabId)) return current;
    const existing = current.sessions[snapshot.tabId];
    if (existing && existing.updatedAt > snapshot.updatedAt) return current;
    const recentlySeenUrls = rememberSnapshotUrl(current.recentlySeenUrls, snapshot);
    return {
      ...current,
      snapshot,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      activeTabId: snapshot.tabId,
      desktopOverlay: current.desktopByTabId[snapshot.tabId] ?? null,
      recentlySeenUrls,
    };
  });
}

/** Updates background tabs without focusing them. */
export function updatePreviewServerSnapshot(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.suppressedTabIds.has(snapshot.tabId)) return current;
    const existing = current.sessions[snapshot.tabId];
    if (existing && existing.updatedAt > snapshot.updatedAt) return current;
    const sessions = { ...current.sessions, [snapshot.tabId]: snapshot };
    const activeTabId =
      current.activeTabId && sessions[current.activeTabId] ? current.activeTabId : snapshot.tabId;
    const activeSnapshot = sessions[activeTabId] ?? snapshot;
    return {
      ...current,
      sessions,
      activeTabId,
      snapshot: activeSnapshot,
      desktopOverlay: current.desktopByTabId[activeTabId] ?? null,
      recentlySeenUrls: rememberSnapshotUrl(current.recentlySeenUrls, snapshot),
    };
  });
}

export function reconcilePreviewServerSessions(
  ref: ScopedThreadRef,
  result: PreviewListResult,
): void {
  updateThreadPreviewState(ref, (current) => {
    const sameServer = current.serverEpoch === result.serverEpoch;
    if (sameServer && result.revision < current.serverRevision) {
      return current;
    }
    const snapshots = result.sessions;
    const sessions: Record<string, PreviewSessionSnapshot> = {};
    const currentSuppressedTabIds = sameServer ? current.suppressedTabIds : new Set<string>();
    let recentlySeenUrls = current.recentlySeenUrls;
    for (const snapshot of snapshots) {
      if (currentSuppressedTabIds.has(snapshot.tabId)) continue;
      const existing = sameServer ? current.sessions[snapshot.tabId] : undefined;
      const next = existing && existing.updatedAt > snapshot.updatedAt ? existing : snapshot;
      sessions[next.tabId] = next;
      recentlySeenUrls = rememberSnapshotUrl(recentlySeenUrls, next);
    }

    const fallback = latestSnapshot(sessions);
    const activeTabId =
      current.activeTabId && sessions[current.activeTabId]
        ? current.activeTabId
        : (fallback?.tabId ?? null);
    const snapshot = activeTabId ? (sessions[activeTabId] ?? null) : null;
    const desktopByTabId = sameServer
      ? Object.fromEntries(
          Object.entries(current.desktopByTabId).filter(([tabId]) => sessions[tabId] !== undefined),
        )
      : {};
    const suppressedTabIds = new Set(
      [...currentSuppressedTabIds].filter((tabId) =>
        snapshots.some((snapshot) => snapshot.tabId === tabId),
      ),
    );
    const desktopOverlay = activeTabId ? (desktopByTabId[activeTabId] ?? null) : null;
    if (
      sameServer &&
      current.listLoaded &&
      current.serverRevision === result.revision &&
      current.activeTabId === activeTabId &&
      current.snapshot === snapshot &&
      current.desktopOverlay === desktopOverlay &&
      current.recentlySeenUrls === recentlySeenUrls &&
      haveSameValues(current.sessions, sessions) &&
      haveSameValues(current.desktopByTabId, desktopByTabId) &&
      current.suppressedTabIds.size === suppressedTabIds.size
    ) {
      return current;
    }
    return {
      ...current,
      sessions,
      suppressedTabIds,
      activeTabId,
      snapshot,
      desktopByTabId,
      desktopOverlay,
      recentlySeenUrls,
      listLoaded: true,
      serverEpoch: result.serverEpoch,
      serverRevision: result.revision,
    };
  });
}

function haveSameValues<T>(left: Record<string, T>, right: Record<string, T>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

function sameDesktopNavStatus(
  previous: DesktopPreviewOverlay["navStatus"],
  next: DesktopPreviewOverlay["navStatus"],
): boolean {
  if (previous._tag === "Idle" || next._tag === "Idle") return previous._tag === next._tag;
  return (
    previous._tag === next._tag &&
    previous.url === next.url &&
    previous.title === next.title &&
    (previous._tag !== "LoadFailed" ||
      next._tag !== "LoadFailed" ||
      (previous.code === next.code && previous.description === next.description))
  );
}

function isPreviewStateEqual(
  previous: DesktopPreviewOverlay | null,
  next: DesktopPreviewOverlay | null,
) {
  return (
    previous === next ||
    (previous !== null &&
      next !== null &&
      previous.hasWebContents === next.hasWebContents &&
      sameDesktopNavStatus(previous.navStatus, next.navStatus) &&
      previous.canGoBack === next.canGoBack &&
      previous.canGoForward === next.canGoForward &&
      previous.loading === next.loading &&
      previous.zoomFactor === next.zoomFactor &&
      previous.pictureInPicture === next.pictureInPicture &&
      previous.colorScheme === next.colorScheme &&
      previous.audioMuted === next.audioMuted &&
      previous.audible === next.audible &&
      previous.controller === next.controller &&
      previous.viewerSize?.width === next.viewerSize?.width &&
      previous.viewerSize?.height === next.viewerSize?.height &&
      previous.favicon?.dataUrl === next.favicon?.dataUrl &&
      previous.favicon?.pageUrl === next.favicon?.pageUrl &&
      previous.favicon?.capturedAt === next.favicon?.capturedAt)
  );
}

// A new Electron tab is Idle until its first URL commits, while the server already has it Loading.
export function previewNavStatus(
  snapshot: PreviewSessionSnapshot | null,
  overlay: DesktopPreviewOverlay | null,
): PreviewSessionSnapshot["navStatus"] {
  if (snapshot?.runtime !== "server" && overlay && overlay.navStatus._tag !== "Idle") {
    return overlay.navStatus;
  }
  return snapshot?.navStatus ?? { _tag: "Idle" };
}

export function applyPreviewDesktopState(
  ref: ScopedThreadRef,
  tabId: string,
  overlay: DesktopPreviewOverlay | null,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (isPreviewStateEqual(current.desktopByTabId[tabId] ?? null, overlay)) {
      return current;
    }
    const desktopByTabId = { ...current.desktopByTabId };
    if (overlay) desktopByTabId[tabId] = overlay;
    else delete desktopByTabId[tabId];
    return {
      ...current,
      desktopByTabId,
      desktopOverlay: current.activeTabId === tabId ? overlay : current.desktopOverlay,
    };
  });
}

export function beginPreviewSessionClose(ref: ScopedThreadRef, tabId: string): void {
  updateThreadPreviewState(ref, (current) => {
    const suppressedTabIds = new Set(current.suppressedTabIds);
    suppressedTabIds.add(tabId);
    return {
      ...removeSession(current, tabId),
      suppressedTabIds,
      closingTabIds: withoutTabId(current.closingTabIds, tabId),
    };
  });
}

/** Marks a tab as closing while its session, and so its page, stays until the server confirms. */
export function markPreviewSessionClosing(ref: ScopedThreadRef, tabId: string): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.closingTabIds.has(tabId)) return current;
    return { ...current, closingTabIds: new Set(current.closingTabIds).add(tabId) };
  });
}

function withoutTabId(tabIds: ReadonlySet<string>, tabId: string): ReadonlySet<string> {
  if (!tabIds.has(tabId)) return tabIds;
  const next = new Set(tabIds);
  next.delete(tabId);
  return next;
}

export function cancelPreviewSessionClose(
  ref: ScopedThreadRef,
  snapshot: PreviewSessionSnapshot | null,
  tabId: string,
): void {
  updateThreadPreviewState(ref, (current) => {
    if (current.closingTabIds.has(tabId)) {
      return { ...current, closingTabIds: withoutTabId(current.closingTabIds, tabId) };
    }
    if (!current.suppressedTabIds.has(tabId)) return current;
    const suppressedTabIds = new Set(current.suppressedTabIds);
    suppressedTabIds.delete(tabId);
    if (!snapshot) {
      return { ...current, suppressedTabIds };
    }
    const recentlySeenUrls =
      snapshot.navStatus._tag !== "Idle"
        ? dedupeRecentUrls(current.recentlySeenUrls, snapshot.navStatus.url)
        : current.recentlySeenUrls;
    return {
      ...current,
      snapshot,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      suppressedTabIds,
      activeTabId: snapshot.tabId,
      desktopOverlay: current.desktopByTabId[snapshot.tabId] ?? null,
      recentlySeenUrls,
    };
  });
}

export function setActivePreviewTab(ref: ScopedThreadRef, tabId: string): void {
  updateThreadPreviewState(ref, (current) => {
    const snapshot = current.sessions[tabId];
    if (!snapshot || current.activeTabId === tabId) return current;
    return {
      ...current,
      activeTabId: tabId,
      snapshot,
      desktopOverlay: current.desktopByTabId[tabId] ?? null,
    };
  });
}

/** Runs once the tab is known; popup opened events can arrive after their announcing stream. */
export function whenPreviewTabKnown(
  ref: ScopedThreadRef,
  tabId: string,
  action: () => void,
  timeoutMs = 5_000,
): () => void {
  if (readThreadPreviewState(ref).sessions[tabId]) {
    action();
    return () => {};
  }
  const atom = previewStateAtom(scopedThreadKey(ref));
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
  };
  const unsubscribe = appAtomRegistry.subscribe(atom, (state) => {
    if (!state.sessions[tabId]) return;
    stop();
    action();
  });
  const timer = setTimeout(stop, timeoutMs);
  return stop;
}

export function rememberPreviewUrl(ref: ScopedThreadRef, url: string): void {
  if (url.trim().length === 0) return;
  updateThreadPreviewState(ref, (current) => ({
    ...current,
    recentlySeenUrls: dedupeRecentUrls(current.recentlySeenUrls, url),
  }));
}

export function isPreviewSupportedInRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.desktopBridge?.preview);
}

/** Releases desktop-host pages as well as local session state. */
export function clearThreadPreviewState(ref: ScopedThreadRef): void {
  updateThreadPreviewState(ref, (current) =>
    current === EMPTY_THREAD_PREVIEW_STATE ? current : EMPTY_THREAD_PREVIEW_STATE,
  );
}

export function resetPreviewStateForTests(): void {
  const threadKeys = new Set([
    ...writtenPreviewStates.keys(),
    ...appAtomRegistry.get(previewThreadRefsAtom).keys(),
  ]);
  writtenPreviewStates.clear();
  observedPreviewThreadCounts.clear();
  for (const threadKey of threadKeys) {
    appAtomRegistry.set(previewStateAtom(threadKey), EMPTY_THREAD_PREVIEW_STATE);
  }
  appAtomRegistry.set(previewThreadRefsAtom, new Map());
  appAtomRegistry.set(activePreviewThreadKeysAtom, { keys: new Set<string>() });
}

export const __testing = {
  EMPTY_THREAD_PREVIEW_STATE,
  RECENT_URL_LIMIT: PREVIEW_RECENT_URL_LIMIT,
};
