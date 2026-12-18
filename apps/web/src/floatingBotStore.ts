import type { FloatingBotNativeGlassKind } from "@t3tools/contracts";
import { create } from "zustand";

import { isElectron } from "./env";
import {
  FLOATING_BOT_COMPACT_PANEL_HEIGHT,
  FLOATING_BOT_EXPANDED_PANEL_HEIGHT,
} from "./lib/floatingBotSpring";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { botTargetAtom } from "./state/bot";
import { readAppliedThemeCss, subscribeThemeCss } from "./themeCss";

export interface FloatingBotSurface {
  readonly name: string;
  readonly window: Window;
  readonly root: HTMLElement;
  readonly popups: HTMLElement;
  readonly stopMirroringStyles: () => void;
}

interface FloatingBotState {
  readonly open: boolean;
  readonly mounted: boolean;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly nativeGlassKind: FloatingBotNativeGlassKind;
  readonly surface: FloatingBotSurface | null;
}

export const useFloatingBotStore = create<FloatingBotState>(() => ({
  open: false,
  mounted: false,
  expanded: false,
  pinned: false,
  nativeGlassKind: "none",
  surface: null,
}));

let openedSurfaces = 0;
let openGeneration = 0;
let warmingPromise: Promise<FloatingBotSurface | null> | null = null;

/** The floating bot window if it currently owns keyboard focus. */
export function focusedFloatingBotWindow(): Window | undefined {
  const win = useFloatingBotStore.getState().surface?.window;
  return win !== undefined && !win.closed && win.document.hasFocus() ? win : undefined;
}

function panelHeightForExpanded(expanded: boolean): number {
  return expanded ? FLOATING_BOT_EXPANDED_PANEL_HEIGHT : FLOATING_BOT_COMPACT_PANEL_HEIGHT;
}

function mirrorFloatingBotStyles(child: Document): () => void {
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
      if (name === "data-floating-bot-window") continue;
      if (!source.hasAttribute(name)) child.documentElement.removeAttribute(name);
    }
    for (const name of source.getAttributeNames()) {
      child.documentElement.setAttribute(name, source.getAttribute(name) ?? "");
    }
    child.documentElement.setAttribute("data-floating-bot-window", "true");
    child.documentElement.classList.remove("wco");
  };
  syncHead();
  syncRoot();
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

function makeNodesWithMainDocument(child: Document): void {
  Object.defineProperties(child, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });
}

function createContainer(child: Document): HTMLElement {
  const container = document.createElement("div");
  child.body.appendChild(container);
  return container;
}

function waitForStylesLoaded(child: Document): Promise<unknown> {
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

/** Pre-warms the lightweight hidden NSPanel portal without loading the full ChatView bundle. */
export function ensureFloatingBotSurface(): Promise<FloatingBotSurface | null> {
  const existing = useFloatingBotStore.getState().surface;
  if (existing !== null && !existing.window.closed) {
    return Promise.resolve(existing);
  }
  if (!isElectron || typeof window.desktopBridge?.allowFloatingBot !== "function") {
    return Promise.resolve(null);
  }
  if (warmingPromise !== null) return warmingPromise;

  const task = (async (): Promise<FloatingBotSurface | null> => {
    openedSurfaces += 1;
    const name = `t3-floating-bot:${openedSurfaces}`;
    await window.desktopBridge?.allowFloatingBot?.(name);
    const child = window.open("about:blank", name, "popup");
    if (child === null) return null;

    makeNodesWithMainDocument(child.document);
    const stopMirroringStyles = mirrorFloatingBotStyles(child.document);
    const closed = new Promise<"closed">((resolve) => {
      child.addEventListener("pagehide", () => resolve("closed"), { once: true });
    });
    const ready = await Promise.race([waitForStylesLoaded(child.document), closed]);
    if (ready === "closed" || child.closed) {
      stopMirroringStyles();
      return null;
    }
    const root = createContainer(child.document);
    const popups = createContainer(child.document);
    const surface: FloatingBotSurface = {
      name,
      window: child,
      root,
      popups,
      stopMirroringStyles,
    };
    child.addEventListener("pagehide", () => {
      if (useFloatingBotStore.getState().surface === surface) {
        openGeneration += 1;
        surface.stopMirroringStyles();
        useFloatingBotStore.setState({
          surface: null,
          open: false,
          mounted: false,
          nativeGlassKind: "none",
        });
      }
    });
    useFloatingBotStore.setState({ surface });
    return surface;
  })();

  warmingPromise = task.finally(() => {
    if (warmingPromise === task) warmingPromise = null;
  });
  return warmingPromise;
}

export async function openFloatingBot(options?: { readonly expanded?: boolean }): Promise<boolean> {
  const target = appAtomRegistry.get(botTargetAtom);
  if (target === null) return false;
  const nextExpanded = options?.expanded ?? useFloatingBotStore.getState().expanded;
  const generation = ++openGeneration;

  if (isElectron && typeof window.desktopBridge?.showFloatingBot === "function") {
    const prewarmed = useFloatingBotStore.getState().surface;
    const surface =
      prewarmed !== null && !prewarmed.window.closed ? prewarmed : await ensureFloatingBotSurface();
    if (surface === null || generation !== openGeneration) return false;

    useFloatingBotStore.setState({ open: true, mounted: true, expanded: nextExpanded });
    await window.desktopBridge.resizeFloatingBot?.(panelHeightForExpanded(nextExpanded));
    if (generation !== openGeneration || !useFloatingBotStore.getState().open) return false;

    const glassKind = await window.desktopBridge.showFloatingBot();
    if (generation !== openGeneration || !useFloatingBotStore.getState().open) {
      // Close ran while showFloatingBot IPC was in flight; ensure the native panel never stays stuck open.
      void window.desktopBridge.hideFloatingBot?.();
      return false;
    }
    useFloatingBotStore.setState({ nativeGlassKind: glassKind });
    return true;
  }

  useFloatingBotStore.setState({
    open: true,
    mounted: true,
    expanded: nextExpanded,
    nativeGlassKind: "none",
  });
  return true;
}

export function closeFloatingBot(): void {
  openGeneration += 1;
  if (!useFloatingBotStore.getState().open) return;
  useFloatingBotStore.setState({ open: false });
}

export function markFloatingBotClosed(): void {
  if (useFloatingBotStore.getState().open) return;
  useFloatingBotStore.setState({ mounted: false });
}

export async function toggleFloatingBot(): Promise<boolean> {
  if (useFloatingBotStore.getState().open) {
    closeFloatingBot();
    return true;
  }
  return openFloatingBot();
}

export function setFloatingBotExpanded(expanded: boolean): void {
  const prev = useFloatingBotStore.getState().expanded;
  useFloatingBotStore.setState({ expanded });
  if (prev !== expanded && isElectron) {
    void window.desktopBridge?.resizeFloatingBot?.(panelHeightForExpanded(expanded));
  }
}

export function toggleFloatingBotPinned(): void {
  useFloatingBotStore.setState((state) => ({ pinned: !state.pinned }));
}

export function destroyFloatingBotSurface(): void {
  openGeneration += 1;
  const surface = useFloatingBotStore.getState().surface;
  useFloatingBotStore.setState({
    open: false,
    mounted: false,
    surface: null,
    nativeGlassKind: "none",
  });
  if (surface !== null) {
    surface.stopMirroringStyles();
    if (!surface.window.closed) surface.window.close();
  }
}
