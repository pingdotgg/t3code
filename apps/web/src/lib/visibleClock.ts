import type { ClockStore } from "@t3tools/client-runtime/clock";

const cache = new WeakMap<ClockStore<unknown>, WeakMap<Window, ClockStore<unknown>>>();

// Desktop keeps this page unthrottled while a thread pop-out is open, and an unthrottled
// page reads as visible even when its window is minimized or hidden.
let desktopWindowHidden = false;
const desktopWindowHiddenListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  const onHiddenChange = window.desktopBridge?.onWindowHiddenStateChange;
  if (typeof onHiddenChange === "function") {
    onHiddenChange((hidden) => {
      desktopWindowHidden = hidden;
      for (const listener of desktopWindowHiddenListeners) listener();
    });
  }
}

/**
 * `clock`, subscribed only while `view`'s document is visible. Browsers only
 * throttle hidden timers, so without this a minimized window or background
 * tab keeps the shared tick armed. A return to view notifies with the current time.
 */
export function visibleClock<A>(clock: ClockStore<A>, view: Window): ClockStore<A> {
  let byWindow = cache.get(clock);
  if (byWindow === undefined) {
    byWindow = new WeakMap();
    cache.set(clock, byWindow);
  }
  const existing = byWindow.get(view);
  if (existing !== undefined) return existing as ClockStore<A>;

  const store: ClockStore<A> = {
    getSnapshot: clock.getSnapshot,
    subscribe: (listener) => {
      const visible = () =>
        view.document.visibilityState === "visible" &&
        !(desktopWindowHidden && typeof window !== "undefined" && view === window);
      let stop = visible() ? clock.subscribe(listener) : undefined;
      const sync = () => {
        if (visible() && stop === undefined) {
          stop = clock.subscribe(listener);
          listener();
        } else if (!visible() && stop !== undefined) {
          stop();
          stop = undefined;
        }
      };
      view.document.addEventListener("visibilitychange", sync);
      desktopWindowHiddenListeners.add(sync);
      return () => {
        view.document.removeEventListener("visibilitychange", sync);
        desktopWindowHiddenListeners.delete(sync);
        stop?.();
      };
    },
  };
  byWindow.set(view, store as ClockStore<unknown>);
  return store;
}
