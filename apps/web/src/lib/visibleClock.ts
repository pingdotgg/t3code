import type { ClockStore } from "@t3tools/client-runtime/clock";

import { isWindowInView, subscribeWindowInView } from "./documentActivity";

const cache = new WeakMap<ClockStore<unknown>, WeakMap<Window, ClockStore<unknown>>>();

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
      const visible = () => isWindowInView(view);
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
      const unsubscribe = subscribeWindowInView(sync, view);
      return () => {
        unsubscribe();
        stop?.();
      };
    },
  };
  byWindow.set(view, store as ClockStore<unknown>);
  return store;
}
