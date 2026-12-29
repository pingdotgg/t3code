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
    listeners.add(listener);
    return () => {
      view.document.removeEventListener("visibilitychange", listener);
      listeners.delete(listener);
    };
  };

export const subscribeWindowInView = subscribeVisibility(windowListeners);
export const subscribePageInView = subscribeVisibility(pageListeners);

/** Fires each time the main window's page comes back into view. */
export function subscribePageReturn(listener: () => void): () => void {
  return subscribePageInView(() => {
    if (isPageInView(window)) listener();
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
  const unsubscribe = subscribePageReturn(listener);
  window.addEventListener("focus", listener);
  return () => {
    window.removeEventListener("focus", listener);
    unsubscribe();
  };
}

export const RECENT_INTERACTION_WINDOW_MS = 120_000;

function trackInteraction(view: Window) {
  const listeners = new Set<() => void>();
  let lastInput = Date.now();
  const checkIdle = () => {
    const remaining = lastInput + RECENT_INTERACTION_WINDOW_MS - Date.now();
    if (remaining > 0) {
      timer = setTimeout(checkIdle, remaining);
      return;
    }
    timer = undefined;
    for (const listener of listeners) listener();
  };
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    checkIdle,
    RECENT_INTERACTION_WINDOW_MS,
  );
  const recordInput = (event: Event) => {
    lastInput = Date.now();
    if (timer !== undefined && event.type !== "focus") return;
    clearTimeout(timer);
    timer = setTimeout(checkIdle, RECENT_INTERACTION_WINDOW_MS);
    for (const listener of listeners) listener();
  };
  const events = ["focus", "pointermove", "pointerdown", "keydown", "wheel", "touchstart"];
  for (const event of events) view.addEventListener(event, recordInput, { passive: true });
  return {
    listeners,
    recent: () => timer !== undefined,
    stop: () => {
      clearTimeout(timer);
      for (const event of events) view.removeEventListener(event, recordInput);
    },
  };
}

const interactions = new WeakMap<Window, ReturnType<typeof trackInteraction>>();

export function recentlyInteracted(view: Window): boolean {
  return interactions.get(view)?.recent() ?? true;
}

export function subscribeRecentInteraction(view: Window, listener: () => void): () => void {
  const state = interactions.get(view) ?? trackInteraction(view);
  interactions.set(view, state);
  state.listeners.add(listener);
  return () => {
    if (!state.listeners.delete(listener) || state.listeners.size > 0) return;
    state.stop();
    interactions.delete(view);
  };
}
