import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { isThreadPoppedOut, threadPopoutWindow } from "../../threadPopoutStore";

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

/** For an action that moves the cursor to the message box in `view`, behind any open overlay. */
export function dismissChatOverlaysIn(view: Window) {
  const staysOpen = (key: string) => {
    const threadRef = parseScopedThreadKey(key);
    if (threadRef === null) return false;
    if ((threadPopoutWindow(threadRef) ?? window) !== view) return true;
    // A link clicked in the overlay may still be looking up its file; it must not reopen this.
    useRightPanelStore.getState().markUserAction(threadRef);
    return false;
  };
  for (const retain of chatRetainers) retain(staysOpen);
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

/** Even the same thread can open the dialog again from another window. */
export function createThreadDialog(label: string) {
  type Request = { readonly id: number; readonly threadRef: ScopedThreadRef };
  const atom = Atom.make<Request | null>(null).pipe(Atom.keepAlive, Atom.withLabel(label));
  let id = 0;
  function open(threadRef: ScopedThreadRef) {
    appAtomRegistry.set(atom, { id: ++id, threadRef });
  }
  function close(request: Request) {
    if (appAtomRegistry.get(atom) === request) appAtomRegistry.set(atom, null);
  }
  registerThreadOverlay((shown) => {
    const request = appAtomRegistry.get(atom);
    if (request && !shown(scopedThreadKey(request.threadRef))) close(request);
  });
  return { atom, open, close };
}
