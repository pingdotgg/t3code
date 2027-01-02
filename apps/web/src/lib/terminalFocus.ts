import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { selectIsPoppedOutForRef, usePopoutStore } from "../popout/popoutStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";

export type TerminalFocusOwner = "drawer" | "right-panel";

function isDomElement(value: unknown): value is Element {
  return (
    value !== null &&
    typeof value === "object" &&
    "nodeType" in value &&
    (value as Node).nodeType === 1
  );
}

function terminalFocusOwnerInDocument(doc: Document): TerminalFocusOwner | null {
  const activeElement = doc.activeElement;
  if (!isDomElement(activeElement) || !activeElement.isConnected) return null;
  const owner = activeElement.closest<HTMLElement>("[data-terminal-owner]")?.dataset.terminalOwner;
  return owner === "drawer" || owner === "right-panel" ? owner : null;
}

export function getTerminalFocusOwner(doc?: Document): TerminalFocusOwner | null {
  if (doc) return terminalFocusOwnerInDocument(doc);
  const childDocs = new Set<Document>();
  for (const target of focusTargets) {
    const ownerDoc = target.element?.ownerDocument;
    if (ownerDoc && ownerDoc !== document) childDocs.add(ownerDoc);
  }
  const candidates = [document, ...childDocs];
  const focusedCandidates = candidates.filter((candidate) => candidate.hasFocus());
  if (focusedCandidates.length > 0) {
    for (const candidate of focusedCandidates) {
      const owner = terminalFocusOwnerInDocument(candidate);
      if (owner) return owner;
    }
    return null;
  }
  for (const candidate of candidates) {
    const owner = terminalFocusOwnerInDocument(candidate);
    if (owner) return owner;
  }
  return null;
}

export function isTerminalFocused(doc?: Document): boolean {
  return getTerminalFocusOwner(doc) !== null;
}

export function subscribeToTerminalFocusChanges(listener: () => void): () => void {
  window.addEventListener("focusin", listener, true);
  window.addEventListener("focusout", listener, true);
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  return () => {
    window.removeEventListener("focusin", listener, true);
    window.removeEventListener("focusout", listener, true);
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
  };
}

interface TerminalFocusTarget {
  readonly threadRef: ScopedThreadRef;
  readonly terminalId: string;
  readonly element?: HTMLElement;
  /** Returns false when the target cannot take focus yet (hidden, or no operate grant). */
  readonly focus: () => boolean;
}

const focusTargets = new Set<TerminalFocusTarget>();
const lastThreadFocus = new Map<
  string,
  { sideChatId: string | undefined } | { terminalId: string }
>();
// One request at a time: the newest terminal the user asked for wins, so an
// older request never fires later and steals focus.
let pendingFocus: { readonly threadKey: string; readonly terminalId: string } | null = null;
// The thread ChatView currently shows, and the thread a navigating handler
// asked to focus a terminal in. The mark outlives `pendingFocus`: the new
// thread's viewports mount and consume the handler's request in the commit's
// layout phase, before ChatView's thread-enter effect runs.
let enteredThreadKey: string | null = null;
// Drawer visibility reruns reuse the root; a remounted chat must not inherit parked requests.
const lastEnteredThreadByRoot = new WeakMap<HTMLElement, string>();
let navigationRequestThreadKey: string | null = null;
const reentryTargets = new Set<{
  readonly threadKey: string;
  readonly doc: Document;
  readonly restore: () => void;
}>();

function isPending(threadKey: string, terminalId: string): boolean {
  return pendingFocus?.threadKey === threadKey && pendingFocus.terminalId === terminalId;
}

function focusMountedTarget(threadKey: string, terminalId: string): boolean {
  for (const target of focusTargets) {
    if (
      target.terminalId === terminalId &&
      scopedThreadKey(target.threadRef) === threadKey &&
      target.focus()
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Focuses a thread's terminal when its viewport can take focus, or once it can.
 * Opening, creating or switching to a terminal usually mounts or shows its
 * viewport after the handler returns, so the request waits for the viewport.
 */
export function focusTerminal(threadRef: ScopedThreadRef, terminalId: string): void {
  const threadKey = scopedThreadKey(threadRef);
  pendingFocus = focusMountedTarget(threadKey, terminalId) ? null : { threadKey, terminalId };
}

/**
 * Focuses the drawer terminal the store now marks active, after an open, close
 * or switch. A thread whose drawer ended up closed drops its waiting request.
 */
export function focusActiveDrawerTerminal(threadRef: ScopedThreadRef): void {
  const { terminalOpen, activeTerminalId } = selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    threadRef,
  );
  const drawerVisible =
    terminalOpen ||
    selectIsPoppedOutForRef(usePopoutStore.getState(), "terminal-drawer", threadRef);
  if (drawerVisible && activeTerminalId) focusTerminal(threadRef, activeTerminalId);
  else cancelTerminalFocus(threadRef);
}

/** Focuses the active terminal of the right panel when it shows a terminal surface. */
export function focusActivePanelTerminal(threadRef: ScopedThreadRef): void {
  const { isOpen, activeSurfaceId, surfaces } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  const panelVisible =
    isOpen || selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", threadRef);
  const surface = panelVisible
    ? surfaces.find((candidate) => candidate.id === activeSurfaceId)
    : null;
  if (surface?.kind === "terminal") focusTerminal(threadRef, surface.activeTerminalId);
}

/**
 * After a right panel surface closes, focuses the terminal surface the panel
 * fell back to. A terminal surface that was already active keeps its focus as is.
 */
export function focusPanelTerminalAfterClose(
  threadRef: ScopedThreadRef,
  previousActiveSurfaceId: string | null,
): void {
  const { activeSurfaceId } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  if (activeSurfaceId !== previousActiveSurfaceId) focusActivePanelTerminal(threadRef);
}

/**
 * Focuses a terminal from a handler that may also navigate to its thread (a
 * sidebar terminal reveal). When it does, that thread's entry keeps this request
 * instead of focusing the drawer.
 */
export function focusTerminalOnNavigation(threadRef: ScopedThreadRef, terminalId: string): void {
  const threadKey = scopedThreadKey(threadRef);
  navigationRequestThreadKey = threadKey === enteredThreadKey ? null : threadKey;
  focusTerminal(threadRef, terminalId);
}

/** Restores composer or terminal focus; explicit terminal navigation takes precedence. */
export function restoreFocusOnThreadEnter(
  threadRef: ScopedThreadRef,
  content: { readonly root: HTMLElement; readonly focusComposer: (sideChatId?: string) => void },
): () => void {
  const threadKey = scopedThreadKey(threadRef);
  const requestedByHandler =
    navigationRequestThreadKey === threadKey ||
    (lastEnteredThreadByRoot.get(content.root) === threadKey &&
      pendingFocus?.threadKey === threadKey);
  if (!requestedByHandler) pendingFocus = null;
  lastEnteredThreadByRoot.set(content.root, threadKey);
  navigationRequestThreadKey = null;
  enteredThreadKey = threadKey;
  const isTerminalElement = (element: Element) =>
    element.closest("[data-terminal-owner]") !== null ||
    Array.from(focusTargets).some((target) => target.element?.contains(element));
  const activePanelSurface = () => {
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    return panel.isOpen
      ? panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId)
      : undefined;
  };
  const isActiveSideChat = (sideChatId: string | undefined) => {
    const surface = activePanelSurface();
    return (
      surface?.kind === "thread" &&
      surface.threadId === sideChatId &&
      !selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", threadRef)
    );
  };
  const remember = () => {
    const element = content.root.ownerDocument.activeElement;
    if (!element) return;
    const terminal = Array.from(focusTargets).find((target) => target.element?.contains(element));
    if (terminal) {
      if (scopedThreadKey(terminal.threadRef) === threadKey)
        lastThreadFocus.set(threadKey, { terminalId: terminal.terminalId });
    } else if (element.closest('[data-workspace-area="composer"]')) {
      const sideChatId =
        element.closest<HTMLElement>("[data-side-chat-pane]")?.dataset.sideChatPane;
      // Narrow windows draw the panel in a sheet outside the root.
      if (content.root.contains(element) || isActiveSideChat(sideChatId))
        lastThreadFocus.set(threadKey, { sideChatId });
    }
  };
  const onFocusIn = () => {
    remember();
    if (pendingFocus?.threadKey !== threadKey) return;
    const element = content.root.ownerDocument.activeElement;
    if (
      element &&
      content.root.contains(element) &&
      element.closest('[data-workspace-area="composer"]')
    ) {
      pendingFocus = null;
    }
  };
  const onPointerDown = (event: Event) => {
    if (pendingFocus?.threadKey !== threadKey) return;
    if (!isDomElement(event.target)) return;
    if (!isTerminalElement(event.target)) pendingFocus = null;
  };
  const onKeyDown = (event: Event) => {
    if (pendingFocus?.threadKey !== threadKey) return;
    if (!isDomElement(event.target)) return;
    const key = "key" in event && typeof event.key === "string" ? event.key : "";
    if (key === "Shift" || key === "Control" || key === "Alt" || key === "Meta") return;
    if (
      (key === "Tab" && !isTerminalElement(event.target)) ||
      (content.root.contains(event.target) &&
        event.target.closest('[data-workspace-area="composer"]'))
    ) {
      pendingFocus = null;
    }
  };
  content.root.ownerDocument.addEventListener("focusin", onFocusIn);
  content.root.ownerDocument.addEventListener("pointerdown", onPointerDown, true);
  content.root.ownerDocument.addEventListener("keydown", onKeyDown, true);
  const restore = () => {
    const previous = lastThreadFocus.get(threadKey);
    const popoutState = usePopoutStore.getState();
    const drawerPoppedOut = selectIsPoppedOutForRef(popoutState, "terminal-drawer", threadRef);
    const rightPanelPoppedOut = selectIsPoppedOutForRef(popoutState, "right-panel", threadRef);
    const drawer = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    );
    const activeSurface = rightPanelPoppedOut ? undefined : activePanelSurface();
    if (previous && "sideChatId" in previous) {
      content.focusComposer(
        isActiveSideChat(previous.sideChatId) ? previous.sideChatId : undefined,
      );
    } else if (
      previous &&
      ((!drawerPoppedOut &&
        drawer.terminalOpen &&
        drawer.terminalGroups
          .find((group) => group.id === drawer.activeTerminalGroupId)
          ?.terminalIds.includes(previous.terminalId)) ||
        (activeSurface?.kind === "terminal" &&
          activeSurface.terminalIds.includes(previous.terminalId)))
    ) {
      focusTerminal(threadRef, previous.terminalId);
    } else if (!drawerPoppedOut && drawer.terminalOpen && drawer.activeTerminalId) {
      focusTerminal(threadRef, drawer.activeTerminalId);
    } else content.focusComposer();
  };
  if (requestedByHandler) remember();
  else restore();
  const reentry = { threadKey, doc: content.root.ownerDocument, restore };
  reentryTargets.add(reentry);
  return () => {
    reentryTargets.delete(reentry);
    content.root.ownerDocument.removeEventListener("focusin", onFocusIn);
    content.root.ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
    content.root.ownerDocument.removeEventListener("keydown", onKeyDown, true);
    // A handler navigating elsewhere marks its target before this cleanup runs.
    if (enteredThreadKey === threadKey) enteredThreadKey = null;
  };
}

/**
 * Navigating to the thread a window already shows changes no route state, so
 * thread entry never reruns; this restores its focus as entry would have.
 */
export function restoreFocusOnThreadReenter(threadRef: ScopedThreadRef, doc: Document): void {
  const threadKey = scopedThreadKey(threadRef);
  for (const target of reentryTargets) {
    if (target.threadKey !== threadKey || target.doc !== doc) continue;
    cancelTerminalFocus(threadRef);
    target.restore();
  }
}

function cancelTerminalFocus(threadRef: ScopedThreadRef): void {
  if (pendingFocus?.threadKey === scopedThreadKey(threadRef)) pendingFocus = null;
}

/**
 * Retries a waiting request once a mounted viewport can take it: when it is
 * shown (a viewport kept mounted while hidden has `display: none`) or when the
 * operate grant arrives. Neither ever invents a request.
 */
export function consumePendingTerminalFocus(threadRef: ScopedThreadRef, terminalId: string): void {
  const threadKey = scopedThreadKey(threadRef);
  if (isPending(threadKey, terminalId) && focusMountedTarget(threadKey, terminalId)) {
    pendingFocus = null;
  }
}

export function registerTerminalFocusTarget(target: TerminalFocusTarget): () => void {
  focusTargets.add(target);
  if (isPending(scopedThreadKey(target.threadRef), target.terminalId) && target.focus()) {
    pendingFocus = null;
  }
  return () => {
    focusTargets.delete(target);
  };
}

/**
 * A viewport's `focus` for its target. Focus lands on the mount until the
 * surface exists, and the surface takes it over from there.
 */
export function focusTerminalViewport(input: {
  readonly mount: HTMLElement;
  readonly surface: { focus(): void } | null;
  readonly canOperate: boolean;
  readonly visible: boolean;
}): boolean {
  // A hidden drawer is clipped, not display:none: the mount would take focus
  // while the surface refuses it, and the request would be spent on a wrapper
  // that ignores typing.
  if (!input.canOperate || !input.visible) return false;
  input.mount.focus({ preventScroll: true });
  input.surface?.focus();
  return input.mount.contains(input.mount.ownerDocument.activeElement);
}
