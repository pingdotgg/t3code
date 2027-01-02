import { usePortalContainer } from "~/components/ui/portal-container";

const registeredChildWindows = new Set<Window>();
const childWindowSubscribers = new Set<(child: Window, added: boolean) => void>();
let lastActiveWindow: Window | null = null;
let mainActivityListenersInstalled = false;

export function isNodeOfAnyWindow(target: EventTarget | null | undefined): target is Node {
  return (
    target !== null &&
    target !== undefined &&
    typeof target === "object" &&
    "nodeType" in target &&
    typeof target.nodeType === "number"
  );
}

export function isElementOfAnyWindow(target: EventTarget | null | undefined): target is Element {
  return isNodeOfAnyWindow(target) && target.nodeType === 1;
}

export function isHTMLElementOfAnyWindow(
  target: EventTarget | null | undefined,
): target is HTMLElement {
  return isElementOfAnyWindow(target) && target.namespaceURI === "http://www.w3.org/1999/xhtml";
}

export function isShadowRootOfAnyWindow(node: Node): node is ShadowRoot {
  return node.nodeType === 11 && "host" in node;
}

export function isTextNodeOfAnyWindow(target: EventTarget | null | undefined): target is Text {
  return isNodeOfAnyWindow(target) && target.nodeType === 3;
}

export function isKeyboardEventOfAnyWindow(
  event: unknown,
  ownerWindow?: Window | null,
): event is KeyboardEvent {
  if (typeof event !== "object" || event === null) return false;
  if (typeof KeyboardEvent === "function" && event instanceof KeyboardEvent) return true;
  const candidate = event as { view?: Window | null; target?: EventTarget | null };
  const win = (ownerWindow ??
    candidate.view ??
    (isNodeOfAnyWindow(candidate.target) ? candidate.target.ownerDocument?.defaultView : null)) as
    | (Window & typeof globalThis)
    | null;
  return typeof win?.KeyboardEvent === "function" && event instanceof win.KeyboardEvent;
}

export function useOwnerWindow(): Window {
  return usePortalContainer()?.ownerDocument.defaultView ?? window;
}

function attachWindowActivityListeners(win: Window): () => void {
  const markActive = () => {
    if (!win.closed) lastActiveWindow = win;
  };
  const hasWin = typeof win.addEventListener === "function";
  const hasDoc = typeof win.document?.addEventListener === "function";
  if (hasWin) win.addEventListener("focus", markActive, true);
  if (hasDoc) {
    win.document.addEventListener("pointerdown", markActive, { capture: true, passive: true });
    win.document.addEventListener("contextmenu", markActive, { capture: true, passive: true });
    win.document.addEventListener("keydown", markActive, { capture: true, passive: true });
  }
  return () => {
    if (hasWin) win.removeEventListener("focus", markActive, true);
    if (hasDoc) {
      win.document.removeEventListener("pointerdown", markActive, true);
      win.document.removeEventListener("contextmenu", markActive, true);
      win.document.removeEventListener("keydown", markActive, true);
    }
  };
}

function ensureMainActivityListeners(): void {
  if (
    mainActivityListenersInstalled ||
    typeof window === "undefined" ||
    typeof document === "undefined"
  ) {
    return;
  }
  mainActivityListenersInstalled = true;
  attachWindowActivityListeners(window);
}

export function registerChildWindow(child: Window): () => void {
  if (child.closed) return () => {};
  ensureMainActivityListeners();
  registeredChildWindows.add(child);
  const detach = attachWindowActivityListeners(child);
  for (const listener of childWindowSubscribers) listener(child, true);
  return () => {
    detach();
    registeredChildWindows.delete(child);
    if (lastActiveWindow === child) lastActiveWindow = null;
    for (const listener of childWindowSubscribers) listener(child, false);
  };
}

export function subscribeChildWindows(
  listener: (child: Window, added: boolean) => void,
): () => void {
  childWindowSubscribers.add(listener);
  return () => {
    childWindowSubscribers.delete(listener);
  };
}

export function getRegisteredChildWindows(): ReadonlySet<Window> {
  for (const child of registeredChildWindows) {
    if (child.closed) {
      registeredChildWindows.delete(child);
      if (lastActiveWindow === child) lastActiveWindow = null;
    }
  }
  return registeredChildWindows;
}

export function getActiveAppWindow(): Window {
  const children = getRegisteredChildWindows();
  if (
    lastActiveWindow !== null &&
    lastActiveWindow !== window &&
    !lastActiveWindow.closed &&
    children.has(lastActiveWindow)
  ) {
    return lastActiveWindow;
  }
  for (const child of children) {
    if (typeof child.document?.hasFocus === "function" && child.document.hasFocus()) {
      return child;
    }
  }
  return window;
}
