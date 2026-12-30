import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import { rendersServerTabNatively } from "../../browser/previewRuntime";
import { getClientSettings } from "../../hooks/useSettings";
import {
  browserMiniPlayerSource,
  type PreviewMiniPlayerSource,
  previewMiniPlayerSourceKey,
  previewMiniPlayerSourceThreadRef,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import {
  previewNavStatus,
  previewStateAtom,
  previewThreadRefsAtom,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../../previewStateStore";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentSupportsServerBrowser } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";

/**
 * Shows browsers an agent or another client revealed for a thread: floating
 * over chat unless the open panel already has the tab, or focusing an existing
 * panel tab when the reveal is forced.
 */
export function revealServerTabs(
  threadRef: ScopedThreadRef,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  options: { readonly autoShowFloatingPreview: boolean },
): void {
  if (!readEnvironmentSupportsServerBrowser(threadRef.environmentId)) return;
  const hostRef = rightPanelHostRef(threadRef);
  for (const session of sessions) {
    const force = session.revealRequest?.force === true;
    if (!options.autoShowFloatingPreview && !force) continue;
    if (hostRef !== threadRef) {
      // The host's panel cannot hold another thread's browser, so the tab floats over its chat.
      usePreviewMiniPlayerStore
        .getState()
        .open(hostRef, browserMiniPlayerSource(session.tabId, threadRef.threadId));
      continue;
    }
    const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
    const surface = panel?.surfaces.find(
      (surface) => surface.kind === "preview" && surface.resourceId === session.tabId,
    );
    if (surface && force) {
      useRightPanelStore.getState().revealSurface(threadRef, surface.id);
      setActivePreviewTab(threadRef, session.tabId);
      dockFloatingPreviewInPanel(threadRef);
    } else if (!surface || !panel?.isOpen) {
      usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(session.tabId));
    }
  }
}

export const isHiddenFromPanel = (
  session: PreviewSessionSnapshot,
  closingTabIds: ReadonlySet<string>,
) => (session.runtime === "server" && session.reveal === false) || closingTabIds.has(session.tabId);

/** The tab the browser shortcut opens: never one an agent keeps in the background or one closing. */
export function panelBrowserTabId(
  state: ThreadPreviewState,
  panelTabId: string | null,
): string | null {
  const shown = (session: PreviewSessionSnapshot | undefined) =>
    session && !isHiddenFromPanel(session, state.closingTabIds) ? session : undefined;
  return (
    shown(state.activeTabId ? state.sessions[state.activeTabId] : undefined)?.tabId ??
    shown(panelTabId ? state.sessions[panelTabId] : undefined)?.tabId ??
    Object.values(state.sessions).findLast((session) => shown(session))?.tabId ??
    null
  );
}

/**
 * Keeps a thread's browser panel tabs and floating browser in step with its
 * preview sessions. Server-hosted sessions are only complete once the first
 * list has loaded; before that, a missing session is not a closed one.
 */
export function followPreviewSessions(
  threadRef: ScopedThreadRef,
  state: ThreadPreviewState,
  previous?: ThreadPreviewState,
): void {
  if (readEnvironmentSupportsServerBrowser(threadRef.environmentId) && !state.listLoaded) return;
  const sessions = Object.values(state.sessions);
  // A closed popup returns to the tab that opened it, while that tab is still open.
  const openerTabIds = new Map<string, string>();
  for (const closed of Object.values(previous?.sessions ?? {})) {
    if (closed.openerTabId && !state.sessions[closed.tabId] && state.sessions[closed.openerTabId])
      openerTabIds.set(closed.tabId, closed.openerTabId);
  }
  const panelSurface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  const panelTabId = panelSurface?.kind === "preview" ? panelSurface.resourceId : null;
  useRightPanelStore.getState().reconcileBrowserSurfaces(
    threadRef,
    sessions.map((session) => session.tabId),
    new Set(
      sessions
        .filter((session) => isHiddenFromPanel(session, state.closingTabIds))
        .map((session) => session.tabId),
    ),
    openerTabIds,
  );
  if (panelTabId && !state.sessions[panelTabId]) {
    // The preview store picks its own fallback tab, which can differ from the panel's.
    const next = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    if (next?.kind === "preview" && next.resourceId)
      setActivePreviewTab(threadRef, next.resourceId);
  }
  const hostRef = rightPanelHostRef(threadRef);
  for (const floatRef of hostRef === threadRef ? [threadRef] : [threadRef, hostRef]) {
    const miniPlayer = usePreviewMiniPlayerStore.getState();
    const source = miniPlayer.byThreadKey[scopedThreadKey(floatRef)]?.source;
    if (!source) continue;
    if (previewMiniPlayerSourceThreadRef(floatRef, source).threadId !== threadRef.threadId)
      continue;
    if (state.sessions[source.tabId]) continue;
    const openerTabId = openerTabIds.get(source.tabId);
    if (openerTabId)
      miniPlayer.open(floatRef, browserMiniPlayerSource(openerTabId, source.threadId));
    else miniPlayer.close(floatRef);
  }
  dockFloatingPreviewInPanel(threadRef);
}

/**
 * Server tabs that are new, or carry a new reveal request, since `previous`.
 * Nothing is fresh until the first list has loaded: that list is the baseline,
 * so a reload never reopens previews the user dismissed. A tab this client was
 * closing comes back without a reveal if the close fails.
 */
function freshlyRevealedServerTabs(
  previous: ThreadPreviewState,
  next: ThreadPreviewState,
): ReadonlyArray<PreviewSessionSnapshot> {
  if (!previous.listLoaded || previous.sessions === next.sessions) return [];
  return Object.values(next.sessions).filter((session) => {
    if (session.runtime !== "server" || session.reveal !== true) return false;
    if (previous.suppressedTabIds.has(session.tabId)) return false;
    const before = previous.sessions[session.tabId];
    const requested = session.revealRequest;
    return requested ? before?.revealRequest?.id !== requested.id : before === undefined;
  });
}

type IsOffscreen = (host: ScopedThreadRef) => boolean;

function followThread(
  threadKey: string,
  threadRef: ScopedThreadRef,
  isOffscreen?: IsOffscreen,
): () => void {
  const atom = previewStateAtom(threadKey);
  let previous = appAtomRegistry.get(atom);
  return appAtomRegistry.subscribe(atom, (next) => {
    const before = previous;
    previous = next;
    // Reveals run first so a revealed tab floats before it gains a panel tab.
    const revealed = freshlyRevealedServerTabs(before, next);
    if (revealed.length > 0) {
      revealServerTabs(threadRef, revealed, {
        autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      });
      for (const session of revealed) {
        if (
          !session.revealRequest?.force ||
          next.desktopByTabId[session.tabId]?.pictureInPicture ||
          !rendersServerTabNatively(
            threadRef.environmentId,
            appAtomRegistry.get(primaryEnvironmentIdAtom),
            session,
          ) ||
          !isOffscreen?.(rightPanelHostRef(threadRef))
        )
          continue;
        void runAtomCommand(
          appAtomRegistry,
          previewEnvironment.reportStatus,
          {
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              tabId: session.tabId,
              offscreenRevealId: session.revealRequest.id,
            },
          },
          { reportFailure: false },
        );
      }
    }
    if (
      before.sessions !== next.sessions ||
      before.listLoaded !== next.listLoaded ||
      before.closingTabIds !== next.closingTabIds
    ) {
      followPreviewSessions(threadRef, next, before);
    }
  });
}

/** Floats a browser panel tab over chat, unless it never navigated. */
function floatBrowserSurface(
  threadRef: ScopedThreadRef,
  tabId: string,
  state: ThreadPreviewState,
): void {
  const snapshot = state.sessions[tabId] ?? null;
  if (previewNavStatus(snapshot, state.desktopByTabId[tabId] ?? null)._tag === "Idle") return;
  usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource(tabId));
}

/** The floating source a panel tab would become: its browser, if it has one. */
export function panelSurfaceMiniPlayerSource(
  surface: RightPanelSurface | null,
): PreviewMiniPlayerSource | null {
  if (surface?.kind === "preview" && surface.resourceId) {
    return browserMiniPlayerSource(surface.resourceId);
  }
  return null;
}

/** Ends the float of a browser once the open panel shows it again. */
export function dockFloatingPreviewInPanel(threadRef: ScopedThreadRef): void {
  const miniPlayer = usePreviewMiniPlayerStore.getState();
  const floating = miniPlayer.byThreadKey[scopedThreadKey(threadRef)]?.source;
  if (!floating) return;
  const docked = panelSurfaceMiniPlayerSource(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
  );
  if (docked && previewMiniPlayerSourceKey(docked) === previewMiniPlayerSourceKey(floating)) {
    miniPlayer.close(threadRef);
  }
}

/** Floats a panel's browser as the panel closes, when Auto-show floating preview is on. */
export function floatPanelSurfaceOnClose(
  threadRef: ScopedThreadRef,
  source: PreviewMiniPlayerSource,
  options: {
    readonly autoShowFloatingPreview: boolean;
    readonly previewState: ThreadPreviewState;
  },
): void {
  if (!options.autoShowFloatingPreview) return;
  floatBrowserSurface(threadRef, source.tabId, options.previewState);
}

/** Follows every thread's browser previews: an agent in a background thread can open one. */
export function startAgentOpenedPreviews(isOffscreen?: IsOffscreen): () => void {
  const followed = new Map<string, () => void>();
  const followNewThreads = (refs: ReadonlyMap<string, ScopedThreadRef>) => {
    for (const [threadKey, threadRef] of refs) {
      if (!followed.has(threadKey))
        followed.set(threadKey, followThread(threadKey, threadRef, isOffscreen));
    }
  };
  const stopIndex = appAtomRegistry.subscribe(previewThreadRefsAtom, followNewThreads, {
    immediate: true,
  });
  return () => {
    stopIndex();
    for (const stop of followed.values()) stop();
  };
}
