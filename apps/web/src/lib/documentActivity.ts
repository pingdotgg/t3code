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
  const visible = isWindowInView(view);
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

/** Whether the user is looking at `view`: the window is in view and has focus. */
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
    state.stopWatchingView = subscribeWindowInView(state.handleEvent, target);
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
const desktopWindowHiddenListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  const onHiddenChange = window.desktopBridge?.onWindowHiddenStateChange;
  if (typeof onHiddenChange === "function") {
    onHiddenChange((hidden) => {
      if (hidden === desktopWindowHidden) return;
      desktopWindowHidden = hidden;
      for (const listener of desktopWindowHiddenListeners) listener();
    });
    // A page that reads hidden is throttled again and sees its own return, which desktop does
    // not report for a covered window on Windows.
    window.document.addEventListener("visibilitychange", () => {
      if (window.document.visibilityState === "hidden") desktopWindowHidden = false;
    });
  }
}

export function isWindowInView(view: Window): boolean {
  return (
    view.document.visibilityState === "visible" &&
    !(desktopWindowHidden && typeof window !== "undefined" && view === window)
  );
}

export function subscribeWindowInView(listener: () => void, view: Window): () => void {
  view.document.addEventListener("visibilitychange", listener);
  desktopWindowHiddenListeners.add(listener);
  return () => {
    view.document.removeEventListener("visibilitychange", listener);
    desktopWindowHiddenListeners.delete(listener);
  };
}

/** Fires each time the main window comes back into view. */
export function subscribeWindowReturn(listener: () => void): () => void {
  let inView = isWindowInView(window);
  return subscribeWindowInView(() => {
    const wasInView = inView;
    inView = isWindowInView(window);
    if (inView && !wasInView) listener();
  }, window);
}

/**
 * Fires on every window focus and every return to view. Unlike
 * `subscribeDocumentActivity` it does not wait for the cached activity to flip:
 * focus coming back from an iframe, or an alt-tab whose blur was missed, still
 * counts as a return.
 */
export function subscribeDocumentReturn(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const unsubscribe = subscribeWindowReturn(listener);
  window.addEventListener("focus", listener);
  return () => {
    window.removeEventListener("focus", listener);
    unsubscribe();
  };
}
