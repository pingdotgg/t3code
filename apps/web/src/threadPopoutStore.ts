import { scopedThreadKey } from "@t2code/client-runtime/environment";
import type { AssistantCitation } from "@t2code/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import { create } from "zustand";

import { isElectron } from "./env";
import { readAppliedThemeCss, subscribeThemeCss } from "./themeCss";
import { trackPenPresses } from "./lib/pressPointer";

export interface ThreadPopout {
  readonly key: string;
  /** The window's name, which is how the desktop app finds it. */
  readonly name: string;
  readonly threadRef: ScopedThreadRef;
  readonly window: Window;
  /** Where React draws the chat. */
  readonly chat: HTMLElement;
  /** Where the chat's menus, popovers, tooltips and dialogs mount. */
  readonly popups: HTMLElement;
  readonly stopMirroringStyles: () => void;
}

/**
 * Threads shown in their own window. The window is an empty document this page draws into, so a
 * pop-out shares this page's connections, drafts and thread state instead of starting a client.
 *
 * Desktop only: a browser freezes the frames, timers and resize observers of a covered or
 * background page, which would freeze the pop-outs it draws. The desktop app keeps its page running.
 */
export const useThreadPopoutStore = create<{ readonly popouts: ReadonlyArray<ThreadPopout> }>(
  () => ({ popouts: [] }),
);

export const threadPopoutsSupported = isElectron;

// `window.open` reuses a window that has the same name, and a closing window keeps its name for a
// moment. A fresh name for each pop-out always makes a new window.
let openedPopouts = 0;

function findThreadPopout(threadRef: ScopedThreadRef): ThreadPopout | undefined {
  const key = scopedThreadKey(threadRef);
  return useThreadPopoutStore.getState().popouts.find((popout) => popout.key === key);
}

export function useThreadPopout(threadRef: ScopedThreadRef | null): ThreadPopout | undefined {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useThreadPopoutStore((state) => state.popouts.find((popout) => popout.key === key));
}

export function isThreadPoppedOut(threadRef: ScopedThreadRef): boolean {
  return findThreadPopout(threadRef) !== undefined;
}

/** Whether the user is looking at the thread in its own window. */
export function isThreadPopoutFocused(threadRef: ScopedThreadRef): boolean {
  return findThreadPopout(threadRef)?.window.document.hasFocus() ?? false;
}

/**
 * The clipboard of the window the user is working in. A document can write to the clipboard only
 * while it has focus, and a click in a pop-out leaves this page's document without it.
 */
export function focusedClipboard(): Clipboard {
  const focused = useThreadPopoutStore
    .getState()
    .popouts.find((popout) => popout.window.document.hasFocus());
  return (focused?.window.navigator ?? navigator).clipboard;
}

/**
 * Raises the thread's window, and says whether it has one. A page cannot raise an Electron window
 * by itself.
 */
export function revealThreadPopout(threadRef: ScopedThreadRef): boolean {
  const popout = findThreadPopout(threadRef);
  if (popout) void window.desktopBridge?.revealThreadPopout(popout.name);
  return popout !== undefined;
}

/** Copies this page's styles and root attributes into `child`, and keeps them current. */
function mirrorDocumentStyles(child: Document): () => void {
  const copies = new Map<Node, Node>();
  const syncHead = () => {
    const sources = document.head.querySelectorAll('style, link[rel="stylesheet"]');
    const live = new Set<Node>(sources);
    for (const [source, copy] of copies) {
      if (live.has(source)) continue;
      copy.parentNode?.removeChild(copy);
      copies.delete(source);
    }
    for (const source of sources) {
      const previous = copies.get(source);
      if (previous?.textContent === source.textContent) continue;
      const copy = child.importNode(source, true);
      if (previous) previous.parentNode?.replaceChild(copy, previous);
      else child.head.appendChild(copy);
      copies.set(source, copy);
    }
  };
  const syncRoot = () => {
    const source = document.documentElement;
    for (const name of child.documentElement.getAttributeNames()) {
      if (!source.hasAttribute(name)) child.documentElement.removeAttribute(name);
    }
    for (const name of source.getAttributeNames()) {
      child.documentElement.setAttribute(name, source.getAttribute(name) ?? "");
    }
  };
  syncHead();
  syncRoot();
  // A theme's own CSS is a constructed sheet, which only the document that made it can use.
  const view = child.defaultView;
  const themeCopy = view ? new view.CSSStyleSheet() : null;
  const syncThemeCss = () => themeCopy?.replaceSync(readAppliedThemeCss());
  if (themeCopy) child.adoptedStyleSheets = [themeCopy];
  syncThemeCss();
  const stopThemeCss = subscribeThemeCss(syncThemeCss);
  const headObserver = new MutationObserver(syncHead);
  headObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
  const rootObserver = new MutationObserver(syncRoot);
  rootObserver.observe(document.documentElement, { attributes: true });
  return () => {
    headObserver.disconnect();
    rootObserver.disconnect();
    stopThemeCss();
  };
}

/**
 * Marks the pop-out's body while macOS draws its window buttons over the page, which it does
 * except in full screen. A new pop-out starts windowed unless it opens from a full screen window;
 * then the desktop app sends its state once at creation. The root's attributes are this page's,
 * which `mirrorDocumentStyles` copies over.
 */
function trackWindowButtons(child: Document, name: string): () => void {
  if (!isMacPlatform(navigator.platform)) return () => {};
  child.body.toggleAttribute("data-popout-window-buttons", true);
  const onChange = window.desktopBridge?.onWindowFullscreenStateChange;
  if (typeof onChange !== "function") return () => {};
  return onChange((fullscreen) => {
    child.body.toggleAttribute("data-popout-window-buttons", !fullscreen);
    child.body.toggleAttribute("data-window-fullscreen", fullscreen);
  }, name);
}

/**
 * A node made by another window's document is not an instance of this page's `Element`, which
 * breaks `instanceof` checks across the app and its libraries. React, and libraries that portal
 * into a node of their own, make nodes with the document they draw in. The pop-out's document
 * makes them with this page's document instead, and adopts them when they are inserted.
 */
function makeNodesWithThisDocument(child: Document): void {
  Object.defineProperties(child, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });
}

function createPopoutContainer(child: Document): HTMLElement {
  const container = document.createElement("div");
  child.body.appendChild(container);
  return container;
}

/**
 * The packaged app loads its styles from files. A chat drawn before they arrive is measured
 * unstyled, and the timeline keeps the widest width it has measured.
 */
function stylesLoaded(child: Document): Promise<unknown> {
  const pending = [
    ...child.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ].filter((link) => link.sheet === null);
  return Promise.all(
    pending.map(
      (link) =>
        new Promise((resolve) => {
          link.addEventListener("load", resolve, { once: true });
          link.addEventListener("error", resolve, { once: true });
        }),
    ),
  );
}

const opening = new Set<string>();
// One entry for each open that is still waiting. `closeAllThreadPopouts` calls them.
const cancelPendingOpens = new Set<() => void>();

/** Opens the thread in its own window, or raises the one it already has. */
export async function openThreadPopout(threadRef: ScopedThreadRef): Promise<void> {
  if (revealThreadPopout(threadRef)) return;
  const key = scopedThreadKey(threadRef);
  // A second request for the same thread can arrive while the first one waits.
  if (opening.has(key)) return;
  opening.add(key);
  let cancelled = false;
  let pendingWindow: Window | null = null;
  const cancel = () => {
    cancelled = true;
    pendingWindow?.close();
  };
  cancelPendingOpens.add(cancel);
  try {
    openedPopouts += 1;
    const name = `t2-thread-popout:${openedPopouts}`;
    await window.desktopBridge?.allowThreadPopout(name);
    if (cancelled) return;
    const child = window.open("about:blank", name, "popup");
    if (child === null) return;
    pendingWindow = child;
    makeNodesWithThisDocument(child.document);
    trackPenPresses(child.document);
    const stopMirroringDocument = mirrorDocumentStyles(child.document);
    const stopTrackingWindowButtons = trackWindowButtons(child.document, name);
    const stopMirroringStyles = () => {
      stopMirroringDocument();
      stopTrackingWindowButtons();
    };
    pending = { window: child, stopMirroringStyles };
    // A window closed while it gets ready never reports its styles as loaded.
    const closed = new Promise<"closed">((resolve) => {
      child.addEventListener("pagehide", () => resolve("closed"), { once: true });
    });
    const loaded = await Promise.race([stylesLoaded(child.document), closed]);
    if (loaded === "closed" || cancelled || child.closed) {
      stopMirroringStyles();
      return;
    }
    const popout: ThreadPopout = {
      key,
      name,
      threadRef,
      window: child,
      chat: createPopoutContainer(child.document),
      popups: createPopoutContainer(child.document),
      stopMirroringStyles,
    };
    // The user closing the window returns the thread to the main window.
    child.addEventListener("pagehide", () => closeThreadPopout(threadRef));
    useThreadPopoutStore.setState((state) => ({ popouts: [...state.popouts, popout] }));
  } finally {
    opening.delete(key);
    cancelPendingOpens.delete(cancel);
  }
}

/** Closes every pop-out. Nothing draws into them once the part of the app that does is gone. */
export function closeAllThreadPopouts(): void {
  for (const cancel of cancelPendingOpens) cancel();
  for (const popout of useThreadPopoutStore.getState().popouts) closeThreadPopout(popout.threadRef);
}

/** Closes the thread's window, which returns the thread to the main window. */
export function closeThreadPopout(threadRef: ScopedThreadRef): void {
  const popout = findThreadPopout(threadRef);
  if (!popout) return;
  useThreadPopoutStore.setState((state) => ({
    popouts: state.popouts.filter((entry) => entry !== popout),
  }));
  popout.stopMirroringStyles();
  popout.window.close();
}
