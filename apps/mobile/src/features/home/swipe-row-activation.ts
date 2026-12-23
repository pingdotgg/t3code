import { createContext, use, useSyncExternalStore } from "react";

/**
 * Only rows around the viewport enable swipe gestures and render actions.
 * Dormant rows keep the same child views so waking them preserves touches.
 *
 * Rows from the launch build their gestures when they first wake, which takes tens of milliseconds
 * each on a slow phone, so the first rows wake one per `whenIdle`.
 */
export function createSwipeRowActivation(whenIdle: (run: () => void) => void = (run) => run()) {
  let activeKeys = new Set<string>();
  let wantedKeys: ReadonlyArray<string> = [];
  let firstRowsAwake = false;
  let wakeScheduled = false;
  // Turning a row's swipe gesture off ends a swipe in progress, so changes
  // wait until every finger that started on the list has lifted.
  const listTouches = new Set<string>();
  const listeners = new Set<() => void>();
  const apply = (keys: ReadonlyArray<string>) => {
    if (keys.length === activeKeys.size && keys.every((key) => activeKeys.has(key))) return;
    activeKeys = new Set(keys);
    for (const listener of listeners) listener();
  };
  const wakeNextRow = () => {
    wakeScheduled = false;
    if (listTouches.size > 0) return;
    const next = wantedKeys.find((key) => !activeKeys.has(key));
    apply(wantedKeys.filter((key) => key === next || activeKeys.has(key)));
    firstRowsAwake = wantedKeys.length > 0 && wantedKeys.every((key) => activeKeys.has(key));
    update();
  };
  const update = () => {
    if (listTouches.size > 0) return;
    if (firstRowsAwake) return apply(wantedKeys);
    if (wakeScheduled || wantedKeys.length === 0) return;
    wakeScheduled = true;
    whenIdle(wakeNextRow);
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    isActive: (key: string) => activeKeys.has(key),
    activate(keys: ReadonlyArray<string>) {
      wantedKeys = keys;
      update();
    },
    trackTouches(started: ReadonlyArray<string>, onScreen: ReadonlyArray<string>) {
      for (const id of started) listTouches.add(id);
      for (const id of listTouches) if (!onScreen.includes(id)) listTouches.delete(id);
      update();
    },
  };
}

export type SwipeRowActivation = ReturnType<typeof createSwipeRowActivation>;

export const SwipeRowActivationContext = createContext<SwipeRowActivation | null>(null);

const subscribeNever = () => () => {};

export function useSwipeRowDormant(key: string | undefined): boolean {
  const activation = use(SwipeRowActivationContext);
  return useSyncExternalStore(
    activation?.subscribe ?? subscribeNever,
    () => activation !== null && key !== undefined && !activation.isActive(key),
  );
}
