import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopBridge } from "@t3tools/contracts/ipc";

import { composerTargetKey, type DraftId, useComposerDraftStore } from "../composerDraftStore";

interface SnapShotComposer {
  readonly target: DraftId | ScopedThreadRef;
  /** The pane around a side chat or subagent shown beside another thread. */
  readonly pane: HTMLElement | null;
  readonly focus: () => void;
}

const snapShotComposers = new Set<SnapShotComposer>();

export function registerSnapShotComposer(composer: SnapShotComposer): () => void {
  snapShotComposers.add(composer);
  return () => {
    snapShotComposers.delete(composer);
  };
}

/** The side chat in the main window that has focus, or that is maximized over the main chat. */
export function focusedSideChatTarget(): ScopedThreadRef | null {
  const sideChats = [...snapShotComposers].flatMap(({ target, pane }) =>
    pane !== null && typeof target !== "string" ? [{ target, pane }] : [],
  );
  const focused = sideChats.find(({ pane }) => pane.contains(document.activeElement));
  if (focused) return focused.target;
  if (!document.querySelector('[data-chat-column-maximized-away="true"]')) return null;
  // Panel tabs stay mounted behind the one shown.
  return sideChats.find(({ pane }) => !pane.closest("[hidden], [inert]"))?.target ?? null;
}

export function isSnapShotComposerMounted(threadRef: ScopedThreadRef): boolean {
  const key = scopedThreadKey(threadRef);
  return [...snapShotComposers].some(({ target }) => composerTargetKey(target) === key);
}

/** A draft and the thread it became are one conversation; its view can still be registered as either. */
function conversationKey(target: DraftId | ScopedThreadRef): string {
  const promotedTo =
    typeof target === "string"
      ? useComposerDraftStore.getState().getDraftSession(target)?.promotedTo
      : null;
  return composerTargetKey(promotedTo ?? target);
}

export function focusSnapShotComposer(target: DraftId | ScopedThreadRef): void {
  const key = conversationKey(target);
  for (const composer of snapShotComposers) {
    if (conversationKey(composer.target) === key) {
      composer.focus();
      return;
    }
  }
}

/** Where each undelivered capture is going, by capture id. The draft there does not show it yet. */
const snapShotDestinations = new Map<string, string>();

export function setSnapShotDestination(id: string, target: DraftId | ScopedThreadRef): void {
  snapShotDestinations.set(id, composerTargetKey(target));
}

export function clearSnapShotDestination(id: string): void {
  snapShotDestinations.delete(id);
}

export function hasIncomingSnapShot(threadRef: ScopedThreadRef): boolean {
  return [...snapShotDestinations.values()].includes(scopedThreadKey(threadRef));
}

export function getDesktopSnapShotBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}
