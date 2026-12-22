export interface DocumentActivity {
  readonly visible: boolean;
  readonly focused: boolean;
}

const ALWAYS_ACTIVE: DocumentActivity = { visible: true, focused: true };

interface ActivityState {
  readonly listeners: Set<() => void>;
  snapshot: DocumentActivity;
  readonly handleEvent: () => void;
}

// One entry per window: a thread pop-out is its own window with its own focus.
const states = new WeakMap<Window, ActivityState>();

function readActivity(view: Window, previous: DocumentActivity): DocumentActivity {
  const visible = view.document.visibilityState === "visible";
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

/** Whether the user is looking at `view`: the tab is visible and the window has focus. */
export function getDocumentActivity(view?: Window): DocumentActivity {
  if (typeof document === "undefined") return ALWAYS_ACTIVE;
  const target = view ?? window;
  const state = activityState(target);
  // Without listeners the cached snapshot is not kept current.
  if (state.listeners.size === 0) state.snapshot = readActivity(target, state.snapshot);
  return state.snapshot;
}

/** One visibilitychange/focus/blur listener set per window, shared by every subscriber. */
export function subscribeDocumentActivity(listener: () => void, view?: Window): () => void {
  if (typeof document === "undefined") return () => {};
  const target = view ?? window;
  const state = activityState(target);
  if (state.listeners.size === 0) {
    state.snapshot = readActivity(target, state.snapshot);
    target.document.addEventListener("visibilitychange", state.handleEvent);
    target.addEventListener("focus", state.handleEvent);
    target.addEventListener("blur", state.handleEvent);
  }
  state.listeners.add(listener);
  return () => {
    if (!state.listeners.delete(listener) || state.listeners.size > 0) return;
    target.document.removeEventListener("visibilitychange", state.handleEvent);
    target.removeEventListener("focus", state.handleEvent);
    target.removeEventListener("blur", state.handleEvent);
  };
}

// The windows this page draws besides its own: its thread pop-outs.
const popoutWindows = new Set<Window>();
type WatchWindow = (view: Window) => () => void;
const windowWatches = new Map<WatchWindow, Map<Window, () => void>>();

/** Counts `view` as part of the app, so working in it is not being away. */
export function addAppWindow(view: Window): () => void {
  popoutWindows.add(view);
  for (const [watch, stops] of windowWatches) stops.set(view, watch(view));
  return () => {
    popoutWindows.delete(view);
    for (const stops of windowWatches.values()) {
      stops.get(view)?.();
      stops.delete(view);
    }
  };
}

/** Runs `watch` on this page's window and on every pop-out, now and as they open. */
export function watchAppWindows(watch: WatchWindow): () => void {
  const stops = new Map([window, ...popoutWindows].map((view) => [view, watch(view)] as const));
  windowWatches.set(watch, stops);
  return () => {
    windowWatches.delete(watch);
    for (const stop of stops.values()) stop();
  };
}

/** Whether any of the app's windows has the keyboard. */
export function isAppFocused(): boolean {
  return document.hasFocus() || [...popoutWindows].some((view) => view.document.hasFocus());
}

/**
 * Fires on every window focus and every switch to a visible tab. Unlike
 * `subscribeDocumentActivity` it does not wait for the cached activity to flip:
 * focus coming back from an iframe, or an alt-tab whose blur was missed, still
 * counts as a return.
 */
export function subscribeDocumentReturn(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") listener();
  };
  const stopWatchingFocus = watchAppWindows((view) => {
    view.addEventListener("focus", listener);
    return () => view.removeEventListener("focus", listener);
  });
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    stopWatchingFocus();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}
