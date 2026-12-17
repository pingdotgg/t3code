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
  listLoaded: false,
  serverEpoch: null,
  serverRevision: 0,
});

/** Inactive preview threads kept in memory; active or open-tab threads are never evicted. */
export const MAX_INACTIVE_PREVIEW_THREADS = 24;

const emptyPreviewStateAtom = Atom.make<ThreadPreviewState>(EMPTY_THREAD_PREVIEW_STATE).pipe(
  Atom.withLabel("preview:empty-thread"),
);

// One bounded map holds every thread's preview state. Per-thread keepAlive atoms previously
// retained every thread ever visited; a derived atom still lets callers subscribe per thread.
const previewStatesAtom = Atom.make<ReadonlyMap<string, ThreadPreviewState>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("preview:thread-states"),
);

export const previewStateAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ThreadPreviewState =>
      get(previewStatesAtom).get(threadKey) ?? EMPTY_THREAD_PREVIEW_STATE,
  ).pipe(Atom.withLabel(`preview:thread:${threadKey}`)),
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

const previewThreadRecency = new Map<string, number>();
let previewThreadUseSequence = 0;

function touchPreviewThread(threadKey: string): void {
  previewThreadUseSequence += 1;
  previewThreadRecency.set(threadKey, previewThreadUseSequence);
}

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

const currentPreviewState = (threadKey: string): ThreadPreviewState =>
  appAtomRegistry.get(previewStatesAtom).get(threadKey) ?? EMPTY_THREAD_PREVIEW_STATE;

const previewThreadIsActive = (threadKey: string): boolean => {
  if (appAtomRegistry.get(activePreviewThreadKeysAtom).keys.has(threadKey)) return true;
  const state = currentPreviewState(threadKey);
  return (
    Object.keys(state.sessions).length > 0 ||
    Object.keys(state.desktopByTabId).length > 0 ||
    state.closingTabIds.size > 0 ||
    state.suppressedTabIds.size > 0
  );
};

/** Evicts the least recently written inactive thread states once inactive count exceeds its cap. */
function pruneInactivePreviewThreads(protectedThreadKey?: string): void {
  const refs = appAtomRegistry.get(previewThreadRefsAtom);
  if (refs.size <= MAX_INACTIVE_PREVIEW_THREADS) return;
  const inactive = [...refs.keys()]
    .filter((threadKey) => threadKey !== protectedThreadKey && !previewThreadIsActive(threadKey))
    .toSorted(
      (left, right) =>
        (previewThreadRecency.get(left) ?? 0) - (previewThreadRecency.get(right) ?? 0),
    );
  const protectedInactiveCount =
    protectedThreadKey !== undefined &&
    refs.has(protectedThreadKey) &&
    !previewThreadIsActive(protectedThreadKey)
      ? 1
      : 0;
  const excess = inactive.length + protectedInactiveCount - MAX_INACTIVE_PREVIEW_THREADS;
  if (excess <= 0) return;
  const evicted = new Set(inactive.slice(0, excess));
  if (evicted.size === 0) return;
  const nextRefs = new Map(refs);
  const nextStates = new Map(appAtomRegistry.get(previewStatesAtom));
  for (const threadKey of evicted) {
    nextRefs.delete(threadKey);
    nextStates.delete(threadKey);
    previewThreadRecency.delete(threadKey);
  }
  appAtomRegistry.set(previewStatesAtom, nextStates);
  appAtomRegistry.set(previewThreadRefsAtom, nextRefs);
}

function removePreviewThreadRef(threadKey: string): void {
  const refs = appAtomRegistry.get(previewThreadRefsAtom);
  if (!refs.has(threadKey)) return;
  const next = new Map(refs);
  next.delete(threadKey);
  appAtomRegistry.set(previewThreadRefsAtom, next);
}

function updateThreadPreviewState(
  ref: ScopedThreadRef,
  update: (current: ThreadPreviewState) => ThreadPreviewState,
): void {
  const threadKey = scopedThreadKey(ref);
  // Indexed before the write so a new thread's subscribers see this change.
  appAtomRegistry.update(previewThreadRefsAtom, (refs) =>
    refs.has(threadKey) ? refs : new Map(refs).set(threadKey, ref),
  );
  const current = currentPreviewState(threadKey);
  const next = update(current);
  if (next !== current) {
    const nextStates = new Map(appAtomRegistry.get(previewStatesAtom));
    nextStates.set(threadKey, next);
    appAtomRegistry.set(previewStatesAtom, nextStates);
    syncActivePreviewThread(threadKey, next);
  }
  touchPreviewThread(threadKey);
  pruneInactivePreviewThreads(threadKey);
}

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
  return appAtomRegistry.get(previewStateAtom(scopedThreadKey(ref)));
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
          const sessions = { ...current.sessions, [snapshot.tabId]: snapshot };
          const activeTabId = event.type === "opened" ? snapshot.tabId : current.activeTabId;
          const activeSnapshot = sessions[activeTabId ?? snapshot.tabId] ?? snapshot;
          return {
            ...current,
            sessions,
            activeTabId: activeTabId ?? snapshot.tabId,
            snapshot: activeSnapshot,
            desktopOverlay: current.desktopByTabId[activeSnapshot.tabId] ?? null,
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
    return {
      ...current,
      snapshot,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      activeTabId: snapshot.tabId,
      desktopOverlay: current.desktopByTabId[snapshot.tabId] ?? null,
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
    for (const snapshot of snapshots) {
      if (currentSuppressedTabIds.has(snapshot.tabId)) continue;
      const existing = sameServer ? current.sessions[snapshot.tabId] : undefined;
      const next = existing && existing.updatedAt > snapshot.updatedAt ? existing : snapshot;
      sessions[next.tabId] = next;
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

export function beginPreviewSessionClose(ref: ScopedThreadRef, tabId: string): string | undefined {
  let fallbackTabId: string | undefined;
  updateThreadPreviewState(ref, (current) => {
    const suppressedTabIds = new Set(current.suppressedTabIds);
    suppressedTabIds.add(tabId);
    const next = removeSession(current, tabId);
    if (current.activeTabId === tabId) fallbackTabId = next.snapshot?.tabId;
    return {
      ...next,
      suppressedTabIds,
      closingTabIds: withoutTabId(current.closingTabIds, tabId),
    };
  });
  return fallbackTabId;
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
  fallbackTabId?: string,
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
    // Only undo the selection made by this close. The user may have switched tabs meanwhile.
    const active =
      current.activeTabId === fallbackTabId ? snapshot : (current.snapshot ?? snapshot);
    return {
      ...current,
      snapshot: active,
      sessions: { ...current.sessions, [snapshot.tabId]: snapshot },
      suppressedTabIds,
      activeTabId: active.tabId,
      desktopOverlay: current.desktopByTabId[active.tabId] ?? null,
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
  const atom = previewStateAtom(scopedThreadKey(ref));
  if (appAtomRegistry.get(atom).sessions[tabId]) {
    action();
    return () => {};
  }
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

export function isPreviewSupportedInRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(window.desktopBridge?.preview);
}

/** Releases desktop-host pages as well as local session state. */
export function clearThreadPreviewState(ref: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(ref);
  const states = new Map(appAtomRegistry.get(previewStatesAtom));
  if (states.delete(threadKey)) appAtomRegistry.set(previewStatesAtom, states);
  removePreviewThreadRef(threadKey);
  previewThreadRecency.delete(threadKey);
  syncActivePreviewThread(threadKey, EMPTY_THREAD_PREVIEW_STATE);
}

export function resetPreviewStateForTests(): void {
  appAtomRegistry.set(previewStatesAtom, new Map());
  appAtomRegistry.set(previewThreadRefsAtom, new Map());
  appAtomRegistry.set(activePreviewThreadKeysAtom, { keys: new Set<string>() });
  previewThreadRecency.clear();
  previewThreadUseSequence = 0;
}

export const __testing = {
  EMPTY_THREAD_PREVIEW_STATE,
};
