import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { use } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { isThreadPoppedOut } from "../../threadPopoutStore";
import { HiddenThreadContext } from "./backgroundThread";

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

// A dialog portal lives outside its inert chat. Its last atom snapshot can
// still be open when the route resolves after the chat has paused.
export function useChatOverlay<T extends { readonly threadKey: string }>(
  atom: Atom.Atom<T | null>,
  threadKey: string | null,
) {
  const entry = useAtomValue(atom);
  return !use(HiddenThreadContext) && entry?.threadKey === threadKey ? entry : null;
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
