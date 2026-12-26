import type { ClockStore } from "@t3tools/client-runtime/clock";

import {
  addDocumentVisibilityListener,
  isDocumentVisible,
  removeDocumentVisibilityListener,
} from "./documentVisibility";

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
      const visible = () => isDocumentVisible(view.document);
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
      addDocumentVisibilityListener(view.document, sync);
      return () => {
        removeDocumentVisibilityListener(view.document, sync);
        stop?.();
      };
    },
  };
  byWindow.set(view, store as ClockStore<unknown>);
  return store;
}
