import { createContext, use, useSyncExternalStore } from "react";

export const PhoneWorkspaceDrawerContext = createContext<{ readonly open: () => void } | null>(
  null,
);

export function usePhoneWorkspaceDrawer() {
  return use(PhoneWorkspaceDrawerContext);
}

let swipeBlockCount = 0;
const swipeBlockListeners = new Set<() => void>();

function emitSwipeBlockChange() {
  for (const listener of swipeBlockListeners) listener();
}

export function acquirePhoneDrawerSwipeBlock(): () => void {
  swipeBlockCount += 1;
  if (swipeBlockCount === 1) emitSwipeBlockChange();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    swipeBlockCount = Math.max(0, swipeBlockCount - 1);
    if (swipeBlockCount === 0) emitSwipeBlockChange();
  };
}

export function usePhoneDrawerSwipeBlocked(): boolean {
  return useSyncExternalStore(
    (listener) => {
      swipeBlockListeners.add(listener);
      return () => swipeBlockListeners.delete(listener);
    },
    () => swipeBlockCount > 0,
    () => false,
  );
}
