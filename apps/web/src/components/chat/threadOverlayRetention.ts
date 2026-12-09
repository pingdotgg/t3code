import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

import { isThreadPoppedOut } from "../../threadPopoutStore";

/**
 * Chat overlays (dialogs, media previews) are opened for one thread and must not
 * outlive its view. Overlay modules register here when they load, so the route
 * listener can drop them without importing the overlays themselves. A retainer
 * drops its overlay when `shown` says no window shows the overlay's thread.
 */
const retainers: Array<(shown: (threadKey: string) => boolean) => void> = [];

export function registerThreadOverlay(retain: (shown: (threadKey: string) => boolean) => void) {
  retainers.push(retain);
}

/**
 * Drops every overlay opened for a thread that is not on screen: `threadKey` is the main
 * window's thread, and a thread in its own window stays on screen whatever the route does.
 */
export function retainThreadOverlaysForThread(threadKey: string | null): void {
  const shown = (candidate: string) => {
    if (candidate === threadKey) return true;
    const threadRef = parseScopedThreadKey(candidate);
    return threadRef !== null && isThreadPoppedOut(threadRef);
  };
  for (const retain of retainers) retain(shown);
}
