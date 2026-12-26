import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useAtomValue } from "@effect/atom-react";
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

/**
 * Open state for overlays the chat view hosts. It lives in atoms rather than
 * ChatView state so opening or closing one renders only its host, not the
 * whole chat chrome. Each entry carries the thread it was opened for; a host
 * shows only its own thread's entry, and leaving that thread's route drops it.
 */
type ThreadOverlayAtom<T> = Atom.Writable<{ readonly threadKey: string; readonly value: T } | null>;

export function makeThreadOverlayAtom<T>(label: string): ThreadOverlayAtom<T> {
  const atom = Atom.make<{ readonly threadKey: string; readonly value: T } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`chat:${label}`),
  );
  registerChatOverlay((shown) => {
    const entry = appAtomRegistry.get(atom);
    if (entry !== null && !shown(entry.threadKey)) closeThreadOverlay(atom);
  });
  return atom;
}

export function closeThreadOverlay<T>(atom: ThreadOverlayAtom<T>): void {
  appAtomRegistry.set(atom, null);
}

export function useThreadOverlay<T>(
  atom: ThreadOverlayAtom<T>,
  threadKey: string | null,
): T | null {
  const entry = useAtomValue(atom);
  return threadKey !== null && entry?.threadKey === threadKey ? entry.value : null;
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
