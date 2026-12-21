import {
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  FLOATING_BOT_MIN_CONTENT_SIZE,
  type FloatingBotContentSize,
  type FloatingBotNativeGlassKind,
  type FloatingBotStash,
} from "@t3tools/contracts";
import { create } from "zustand";

import { isElectron } from "./env";
import {
  FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT,
  FLOATING_BOT_WIDE_CONTENT_WIDTH,
  floatingBotTargetContentSize,
} from "./lib/floatingBotSpring";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { botTargetAtom } from "./state/bot";
import { readAppliedThemeCss, subscribeThemeCss } from "./themeCss";
import { setFocusedFloatingWindow } from "./threadPopoutStore";

export interface FloatingBotSurface {
  readonly name: string;
  readonly window: Window;
  /**
   * The islands' box, below the headroom the desktop panel's window takes for a top-edge drag. A
   * window that shows only the box's bottom cuts its top off, which `--floating-bot-cut` measures.
   */
  readonly box: HTMLElement;
  readonly root: HTMLElement;
  readonly popups: HTMLElement;
  readonly stopMirroringStyles: () => void;
}

interface FloatingBotState {
  readonly open: boolean;
  readonly mounted: boolean;
  readonly expanded: boolean;
  /** The size the user gave the desktop panel by dragging its edges; expanding grows from it. */
  readonly size: FloatingBotContentSize;
  /** Dragged down to minimum: hides the feed and fits the window to the composer alone. */
  readonly composerOnly: boolean;
  /** Whether the right-hand work panel (agents, questions, to-dos, tokens) is open. */
  readonly workOpen: boolean;
  /** True when opening the work panel widened a narrow window so closing shrinks it back. */
  readonly workAutoWidened: boolean;
  /** True when opening the work panel heightened a compact window so closing restores height. */
  readonly workAutoHeightened: boolean;
  readonly nativeGlassKind: FloatingBotNativeGlassKind;
  readonly surface: FloatingBotSurface | null;
  /** The screen edges a throw left the desktop panel against, showing as a button; null while whole. */
  readonly stash: FloatingBotStash | null;
}

const SIZE_STORAGE_KEY = "t3code:floating-bot-size:v1";
const COMPOSER_ONLY_STORAGE_KEY = "t3code:floating-bot-composer-only:v1";
const WORK_OPEN_STORAGE_KEY = "t3code:floating-bot-work-open:v1";

function readStoredWorkOpen(): boolean {
  try {
    return window.localStorage.getItem(WORK_OPEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredWorkOpen(workOpen: boolean): void {
  try {
    if (workOpen) window.localStorage.setItem(WORK_OPEN_STORAGE_KEY, "1");
    else window.localStorage.removeItem(WORK_OPEN_STORAGE_KEY);
  } catch {}
}

function readStoredComposerOnly(): boolean {
  try {
    return window.localStorage.getItem(COMPOSER_ONLY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeStoredComposerOnly(composerOnly: boolean): void {
  try {
    if (composerOnly) window.localStorage.setItem(COMPOSER_ONLY_STORAGE_KEY, "1");
    else window.localStorage.removeItem(COMPOSER_ONLY_STORAGE_KEY);
  } catch {}
}

function readStoredSize(): FloatingBotContentSize {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SIZE_STORAGE_KEY) ?? "null");
    if (
      saved !== null &&
      typeof saved === "object" &&
      "width" in saved &&
      "height" in saved &&
      typeof saved.width === "number" &&
      typeof saved.height === "number" &&
      Number.isFinite(saved.width) &&
      Number.isFinite(saved.height)
    ) {
      return {
        width: Math.max(FLOATING_BOT_MIN_CONTENT_SIZE.width, Math.round(saved.width)),
        height: Math.max(FLOATING_BOT_MIN_CONTENT_SIZE.height, Math.round(saved.height)),
      };
    }
  } catch {}
  return FLOATING_BOT_DEFAULT_CONTENT_SIZE;
}

const initialSize = readStoredSize();
const initialComposerOnly = readStoredComposerOnly();
const initialWorkOpen = !initialComposerOnly && readStoredWorkOpen();

export const useFloatingBotStore = create<FloatingBotState>(() => ({
  open: false,
  mounted: false,
  expanded: false,
  size: initialSize,
  composerOnly: initialComposerOnly,
  workOpen: initialWorkOpen,
  workAutoWidened: initialWorkOpen && initialSize.width < FLOATING_BOT_WIDE_CONTENT_WIDTH,
  workAutoHeightened: initialWorkOpen && initialSize.height < FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT,
  nativeGlassKind: "none",
  surface: null,
  stash: null,
}));

let openedSurfaces = 0;
let openGeneration = 0;
let warmingPromise: Promise<FloatingBotSurface | null> | null = null;
let floatingBotHeadroom = 0;
const headroomListeners = new Set<(headroom: number) => void>();

export function getFloatingBotHeadroom(): number {
  return floatingBotHeadroom;
}

export function subscribeFloatingBotHeadroom(listener: (headroom: number) => void): () => void {
  headroomListeners.add(listener);
  return () => {
    headroomListeners.delete(listener);
  };
}

export function setFloatingBotComposerOnly(composerOnly: boolean): void {
  if (useFloatingBotStore.getState().composerOnly === composerOnly) return;
  useFloatingBotStore.setState({ composerOnly });
  writeStoredComposerOnly(composerOnly);
}

/** The floating bot window if it currently owns keyboard focus. */
export function focusedFloatingBotWindow(): Window | undefined {
  const win = useFloatingBotStore.getState().surface?.window;
  return win !== undefined && !win.closed && win.document.hasFocus() ? win : undefined;
}
setFocusedFloatingWindow(focusedFloatingBotWindow);
window.desktopBridge?.onFloatingBotHeadroom?.((headroom) => {
  floatingBotHeadroom = headroom;
  const surface = useFloatingBotStore.getState().surface;
  if (surface) {
    surface.box.style.top = `${headroom}px`;
    surface.box.style.setProperty("--floating-bot-cut", `${Math.max(0, -headroom)}px`);
  }
  for (const listener of headroomListeners) listener(headroom);
});
window.desktopBridge?.onFloatingBotComposerOnly?.((composerOnly) => {
  setFloatingBotComposerOnly(composerOnly);
});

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

function createContainer(parent: HTMLElement): HTMLElement {
  const container = document.createElement("div");
  parent.appendChild(container);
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
    // The box contains fixed positions and clips, so dialogs, menus and tooltips stay inside it,
    // as in a window of its size.
    const box = createContainer(child.document.body);
    box.className = "fixed inset-0 overflow-hidden [contain:layout]";
    const root = createContainer(box);
    const popups = createContainer(box);
    const surface: FloatingBotSurface = {
      name,
      window: child,
      box,
      root,
      popups,
      stopMirroringStyles,
    };
    child.addEventListener("pagehide", () => {
      if (useFloatingBotStore.getState().surface === surface) {
        openGeneration += 1;
        floatingBotHeadroom = 0;
        surface.stopMirroringStyles();
        useFloatingBotStore.setState({
          surface: null,
          open: false,
          mounted: false,
          nativeGlassKind: "none",
          stash: null,
        });
      }
    });
    useFloatingBotStore.setState({ surface });
    return surface;
  })();

  const warming = task.finally(() => {
    if (warmingPromise === warming) warmingPromise = null;
  });
  warmingPromise = warming;
  return warming;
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

    useFloatingBotStore.setState({
      open: true,
      mounted: true,
      expanded: nextExpanded,
      stash: null,
    });
    const current = useFloatingBotStore.getState();
    await window.desktopBridge.resizeFloatingBot?.(
      floatingBotTargetContentSize(current.size, nextExpanded, {
        workAutoWidened: current.workAutoWidened,
        workAutoHeightened: current.workAutoHeightened,
      }),
    );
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
  useFloatingBotStore.setState({ mounted: false, stash: null });
}

/** Shows the desktop panel as a button at the screen edges a throw left it against. */
export function stashFloatingBot(stash: FloatingBotStash): void {
  if (useFloatingBotStore.getState().open) useFloatingBotStore.setState({ stash });
}

export function unstashFloatingBot(): void {
  if (useFloatingBotStore.getState().stash !== null) useFloatingBotStore.setState({ stash: null });
}

export async function toggleFloatingBot(): Promise<boolean> {
  if (useFloatingBotStore.getState().open) {
    closeFloatingBot();
    return true;
  }
  return openFloatingBot();
}

export function setFloatingBotExpanded(expanded: boolean): void {
  const {
    expanded: prev,
    size,
    stash,
    composerOnly,
    workAutoWidened,
    workAutoHeightened,
  } = useFloatingBotStore.getState();
  // A stash button sits in the window's box at a screen edge; resizing the box would move it.
  if (stash !== null) return;
  if (composerOnly) {
    if (expanded) setFloatingBotComposerOnly(false);
    return;
  }
  useFloatingBotStore.setState({ expanded });
  if (prev !== expanded && isElectron) {
    void window.desktopBridge?.resizeFloatingBot?.(
      floatingBotTargetContentSize(size, expanded, { workAutoWidened, workAutoHeightened }),
    );
  }
}

export function setFloatingBotWorkOpen(workOpen: boolean): void {
  const state = useFloatingBotStore.getState();
  if (state.stash !== null) return;
  if (workOpen && state.composerOnly) {
    setFloatingBotComposerOnly(false);
  }
  if (state.workOpen === workOpen && (!workOpen || !state.composerOnly)) return;

  const nextAutoWidened = workOpen && state.size.width < FLOATING_BOT_WIDE_CONTENT_WIDTH;
  const nextAutoHeightened =
    workOpen && !state.expanded && state.size.height < FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT;

  const prevTarget = floatingBotTargetContentSize(state.size, state.expanded, {
    workAutoWidened: state.workAutoWidened,
    workAutoHeightened: state.workAutoHeightened,
  });
  const nextTarget = floatingBotTargetContentSize(state.size, state.expanded, {
    workAutoWidened: nextAutoWidened,
    workAutoHeightened: nextAutoHeightened,
  });

  useFloatingBotStore.setState({
    workOpen,
    workAutoWidened: nextAutoWidened,
    workAutoHeightened: nextAutoHeightened,
  });
  writeStoredWorkOpen(workOpen);

  if (
    isElectron &&
    (prevTarget.width !== nextTarget.width || prevTarget.height !== nextTarget.height)
  ) {
    void window.desktopBridge?.resizeFloatingBot?.(nextTarget);
  }
}

export function toggleFloatingBotWork(): void {
  const state = useFloatingBotStore.getState();
  setFloatingBotWorkOpen(state.composerOnly || !state.workOpen);
}

/** The desktop panel's current content size, read before an edge drag starts. */
export function readFloatingBotContentSize(): Promise<FloatingBotContentSize | null> {
  return window.desktopBridge?.getFloatingBotContentSize?.() ?? Promise.resolve(null);
}

/**
 * Adopts the size an edge drag left the desktop panel at, as the size to expand from. A press on
 * an edge that moved nothing changes neither the size nor the expanded state. Collapsing to
 * composer-only keeps the pre-collapse height so unfolding returns to it.
 */
export async function commitFloatingBotResize(
  sizeBefore: Promise<FloatingBotContentSize | null>,
): Promise<void> {
  const [before, size] = await Promise.all([sizeBefore, readFloatingBotContentSize()]);
  if (size === null) return;
  const state = useFloatingBotStore.getState();
  if (state.composerOnly) {
    if (size.width === state.size.width) return;
    const nextSize = { width: size.width, height: state.size.height };
    useFloatingBotStore.setState({ size: nextSize, workAutoWidened: false });
    try {
      window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(nextSize));
    } catch {}
    return;
  }
  const widthChanged = before === null || before.width !== size.width;
  const heightChanged = before === null || before.height !== size.height;
  if (!widthChanged && !heightChanged) return;
  const nextSize: FloatingBotContentSize = {
    width: widthChanged ? size.width : state.size.width,
    height: heightChanged ? size.height : state.size.height,
  };
  useFloatingBotStore.setState({
    size: nextSize,
    expanded: heightChanged ? false : state.expanded,
    workAutoWidened: widthChanged ? false : state.workAutoWidened,
    workAutoHeightened: heightChanged ? false : state.workAutoHeightened,
  });
  try {
    window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(nextSize));
  } catch {}
}

export function destroyFloatingBotSurface(): void {
  openGeneration += 1;
  floatingBotHeadroom = 0;
  const surface = useFloatingBotStore.getState().surface;
  useFloatingBotStore.setState({
    open: false,
    mounted: false,
    surface: null,
    nativeGlassKind: "none",
    stash: null,
  });
  if (surface !== null) {
    surface.stopMirroringStyles();
    if (!surface.window.closed) surface.window.close();
  }
}
