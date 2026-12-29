import { type ThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";

export interface DocumentActivity {
  readonly visible: boolean;
  readonly focused: boolean;
}

const ALWAYS_ACTIVE: DocumentActivity = { visible: true, focused: true };

interface ActivityState {
  readonly listeners: Set<() => void>;
  snapshot: DocumentActivity;
  readonly handleEvent: () => void;
  stopWatchingView?: () => void;
}

// One entry per window: a thread pop-out is its own window with its own focus.
const states = new WeakMap<Window, ActivityState>();

function readActivity(view: Window, previous: DocumentActivity): DocumentActivity {
  const visible = isPageInView(view);
  const focused = view.document.hasFocus();
  return previous.visible === visible && previous.focused === focused
    ? previous
    : { visible, focused };
}

function activityState(view: Window): ActivityState {
  const existing = states.get(view);
  if (existing) return existing;
  const state: ActivityState = {
    listeners: new Set(),
    snapshot: ALWAYS_ACTIVE,
    handleEvent: () => {
      const next = readActivity(view, state.snapshot);
      if (next === state.snapshot) return;
      state.snapshot = next;
      for (const listener of state.listeners) listener();
    },
  };
  states.set(view, state);
  return state;
}

/** Whether the user is looking at `view`: its page is in view and the window has focus. */
export function getDocumentActivity(view?: Window): DocumentActivity {
  if (typeof document === "undefined") return ALWAYS_ACTIVE;
  const target = view ?? window;
  const state = activityState(target);
  // Without listeners the cached snapshot is not kept current.
  if (state.listeners.size === 0) state.snapshot = readActivity(target, state.snapshot);
  return state.snapshot;
}

/** One visibility/focus/blur listener set per window, shared by every subscriber. */
export function subscribeDocumentActivity(listener: () => void, view?: Window): () => void {
  if (typeof document === "undefined") return () => {};
  const target = view ?? window;
  const state = activityState(target);
  if (state.listeners.size === 0) {
    state.snapshot = readActivity(target, state.snapshot);
    state.stopWatchingView = subscribePageInView(state.handleEvent, target);
    target.addEventListener("focus", state.handleEvent);
    target.addEventListener("blur", state.handleEvent);
  }
  state.listeners.add(listener);
  return () => {
    if (!state.listeners.delete(listener) || state.listeners.size > 0) return;
    state.stopWatchingView?.();
    target.removeEventListener("focus", state.handleEvent);
    target.removeEventListener("blur", state.handleEvent);
  };
}

// Desktop keeps the main page unthrottled while a thread pop-out is open or an agent captures a
// browser tab, and an unthrottled page reads as visible even when its window is out of view.
let desktopWindowHidden = false;
// Set only when the page itself read hidden as desktop said so: what turns it visible next is a
// capture. A pop-out's page already reads visible then, and someone may be looking at the pop-out.
let pageWasHidden = false;
const windowListeners = new Set<() => void>();
const pageListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  const onHiddenChange = window.desktopBridge?.onWindowHiddenStateChange;
  if (typeof onHiddenChange === "function") {
    const setHidden = (hidden: boolean) => {
      if (hidden === desktopWindowHidden) return;
      desktopWindowHidden = hidden;
      const pageReturned = pageWasHidden;
      pageWasHidden = hidden && window.document.visibilityState === "hidden";
      for (const listener of windowListeners) listener();
      if (pageReturned) for (const listener of pageListeners) listener();
    };
    onHiddenChange(setHidden);
    // Desktop does not report the return of a window that was only covered on Windows.
    window.addEventListener("focus", () => setHidden(false));
    // A page that reads hidden is throttled again and sees its own return.
    window.document.addEventListener("visibilitychange", () => {
      if (window.document.visibilityState !== "hidden") return;
      desktopWindowHidden = false;
      pageWasHidden = false;
    });
  }
}

const isMainWindow = (view: Window) => typeof window !== "undefined" && view === window;

/** Whether `view` itself can be seen. The main window's page also draws the thread pop-outs. */
export function isWindowInView(view: Window): boolean {
  return (
    view.document.visibilityState === "visible" && !(desktopWindowHidden && isMainWindow(view))
  );
}

/** Whether `view`'s page is in use: its visibility, except when only a capture turned it visible. */
export function isPageInView(view: Window): boolean {
  return view.document.visibilityState === "visible" && !(pageWasHidden && isMainWindow(view));
}

const subscribeVisibility =
  (listeners: Set<() => void>) =>
  (listener: () => void, view: Window): (() => void) => {
    view.document.addEventListener("visibilitychange", listener);
    // Desktop hidden state applies only to the main window, so pop-outs must not hear it.
    const trackDesktopState = isMainWindow(view);
    if (trackDesktopState) listeners.add(listener);
    return () => {
      view.document.removeEventListener("visibilitychange", listener);
      if (trackDesktopState) listeners.delete(listener);
    };
  };

export const subscribeWindowInView = subscribeVisibility(windowListeners);
export const subscribePageInView = subscribeVisibility(pageListeners);

const hasWindowDocument = () => typeof window !== "undefined" && window.document !== undefined;

const isWatchablePopoutWindow = (view: Window | undefined): view is Window =>
  view !== undefined &&
  !isMainWindow(view) &&
  !view.closed &&
  typeof view.addEventListener === "function" &&
  typeof view.document?.addEventListener === "function";

const pageReturnListeners = new Set<() => void>();
const windowFocusListeners = new Set<(view: Window) => void>();
const watchedPopouts = new Map<Window, () => void>();
let stopWatchingReturns: (() => void) | null = null;
let appInView = false;

function isAppInView(mainWindow: Window): boolean {
  if (watchedPopouts.size === 0) return isPageInView(mainWindow);
  if (isWindowInView(mainWindow)) return true;
  for (const view of watchedPopouts.keys()) {
    if (!view.closed && isWindowInView(view)) return true;
  }
  return false;
}

function notifyPageReturn(): void {
  for (const listener of Array.from(pageReturnListeners)) {
    if (pageReturnListeners.has(listener)) listener();
  }
}

function notifyWindowFocus(view: Window): void {
  for (const listener of Array.from(windowFocusListeners)) {
    if (windowFocusListeners.has(listener)) listener(view);
  }
}

function syncAppInView(mainWindow: Window): void {
  const next = isAppInView(mainWindow);
  const returned = !appInView && next;
  appInView = next;
  if (returned) notifyPageReturn();
}

function watchPopoutWindow(view: Window, mainWindow: Window): () => void {
  const onVisibilityChange = () => syncAppInView(mainWindow);
  const onFocus = () => {
    if (!view.closed) notifyWindowFocus(view);
  };
  view.document.addEventListener("visibilitychange", onVisibilityChange);
  view.addEventListener("focus", onFocus);
  return () => {
    view.document.removeEventListener("visibilitychange", onVisibilityChange);
    view.removeEventListener("focus", onFocus);
  };
}

function syncPopoutWindows(popouts: ReadonlyArray<ThreadPopout>, mainWindow: Window): boolean {
  const activeViews = new Set<Window>();
  for (const popout of popouts) {
    if (isWatchablePopoutWindow(popout.window)) activeViews.add(popout.window);
  }
  let changed = false;
  for (const [view, stop] of watchedPopouts) {
    if (activeViews.has(view)) continue;
    watchedPopouts.delete(view);
    stop();
    changed = true;
  }
  for (const view of activeViews) {
    if (watchedPopouts.has(view)) continue;
    watchedPopouts.set(view, watchPopoutWindow(view, mainWindow));
    changed = true;
  }
  return changed;
}

function ensureWatchingReturns(): void {
  if (stopWatchingReturns !== null) return;
  const mainWindow = window;
  const onMainFocus = () => notifyWindowFocus(mainWindow);
  const stopMainView = subscribeWindowInView(() => syncAppInView(mainWindow), mainWindow);
  mainWindow.addEventListener("focus", onMainFocus);
  syncPopoutWindows(useThreadPopoutStore.getState().popouts, mainWindow);
  appInView = isAppInView(mainWindow);
  const stopStore = useThreadPopoutStore.subscribe((next, previous) => {
    if (next.popouts === previous.popouts) return;
    if (!syncPopoutWindows(next.popouts, mainWindow)) return;
    appInView = watchedPopouts.size === 0 ? isWindowInView(mainWindow) : isAppInView(mainWindow);
  });
  stopWatchingReturns = () => {
    stopStore();
    for (const stop of watchedPopouts.values()) stop();
    watchedPopouts.clear();
    mainWindow.removeEventListener("focus", onMainFocus);
    stopMainView();
    appInView = false;
  };
}

function stopWatchingReturnsIfIdle(): void {
  if (pageReturnListeners.size > 0 || windowFocusListeners.size > 0) return;
  stopWatchingReturns?.();
  stopWatchingReturns = null;
}

/** Fires when the app returns to view after neither the main window nor any open pop-out was in view. */
export function subscribePageReturn(listener: () => void): () => void {
  if (!hasWindowDocument()) return () => {};
  const entry = () => listener();
  pageReturnListeners.add(entry);
  ensureWatchingReturns();
  return () => {
    if (!pageReturnListeners.delete(entry)) return;
    stopWatchingReturnsIfIdle();
  };
}

/** Fires each time the main window or an open thread pop-out receives focus. */
export function subscribeWindowFocus(listener: (view: Window) => void): () => void {
  if (!hasWindowDocument()) return () => {};
  const entry = (view: Window) => listener(view);
  windowFocusListeners.add(entry);
  ensureWatchingReturns();
  return () => {
    if (!windowFocusListeners.delete(entry)) return;
    stopWatchingReturnsIfIdle();
  };
}

/**
 * Fires on every window focus and every app return to view across the main window
 * and open thread pop-outs. Unlike `subscribeDocumentActivity` it does not wait for
 * the cached activity to flip: focus coming back from an iframe, or an alt-tab
 * whose blur was missed, still counts as a return.
 */
export function subscribeDocumentReturn(listener: () => void): () => void {
  if (!hasWindowDocument()) return () => {};
  const unsubscribePage = subscribePageReturn(listener);
  const unsubscribeFocus = subscribeWindowFocus(() => listener());
  return () => {
    unsubscribeFocus();
    unsubscribePage();
  };
}
