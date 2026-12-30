import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";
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

export const retainChatOverlays: Retainer = (shown) => {
  for (const retain of chatRetainers) retain(shown);
};

export function dismissChatOverlays(threadKey: string) {
  retainChatOverlays((key) => key !== threadKey);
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
  type Request = {
    readonly id: number;
    readonly threadRef: ScopedThreadRef;
    readonly retainedThreadRef?: ScopedThreadRef;
  };
  const atom = Atom.make<Request | null>(null).pipe(Atom.keepAlive, Atom.withLabel(label));
  let id = 0;
  let heldId: number | null = null;
  let lastShown: ((threadKey: string) => boolean) | null = null;
  const isRetained = (request: Request, shown: (threadKey: string) => boolean) =>
    shown(scopedThreadKey(request.threadRef)) ||
    (request.retainedThreadRef !== undefined && shown(scopedThreadKey(request.retainedThreadRef)));
  function open(threadRef: ScopedThreadRef) {
    heldId = null;
    appAtomRegistry.set(atom, { id: ++id, threadRef });
  }
  function close(request: Request) {
    if (appAtomRegistry.get(atom)?.id === request.id) {
      heldId = null;
      appAtomRegistry.set(atom, null);
    }
  }
  function hold(request: Request, active: boolean) {
    const current = appAtomRegistry.get(atom);
    if (current?.id !== request.id) return;
    heldId = active ? request.id : null;
    // The sidebar opens the dialog for a thread that is not on screen, so only navigation from
    // here on counts.
    if (active) lastShown = null;
    if (!active && lastShown && !isRetained(current, lastShown)) close(current);
  }
  function retain(request: Request, retainedThreadRef: ScopedThreadRef) {
    const current = appAtomRegistry.get(atom);
    if (current?.id === request.id) {
      appAtomRegistry.set(atom, { ...current, retainedThreadRef });
    }
  }
  registerThreadOverlay((shown) => {
    lastShown = shown;
    const request = appAtomRegistry.get(atom);
    if (request && request.id !== heldId && !isRetained(request, shown)) close(request);
  });
  return { atom, open, close, hold, retain };
}
