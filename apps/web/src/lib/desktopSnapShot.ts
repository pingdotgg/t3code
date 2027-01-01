import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DesktopBridge } from "@t3tools/contracts/ipc";

import type { DraftId } from "../composerDraftStore";
import { threadPopoutWindow } from "../threadPopoutStore";
import { isElementOfAnyWindow } from "./ownerWindow";

type SnapShotFocusTarget = DraftId | ScopedThreadRef;

export interface SnapShotComposerTarget {
  readonly view: Window;
  readonly embedded: boolean;
  readonly threadRef: ScopedThreadRef | null;
  readonly container: HTMLElement | null;
  readonly matchesTarget: (targetKey: string) => boolean;
  readonly focus: () => void;
}

const snapShotComposerTargets = new Set<SnapShotComposerTarget>();

function snapShotTargetKey(target: SnapShotFocusTarget): string {
  return typeof target === "string" ? target.trim() : scopedThreadKey(target);
}

function isEmbeddedContainerVisible(container: HTMLElement, doc: Document): boolean {
  return (
    container.ownerDocument === doc &&
    container.isConnected &&
    container.closest('[hidden], [inert], [aria-hidden="true"]') === null
  );
}

export function registerSnapShotComposerTarget(entry: SnapShotComposerTarget): () => void {
  snapShotComposerTargets.add(entry);
  return () => {
    snapShotComposerTargets.delete(entry);
  };
}

export function focusedEmbeddedSnapShotTarget(
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
): ScopedThreadRef | null {
  if (!doc || snapShotComposerTargets.size === 0) return null;
  const active = doc.activeElement;
  if (isElementOfAnyWindow(active)) {
    for (const entry of snapShotComposerTargets) {
      if (
        entry.embedded &&
        entry.threadRef !== null &&
        entry.container !== null &&
        isEmbeddedContainerVisible(entry.container, doc) &&
        entry.container.contains(active)
      ) {
        return entry.threadRef;
      }
    }
  }
  if (doc.querySelector('[data-chat-column-maximized-away="true"]') !== null) {
    for (const entry of snapShotComposerTargets) {
      if (
        entry.embedded &&
        entry.threadRef !== null &&
        entry.container !== null &&
        isEmbeddedContainerVisible(entry.container, doc)
      ) {
        return entry.threadRef;
      }
    }
  }
  return null;
}

export function isEmbeddedSnapShotTargetMounted(ref: ScopedThreadRef): boolean {
  const key = scopedThreadKey(ref);
  for (const entry of snapShotComposerTargets) {
    if (entry.embedded && entry.threadRef !== null && scopedThreadKey(entry.threadRef) === key) {
      return true;
    }
  }
  return false;
}

export function dispatchSnapShotComposerFocus(target: SnapShotFocusTarget): void {
  if (typeof window === "undefined") return;
  const key = snapShotTargetKey(target);
  const popoutWindow = typeof target !== "string" ? (threadPopoutWindow(target) ?? null) : null;
  let fallback: SnapShotComposerTarget | null = null;
  for (const entry of snapShotComposerTargets) {
    if (!entry.matchesTarget(key)) continue;
    if (popoutWindow === null || entry.view === popoutWindow) {
      entry.focus();
      return;
    }
    fallback ??= entry;
  }
  fallback?.focus();
}

export function getDesktopSnapShotBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}
