import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  DesktopPopoutWindowKind,
  KeybindingCommand,
  PreviewAnnotationPayload,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import type { AnyRouter } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { closeThreadDevTools } from "~/browser/desktopTabLifetime";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore, type ComposerImageAttachment } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { registerClipboardWindow } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { isPreviewFocused } from "~/lib/previewFocus";
import { type TerminalContextSelection } from "~/lib/terminalContext";
import { focusActiveDrawerTerminal, getTerminalFocusOwner } from "~/lib/terminalFocus";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { ensureTerminalSymbolsFont } from "~/terminal/ghostty/surface";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { buildThreadRouteParams } from "~/threadRoutes";

import { selectEffectivePopoutRef, selectPopoutWindowEntry, usePopoutStore } from "./popoutStore";

export interface PopoutChildWindowEntry {
  readonly kind: DesktopPopoutWindowKind;
  readonly window: Window;
  readonly container: HTMLElement | null;
}

export type PopoutChildWindowsState = Readonly<
  Record<DesktopPopoutWindowKind, PopoutChildWindowEntry | null>
>;

const INITIAL_CHILD_WINDOWS: PopoutChildWindowsState = {
  "right-panel": null,
  "terminal-drawer": null,
};

export const popoutChildWindowsAtom = Atom.make<PopoutChildWindowsState>(
  INITIAL_CHILD_WINDOWS,
).pipe(Atom.keepAlive);

const WINDOW_SPECS: Readonly<
  Record<
    DesktopPopoutWindowKind,
    {
      readonly path: string;
      readonly frameName: string;
      readonly rootId: string;
      readonly features: string;
    }
  >
> = {
  "right-panel": {
    path: "/right-panel.html",
    frameName: "popout-right-panel",
    rootId: "right-panel-root",
    features: "popup,width=920,height=840",
  },
  "terminal-drawer": {
    path: "/terminal-drawer.html",
    frameName: "popout-terminal-drawer",
    rootId: "terminal-drawer-root",
    features: "popup,width=1020,height=560",
  },
};

export type ChildWindowCommandHandler = (
  command: KeybindingCommand,
  event: KeyboardEvent,
) => boolean | void;

const closingProgrammatically = new WeakSet<Window>();
const childCommandHandlers: Record<DesktopPopoutWindowKind, ChildWindowCommandHandler | null> = {
  "right-panel": null,
  "terminal-drawer": null,
};
let mainWindowUnloading = false;
let unloadListenerInstalled = false;

export function registerChildWindowCommandHandler(
  kind: DesktopPopoutWindowKind,
  handler: ChildWindowCommandHandler,
): () => void {
  childCommandHandlers[kind] = handler;
  return () => {
    if (childCommandHandlers[kind] === handler) childCommandHandlers[kind] = null;
  };
}

function ensureMainUnloadListener(): void {
  if (unloadListenerInstalled || typeof window === "undefined") return;
  unloadListenerInstalled = true;
  window.addEventListener("beforeunload", () => {
    mainWindowUnloading = true;
  });
}

function syncChildDocumentAppearance(child: Document): void {
  child.documentElement.className = document.documentElement.className;
  child.documentElement.style.cssText = document.documentElement.style.cssText;
  child.documentElement.lang = document.documentElement.lang;
  child.documentElement.dir = document.documentElement.dir;
  for (const attr of Array.from(document.documentElement.attributes)) {
    if (attr.name.startsWith("data-") && attr.name !== "data-panel-animations") {
      child.documentElement.setAttribute(attr.name, attr.value);
    }
  }
  child.documentElement.setAttribute("data-panel-animations", "false");
  child.body.className = document.body.className;
  child.querySelectorAll("[data-popout-style]").forEach((element) => element.remove());
  for (const source of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
    const clone = source.cloneNode(true) as HTMLElement;
    clone.dataset.popoutStyle = "";
    child.head.append(clone);
  }
  void ensureTerminalSymbolsFont(child);
}

function childShortcutContext(
  kind: DesktopPopoutWindowKind,
  childDoc: Document,
  target: EventTarget | null,
): ShortcutMatchContext {
  return {
    terminalFocus: getTerminalFocusOwner(childDoc) !== null,
    terminalOpen: kind === "terminal-drawer",
    previewFocus: isPreviewFocused(childDoc),
    previewOpen: false,
    rightPanelOpen: kind === "right-panel",
    editableFocus: isEditableFocused(target),
    modelPickerOpen: false,
    composerFocus: false,
    isWeb: false,
    isDesktop: true,
  };
}

function installChildWindowShortcuts(kind: DesktopPopoutWindowKind, child: Window): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    const keybindings = appAtomRegistry.get(primaryServerKeybindingsAtom);
    const command = resolveShortcutCommand(event, keybindings, {
      context: childShortcutContext(kind, child.document, event.target),
    });
    if (
      (kind === "right-panel" && command === "rightPanel.toggle") ||
      (kind === "terminal-drawer" && command === "terminal.toggle")
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) focusMainWindowWorkspace();
      return;
    }
    if (
      (kind === "right-panel" && command === "rightPanel.togglePopout") ||
      (kind === "terminal-drawer" && command === "terminal.togglePopout")
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) dockBackPopoutWindow(kind);
      return;
    }
    if (!command) return;
    if (childCommandHandlers[kind]?.(command, event) === true) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  child.addEventListener("keydown", onKeyDown, true);
  return () => child.removeEventListener("keydown", onKeyDown, true);
}

function handleNativePopoutClose(kind: DesktopPopoutWindowKind): void {
  const closedRef = selectEffectivePopoutRef(usePopoutStore.getState(), kind);
  usePopoutStore.getState().setOpen(kind, false);
  void window.desktopBridge?.popoutWindows?.setOpen(kind, false);
  if (!closedRef) return;
  if (kind === "right-panel") {
    closeThreadDevTools(closedRef);
    useRightPanelStore.getState().setMaximized(closedRef, false);
    useRightPanelStore.getState().close(closedRef);
  } else {
    useTerminalUiStateStore.getState().setTerminalOpen(closedRef, false);
  }
}

function attachChildWindow(kind: DesktopPopoutWindowKind, child: Window): void {
  const spec = WINDOW_SPECS[kind];
  const container = child.document.getElementById(spec.rootId);
  if (!container) {
    toastManager.add({
      type: "error",
      title: m(msg("Pop-out window could not load. Update the desktop app and try again.")),
    });
    closingProgrammatically.add(child);
    child.close();
    usePopoutStore.getState().setOpen(kind, false);
    void window.desktopBridge?.popoutWindows?.setOpen(kind, false);
    appAtomRegistry.update(popoutChildWindowsAtom, (state) => ({ ...state, [kind]: null }));
    return;
  }
  syncChildDocumentAppearance(child.document);
  const observer = new MutationObserver(() => syncChildDocumentAppearance(child.document));
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  observer.observe(document.documentElement, { attributes: true });
  const removeShortcuts = installChildWindowShortcuts(kind, child);
  const unregisterClipboard = registerClipboardWindow(child);
  child.addEventListener(
    "pagehide",
    () => {
      observer.disconnect();
      removeShortcuts();
      unregisterClipboard();
      appAtomRegistry.update(popoutChildWindowsAtom, (state) =>
        state[kind]?.window === child ? { ...state, [kind]: null } : state,
      );
      if (closingProgrammatically.has(child) || mainWindowUnloading) return;
      handleNativePopoutClose(kind);
    },
    { once: true },
  );
  appAtomRegistry.update(popoutChildWindowsAtom, (state) => ({
    ...state,
    [kind]: { kind, window: child, container },
  }));
}

export function openPopoutWindow(
  kind: DesktopPopoutWindowKind,
  currentRef?: ScopedThreadRef | null,
): boolean {
  if (!isElectron) return false;
  ensureMainUnloadListener();
  if (currentRef) {
    usePopoutStore.getState().setActiveContext(kind, currentRef);
  }
  const effectiveRef = selectEffectivePopoutRef(usePopoutStore.getState(), kind);
  if (!effectiveRef) return false;

  if (kind === "right-panel") {
    useRightPanelStore.getState().show(effectiveRef);
  } else {
    useTerminalUiStateStore.getState().setTerminalOpen(effectiveRef, true);
  }

  const existing = appAtomRegistry.get(popoutChildWindowsAtom)[kind];
  if (existing && !existing.window.closed) {
    usePopoutStore.getState().setOpen(kind, true);
    void window.desktopBridge?.popoutWindows?.setOpen(kind, true);
    existing.window.focus();
    void window.desktopBridge?.popoutWindows?.focus(kind);
    return true;
  }

  const spec = WINDOW_SPECS[kind];
  const child = window.open(
    new URL(spec.path, window.location.href),
    spec.frameName,
    spec.features,
  );
  if (!child) return false;
  usePopoutStore.getState().setOpen(kind, true);
  void window.desktopBridge?.popoutWindows?.setOpen(kind, true);
  appAtomRegistry.update(popoutChildWindowsAtom, (state) => ({
    ...state,
    [kind]: { kind, window: child, container: null },
  }));
  if (
    child.document.readyState === "complete" &&
    child.document.getElementById(spec.rootId) !== null
  ) {
    attachChildWindow(kind, child);
  } else {
    child.addEventListener("load", () => attachChildWindow(kind, child), { once: true });
  }
  return true;
}

export function dockBackPopoutWindow(kind: DesktopPopoutWindowKind): void {
  const effectiveRef = selectEffectivePopoutRef(usePopoutStore.getState(), kind);
  const existing = appAtomRegistry.get(popoutChildWindowsAtom)[kind];
  usePopoutStore.getState().setOpen(kind, false);
  void window.desktopBridge?.popoutWindows?.setOpen(kind, false);
  if (existing && !existing.window.closed) {
    closingProgrammatically.add(existing.window);
    existing.window.close();
  }
  appAtomRegistry.update(popoutChildWindowsAtom, (state) => ({ ...state, [kind]: null }));
  if (effectiveRef) {
    if (kind === "right-panel") {
      useRightPanelStore.getState().show(effectiveRef);
      focusMainWindowWorkspace("panel");
    } else {
      useTerminalUiStateStore.getState().setTerminalOpen(effectiveRef, true);
      focusMainWindowWorkspace("terminal");
      focusActiveDrawerTerminal(effectiveRef);
    }
  } else {
    focusMainWindowWorkspace();
  }
}

export function togglePopoutWindow(
  kind: DesktopPopoutWindowKind,
  currentRef?: ScopedThreadRef | null,
): void {
  if (!isElectron) return;
  if (selectPopoutWindowEntry(usePopoutStore.getState(), kind).open) {
    dockBackPopoutWindow(kind);
    return;
  }
  openPopoutWindow(kind, currentRef);
}

export function focusPopoutWindow(kind: DesktopPopoutWindowKind): void {
  const existing = appAtomRegistry.get(popoutChildWindowsAtom)[kind];
  if (existing && !existing.window.closed) {
    existing.window.focus();
  }
  void window.desktopBridge?.popoutWindows?.focus(kind);
}

export function setPopoutWindowTitle(kind: DesktopPopoutWindowKind, title: string): void {
  const existing = appAtomRegistry.get(popoutChildWindowsAtom)[kind];
  if (existing && !existing.window.closed) {
    existing.window.document.title = title;
  }
}

export function focusMainWindowWorkspace(area = "content"): void {
  void window.desktopBridge?.popoutWindows?.focus("main");
  window.focus();
  requestWorkspaceFocus({ area });
}

export interface MainThreadPopoutHandler {
  readonly threadRef: ScopedThreadRef;
  readonly addTerminalContext: (selection: TerminalContextSelection) => void;
  readonly sendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  readonly focusComposer: () => void;
}

let activeMainThreadHandler: MainThreadPopoutHandler | null = null;
let pendingMainThreadAction:
  | {
      readonly threadKey: string;
      readonly kind: "terminal-context";
      readonly selection: TerminalContextSelection;
    }
  | {
      readonly threadKey: string;
      readonly kind: "send-annotation";
      readonly annotation: PreviewAnnotationPayload;
      readonly image: ComposerImageAttachment | null;
    }
  | null = null;

export function registerMainThreadPopoutHandler(handler: MainThreadPopoutHandler): () => void {
  activeMainThreadHandler = handler;
  const threadKey = scopedThreadKey(handler.threadRef);
  if (pendingMainThreadAction?.threadKey === threadKey) {
    const pending = pendingMainThreadAction;
    pendingMainThreadAction = null;
    queueMicrotask(() => {
      if (pending.kind === "terminal-context") {
        handler.addTerminalContext(pending.selection);
      } else {
        handler.sendAnnotation(pending.annotation, pending.image);
      }
      handler.focusComposer();
    });
  }
  return () => {
    if (activeMainThreadHandler === handler) activeMainThreadHandler = null;
  };
}

export function navigateMainWindowToThread(router: AnyRouter, threadRef: ScopedThreadRef): void {
  const draftId = useComposerDraftStore.getState().getDraftIdByRef(threadRef);
  const draftSession = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
  if (draftId && draftSession && !draftSession.promotedTo) {
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  } else {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  }
}

export function routeTerminalContextToMainWindow(
  router: AnyRouter,
  threadRef: ScopedThreadRef,
  selection: TerminalContextSelection,
): void {
  const threadKey = scopedThreadKey(threadRef);
  if (activeMainThreadHandler && scopedThreadKey(activeMainThreadHandler.threadRef) === threadKey) {
    activeMainThreadHandler.addTerminalContext(selection);
    focusMainWindowWorkspace("composer");
    activeMainThreadHandler.focusComposer();
    return;
  }
  const draftStore = useComposerDraftStore.getState();
  const target = draftStore.getDraftIdByRef(threadRef) ?? threadRef;
  draftStore.addTerminalContexts(target, [
    {
      id: randomUUID(),
      threadId: threadRef.threadId,
      createdAt: new Date().toISOString(),
      ...selection,
    },
  ]);
  pendingMainThreadAction = null;
  navigateMainWindowToThread(router, threadRef);
  focusMainWindowWorkspace("composer");
}

export function routeAnnotationToMainWindow(
  router: AnyRouter,
  threadRef: ScopedThreadRef,
  annotation: PreviewAnnotationPayload,
  image: ComposerImageAttachment | null,
): void {
  const threadKey = scopedThreadKey(threadRef);
  if (activeMainThreadHandler && scopedThreadKey(activeMainThreadHandler.threadRef) === threadKey) {
    focusMainWindowWorkspace("composer");
    activeMainThreadHandler.sendAnnotation(annotation, image);
    return;
  }
  pendingMainThreadAction = {
    threadKey,
    kind: "send-annotation",
    annotation,
    image,
  };
  navigateMainWindowToThread(router, threadRef);
  focusMainWindowWorkspace("composer");
}

export function closeAllPopoutWindowsForTests(): void {
  const state = appAtomRegistry.get(popoutChildWindowsAtom);
  for (const kind of ["right-panel", "terminal-drawer"] as const) {
    const entry = state[kind];
    if (entry && !entry.window.closed) {
      closingProgrammatically.add(entry.window);
      entry.window.close();
    }
  }
  appAtomRegistry.set(popoutChildWindowsAtom, INITIAL_CHILD_WINDOWS);
  mainWindowUnloading = false;
  activeMainThreadHandler = null;
  pendingMainThreadAction = null;
}
