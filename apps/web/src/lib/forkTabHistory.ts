import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { PreviewForwardedShortcut, ScopedThreadRef } from "@t3tools/contracts";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { Schema } from "effect";

import { previewRuntimeTabId } from "../browser/previewRuntimeTabId";
import { dispatchPreviewAction } from "../components/preview/previewActionBus";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "../hooks/useLocalStorage";
import {
  previewStateAtom,
  setActivePreviewTab,
  type ThreadPreviewState,
} from "../previewStateStore";
import { type ThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveThreadRouteRef } from "../threadRoutes";

/**
 * Fork: switching right panel tabs (or the maximized chat tab) adds a history entry on the same
 * URL, so Back and Forward, including mouse thumb buttons, step through tabs before threads.
 */
export interface PanelTabView {
  readonly isOpen: boolean;
  readonly activeSurfaceId: string | null;
  readonly maximized: boolean;
  readonly chatTabActive: boolean;
}

export interface PanelTabStep {
  readonly threadKey: string;
  readonly before: PanelTabView;
  readonly after: PanelTabView;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    forkPanelTab?: PanelTabStep;
    forkBrowserPage?: string;
  }
}

const TAB_HISTORY_KEY = "t3code:fork-tab-history";
const THREAD_ROUTE_ID = "/_chat/$environmentId/$threadId";

export function useTabHistory() {
  return useLocalStorage(TAB_HISTORY_KEY, false, Schema.Boolean);
}

export const browserHistoryShortcuts: readonly PreviewForwardedShortcut[] = [
  { command: "navigation.back", shortcut: parseKeybindingShortcut("BrowserBack")! },
  { command: "navigation.forward", shortcut: parseKeybindingShortcut("BrowserForward")! },
];

export function panelTabView(state: ThreadRightPanelState | undefined): PanelTabView {
  return {
    isOpen: state?.isOpen ?? false,
    activeSurfaceId: state?.activeSurfaceId ?? null,
    maximized: state?.maximized === true,
    chatTabActive: state?.chatTabActive === true,
  };
}

/** The tab the user sees: null for the main chat, otherwise the active panel surface. */
export function shownTab(view: PanelTabView): string | null {
  if (!view.isOpen || (view.maximized && view.chatTabActive)) return null;
  return view.activeSurfaceId;
}

/**
 * The panel with `view` applied, or null when the step is not worth stopping on: its tab has
 * closed since, or the panel already shows it.
 */
function restorePanelTabView(
  current: ThreadRightPanelState | undefined,
  view: PanelTabView,
): ThreadRightPanelState | null {
  if (current === undefined || shownTab(panelTabView(current)) === shownTab(view)) return null;
  if (
    view.activeSurfaceId !== null &&
    !current.surfaces.some((surface) => surface.id === view.activeSurfaceId)
  ) {
    return null;
  }
  const { maximized: _maximized, chatTabActive: _chatTabActive, ...rest } = current;
  return {
    ...rest,
    isOpen: view.isOpen,
    // Back to the chat keeps the panel's tab for when it reopens.
    activeSurfaceId: view.activeSurfaceId ?? current.activeSurfaceId,
    ...(view.maximized ? { maximized: true as const } : {}),
    ...(view.maximized && view.chatTabActive ? { chatTabActive: true as const } : {}),
  };
}

function routeThreadKey(router: AppRouter): string | null {
  const match = router.state.matches.find((entry) => entry.routeId === THREAD_ROUTE_ID);
  const ref = match === undefined ? null : resolveThreadRouteRef(match.params);
  return ref === null ? null : scopedThreadKey(ref);
}

function browserTabId(panel: ThreadRightPanelState | undefined) {
  const id = shownTab(panelTabView(panel));
  const surface = panel?.surfaces.find((entry) => entry.id === id);
  return surface?.kind === "preview" ? surface.resourceId : null;
}

function browserPage(state: ThreadPreviewState, tabId: string) {
  const session = state.sessions[tabId];
  return session?.runtime === "server" ? session : (state.desktopByTabId[tabId] ?? session);
}

function followBrowser(router: AppRouter, ref: ScopedThreadRef, tabId: string) {
  const threadKey = scopedThreadKey(ref);
  const atom = previewStateAtom(threadKey);
  const runtimeId = () => previewRuntimeTabId(ref, appAtomRegistry.get(atom).serverEpoch, tabId);
  let url: string | undefined;
  let epoch = appAtomRegistry.get(atom).serverEpoch;
  let replaying: "back" | "forward" | null = null;
  const stop = appAtomRegistry.subscribe(
    atom,
    (state) => {
      const page = browserPage(state, tabId);
      if (!page || page.navStatus._tag === "Idle" || state.serverEpoch !== epoch) {
        url = undefined;
        epoch = state.serverEpoch;
        replaying = null;
      }
      if (!page || page.navStatus._tag === "Idle" || page.navStatus._tag === "Loading") return;
      const before = url;
      url = page.navStatus.url;
      if (before === undefined || before === url) return;
      if (replaying) {
        const traversed = replaying === "forward" || page.canGoForward;
        replaying = null;
        if (traversed) return;
      }
      if (!page.canGoBack || routeThreadKey(router) !== threadKey) return;
      router.history.push(router.history.location.href, {
        forkBrowserPage: runtimeId(),
      });
    },
    { immediate: true },
  );
  return {
    threadKey,
    tabId,
    runtimeId,
    stop,
    traverse(id: string, back: boolean) {
      if (id !== runtimeId()) return false;
      const page = browserPage(appAtomRegistry.get(atom), tabId);
      if (!(back ? page?.canGoBack : page?.canGoForward)) return false;
      replaying = back ? "back" : "forward";
      dispatchPreviewAction(replaying);
      return true;
    },
  };
}

export function startTabHistory(router: AppRouter) {
  const listeners = new AbortController();
  let enabled = readLocalStorageValue(TAB_HISTORY_KEY, false, Schema.Boolean);
  let browser: ReturnType<typeof followBrowser> | undefined;
  const syncBrowser = (threadKey: string | null) => {
    const tabId = threadKey && browserTabId(useRightPanelStore.getState().byThreadKey[threadKey]);
    if (browser && browser.threadKey === threadKey && browser.tabId === tabId) return;
    browser?.stop();
    const ref = tabId && threadKey ? parseScopedThreadKey(threadKey) : null;
    browser = ref && tabId ? followBrowser(router, ref, tabId) : undefined;
  };
  const syncRoute = () => syncBrowser(enabled ? routeThreadKey(router) : null);
  syncRoute();
  const stopRoute = router.subscribe("onResolved", syncRoute);
  const stopSetting = subscribeLocalStorageKey(TAB_HISTORY_KEY, () => {
    enabled = readLocalStorageValue(TAB_HISTORY_KEY, false, Schema.Boolean);
    syncRoute();
  });

  window.addEventListener(
    "mouseup",
    (event) => {
      if (!enabled || (event.button !== 3 && event.button !== 4) || event.defaultPrevented) return;
      if (!(event.target instanceof Element) || !routeThreadKey(router)) return;
      const viewport = event.target.closest<HTMLElement>("[data-preview-viewport]");
      if (
        viewport
          ? viewport.dataset.previewViewport !== browser?.runtimeId()
          : !event.target.closest("[data-preview-panel-mode]")
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 3) router.history.back();
      else router.history.forward();
    },
    { capture: true, signal: listeners.signal },
  );

  let restoring = false;
  let pending = false;

  const stopPanel = useRightPanelStore.subscribe((state, previous) => {
    if (!enabled || state.byThreadKey === previous.byThreadKey) return;
    const threadKey = routeThreadKey(router);
    if (threadKey === null || previous.byThreadKey[threadKey] === state.byThreadKey[threadKey])
      return;
    syncBrowser(threadKey);
    if (restoring || pending) return;
    const before = panelTabView(previous.byThreadKey[threadKey]);
    if (shownTab(before) === shownTab(panelTabView(state.byThreadKey[threadKey]))) return;
    const href = router.history.location.href;
    pending = true;
    // One tab switch can take several store writes; record where they settle.
    queueMicrotask(() => {
      pending = false;
      // A navigation started meanwhile; pushing the old URL would undo it.
      if (!enabled || router.history.location.href !== href || routeThreadKey(router) !== threadKey)
        return;
      const after = panelTabView(useRightPanelStore.getState().byThreadKey[threadKey]);
      if (shownTab(before) === shownTab(after)) return;
      router.history.push(href, { forkPanelTab: { threadKey, before, after } });
    });
  });

  // The router reports a one-entry traversal as GO when its history index is missing, as it is
  // after the pairing redirect; the Navigation API (Chromium only) still knows the step.
  let traversalDelta: number | null = null;
  if ("navigation" in window) {
    window.navigation.addEventListener(
      "currententrychange",
      (event) => {
        const index = window.navigation.currentEntry?.index;
        traversalDelta =
          event.navigationType === "traverse" && index !== undefined && event.from.index >= 0
            ? index - event.from.index
            : null;
      },
      { signal: listeners.signal },
    );
  }

  let lastState = router.history.location.state;
  const stopHistory = router.history.subscribe(({ location, action }) => {
    const departed = lastState;
    lastState = location.state;
    const delta = traversalDelta;
    traversalDelta = null;
    if (!enabled) return;
    const back = action.type === "BACK" || (action.type === "GO" && delta === -1);
    if (!back && action.type !== "FORWARD" && !(action.type === "GO" && delta === 1)) return;
    const entry = back ? departed : location.state;
    if (entry.forkBrowserPage) {
      if (!browser?.traverse(entry.forkBrowserPage, back)) {
        if (back) router.history.back();
        else router.history.forward();
      }
      return;
    }
    const step = entry.forkPanelTab;
    if (step === undefined) return;
    const restored = restorePanelTabView(
      useRightPanelStore.getState().byThreadKey[step.threadKey],
      back ? step.before : step.after,
    );
    if (restored === null) {
      if (back) router.history.back();
      else router.history.forward();
      return;
    }
    restoring = true;
    try {
      useRightPanelStore.setState((current) => ({
        byThreadKey: { ...current.byThreadKey, [step.threadKey]: restored },
      }));
      const tabId = browserTabId(restored);
      const ref = tabId && parseScopedThreadKey(step.threadKey);
      if (ref && tabId) setActivePreviewTab(ref, tabId);
    } finally {
      restoring = false;
    }
  });
  return () => {
    enabled = false;
    listeners.abort();
    stopRoute();
    stopSetting();
    stopPanel();
    stopHistory();
    browser?.stop();
  };
}
