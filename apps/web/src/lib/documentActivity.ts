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
  window.addEventListener("focus", listener);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    window.removeEventListener("focus", listener);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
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
