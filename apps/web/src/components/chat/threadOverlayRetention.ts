import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

import { isThreadPoppedOut } from "../../threadPopoutStore";

/**
 * Chat overlays (dialogs, media previews) are opened for one thread and must not
 * outlive its view. Overlay modules register here when they load, so the route
 * listener can drop them without importing the overlays themselves. A retainer
 * drops its overlay when `shown` says no window shows the overlay's thread.
 */
type Retainer = (shown: (threadKey: string) => boolean) => void;
const retainers: Retainer[] = [];
const chatRetainers: Retainer[] = [];

export function registerThreadOverlay(retain: Retainer) {
  retainers.push(retain);
}

/** Overlays hosted by ChatView close with it even if the main route still names the thread.
 * Root dialogs have their own window and cancel through DialogWindow. */
export function registerChatOverlay(retain: Retainer) {
  registerThreadOverlay(retain);
  chatRetainers.push(retain);
}

export function dismissChatOverlays(threadKey: string) {
  for (const retain of chatRetainers) retain((key) => key !== threadKey);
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
