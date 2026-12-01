/** Surface toggles reuse saved placement and hide tabs without ending resources; ordinary opens
 * create tabs. */
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { closeThreadSurface, hideThreadSurfaces } from "../components/ThreadSurfaceTab";
import { useComposerDraftStore } from "../composerDraftStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { readThreadShell } from "../state/entities";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  readWorkspaceFocusTarget,
  requestWorkspaceFocus,
  type WorkspaceFocusTarget,
} from "../lib/workspaceFocus";
import { isThreadlessSurfacesRef } from "../threadlessSurfaces";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  createLayoutLauncherContent,
  findLayoutLauncherFor,
  findLayoutTab,
  findLayoutTabByContent,
  findLayoutPane,
  findLayoutSurfaceTabs,
  layoutChatSwaps,
  layoutTabContentKey,
  resizeLayoutColumn,
  selectFocusedPane,
  selectFocusedTab,
  selectFocusedWorkspace,
  THREAD_TERMINAL_SURFACE_ID,
  type LayoutState,
  type LayoutTabContent,
  type LayoutTabLocation,
  type LayoutTabDestination,
} from "./layoutModel";
import { useLayoutStore } from "./layoutStore";
import {
  findThreadChat,
  hideThreadTerminalPane,
  layoutSurfaceDestination,
  layoutSurfacePlacement,
  openLayoutSurfaceAt,
  placeMissingSurfaceTabs,
  shareWithChat,
} from "./surfaceSync";

function atDestination(tab: LayoutTabLocation, chat: LayoutTabLocation, terminal: boolean) {
  const destination = layoutSurfaceDestination(chat, terminal);
  if (destination.kind === "pane") return tab.pane.id === chat.pane.id;
  if (tab.workspace.id !== chat.workspace.id) return false;
  if (destination.kind === "column") {
    return (
      tab.column.id !== chat.column.id &&
      chat.workspace.columns[terminal ? destination.index : destination.index - 1]?.id ===
        tab.column.id
    );
  }
  return terminal
    ? tab.column.id === chat.column.id &&
        chat.column.panes[chat.column.panes.indexOf(chat.pane) + 1]?.id === tab.pane.id
    : chat.workspace.columns[chat.workspace.columns.indexOf(chat.column) + 1]?.id === tab.column.id;
}

function onScreen(layout: LayoutState, location: LayoutTabLocation): boolean {
  return (
    location.pane.activeTabId === location.tab.id &&
    selectFocusedWorkspace(layout).id === location.workspace.id
  );
}

/**
 * Move tabs into one pane beside (`right`) or below (`down`) a chat's pane,
 * at the share that side remembers, showing the one that was showing.
 */
function gatherBeside(tabs: LayoutTabLocation[], chat: LayoutTabLocation, side: "right" | "down") {
  gatherAt(tabs, chat, { kind: "split", paneId: chat.pane.id, side });
}

function gatherAt(
  tabs: LayoutTabLocation[],
  chat: LayoutTabLocation,
  destination: LayoutTabDestination,
) {
  const store = useLayoutStore.getState();
  const [first, ...rest] = tabs;
  if (!first) return;
  store.moveTab(first.tab.id, destination);
  if (destination.kind === "split") {
    shareWithChat(first.tab.id, chat.tab.id, destination.side === "down" ? "terminal" : "panel");
  }
  const pane = useLayoutStore
    .getState()
    .layout.workspaces.flatMap((workspace) => workspace.columns)
    .flatMap((column) => column.panes)
    .find((candidate) => candidate.tabs.some((tab) => tab.id === first.tab.id));
  if (!pane) return;
  for (const location of rest) store.moveTab(location.tab.id, { kind: "pane", paneId: pane.id });
  const shown = tabs.find((location) => location.pane.activeTabId === location.tab.id) ?? first;
  store.focusTab(shown.tab.id);
}

/**
 * alt+cmd+B for a thread. `openDefault` opens the surface Settings says the
 * side pane opens on and returns whether it did.
 */
export function toggleThreadSidePane(threadRef: ScopedThreadRef, openDefault: () => boolean): void {
  const store = useLayoutStore.getState();
  const layout = store.layout;
  const chat = findThreadChat(layout, threadRef);
  const tabs = findLayoutSurfaceTabs(layout, threadRef).filter(
    (location) =>
      location.tab.content.kind === "surface" &&
      location.tab.content.surfaceId !== THREAD_TERMINAL_SURFACE_ID,
  );
  if (tabs.length > 0) {
    // With the chat closed there is no beside, and hiding them would leave
    // nothing of the thread to bring them back from.
    if (!chat) return;
    const besideShowing = tabs.some(
      (location) => onScreen(layout, location) && atDestination(location, chat, false),
    );
    if (besideShowing) {
      hideThreadSurfaces(threadRef);
      return;
    }
    gatherAt(tabs, chat, layoutSurfaceDestination(chat, false));
    return;
  }
  const launcher =
    chat && chat.tab.content.kind === "chat"
      ? findLayoutLauncherFor(layout, chat.tab.content.target)
      : null;
  if (launcher) {
    store.closeTab(launcher.tab.id);
    if (chat) store.focusTab(chat.tab.id);
    return;
  }
  const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
  const open = () => {
    if (state.surfaces.length === 0) return openDefault();
    // Open in the store with no tab shown: showing again would change nothing.
    if (state.isOpen) placeMissingSurfaceTabs(threadRef, true);
    else useRightPanelStore.getState().show(threadRef);
    return true;
  };
  if (chat ? openLayoutSurfaceAt(threadRef, layoutSurfacePlacement(chat, false), open) : open()) {
    return;
  }
  if (!chat || chat.tab.content.kind !== "chat") return;
  store.placeContent(
    createLayoutLauncherContent(chat.tab.content.target),
    layoutSurfaceDestination(chat, false),
  );
}

/** What the last mod+alt+E fill changed, so the next press puts it back. */
let sidePaneFill: {
  readonly tabId: string;
  readonly threadRef: ScopedThreadRef;
  readonly opened: boolean;
  readonly returnTabId: string | null;
  readonly focus: WorkspaceFocusTarget | null;
} | null = null;

/**
 * mod+alt+E with a pane filling the window: every pane comes back, as "Show every pane" does.
 * After a mod+alt+E fill, a side pane it opened hides again and focus returns where it was.
 */
export function restoreThreadSidePaneFill(): boolean {
  const store = useLayoutStore.getState();
  const filled = store.maximizedTabId;
  const fill = sidePaneFill;
  sidePaneFill = null;
  if (filled === null) return false;
  store.toggleMaximizedTab(filled);
  if (fill?.tabId !== filled) return true;
  if (fill.opened) hideThreadSurfaces(fill.threadRef);
  const layout = useLayoutStore.getState().layout;
  if (fill.returnTabId !== null && findLayoutTab(layout, (tab) => tab.id === fill.returnTabId)) {
    store.focusTab(fill.returnTabId);
  }
  if (fill.focus && fill.focus.tab !== filled) requestWorkspaceFocus(fill.focus);
  return true;
}

/**
 * mod+alt+E for a thread: its side pane fills the window, opening first when it is hidden.
 * Pressed again, `restoreThreadSidePaneFill` brings the layout back.
 */
export function toggleThreadSidePaneFill(
  threadRef: ScopedThreadRef,
  openDefault: () => boolean,
): void {
  if (restoreThreadSidePaneFill()) return;
  const returnTabId = selectFocusedTab(useLayoutStore.getState().layout)?.id ?? null;
  const focus = readWorkspaceFocusTarget();
  const besideTab = () => {
    const layout = useLayoutStore.getState().layout;
    const chat = findThreadChat(layout, threadRef);
    if (!chat) return null;
    return (
      findLayoutSurfaceTabs(layout, threadRef).find(
        (location) =>
          location.tab.content.kind === "surface" &&
          location.tab.content.surfaceId !== THREAD_TERMINAL_SURFACE_ID &&
          onScreen(layout, location) &&
          atDestination(location, chat, false),
      ) ?? null
    );
  };
  const fill = (tabId: string, openedByPress = true) => {
    const store = useLayoutStore.getState();
    sidePaneFill = { tabId, threadRef, opened: openedByPress, returnTabId, focus };
    store.focusTab(tabId);
    store.toggleMaximizedTab(tabId);
    if (focus?.tab !== tabId) requestWorkspaceFocus({ area: "panel", tab: tabId });
  };
  const shown = besideTab();
  if (shown) return fill(shown.tab.id, false);
  toggleThreadSidePane(threadRef, openDefault);
  const opened = besideTab();
  if (opened) return fill(opened.tab.id);
  // Surface tabs can land in a later store commit than the one that showed them.
  const unsubscribe = useLayoutStore.subscribe(() => {
    const next = besideTab();
    if (!next) return;
    unsubscribe();
    fill(next.tab.id);
  });
  window.setTimeout(unsubscribe, 1000);
}

/**
 * cmd+D and cmd+L for a thread: the diff or linked pull requests tab hidden behind another
 * tab comes forward; otherwise `toggle` opens it where the side pane goes or hides it.
 */
export function toggleThreadSurfaceTab(
  threadRef: ScopedThreadRef,
  surfaceId: "diff" | "pull-requests",
  toggle: () => void,
): void {
  const layout = useLayoutStore.getState().layout;
  const tab = findLayoutSurfaceTabs(layout, threadRef).find(
    (location) =>
      location.tab.content.kind === "surface" && location.tab.content.surfaceId === surfaceId,
  );
  if (tab && !onScreen(layout, tab)) {
    useLayoutStore.getState().focusTab(tab.tab.id);
    return;
  }
  toggle();
}

/** cmd+J for a thread. `open` starts or reattaches its terminal sessions and shows them. */
export function toggleThreadTerminalPane(threadRef: ScopedThreadRef, open: () => void): void {
  const layout = useLayoutStore.getState().layout;
  const chat = findThreadChat(layout, threadRef);
  const tab = findLayoutSurfaceTabs(layout, threadRef).find(
    (location) =>
      location.tab.content.kind === "surface" &&
      location.tab.content.surfaceId === THREAD_TERMINAL_SURFACE_ID,
  );
  if (!tab) {
    if (chat) openLayoutSurfaceAt(threadRef, layoutSurfacePlacement(chat, true), open);
    else open();
    return;
  }
  const placed = chat !== null && atDestination(tab, chat, true);
  if (onScreen(layout, tab) && (placed || !chat)) {
    // A threadless project's terminal has no chat to bring it back from: it
    // closes as its X does, ending its shells.
    if (isThreadlessSurfacesRef(threadRef)) {
      void closeThreadSurface(threadRef, THREAD_TERMINAL_SURFACE_ID);
      return;
    }
    if (chat) hideThreadTerminalPane(threadRef);
    else useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
    return;
  }
  if (chat && !placed) {
    gatherAt([tab], chat, layoutSurfaceDestination(chat, true));
    useLayoutStore.getState().showHint({ kind: "terminal", threadRef });
    return;
  }
  useLayoutStore.getState().focusTab(tab.tab.id);
  useLayoutStore.getState().showHint({ kind: "terminal", threadRef });
}

/**
 * Show a thread's chat: focus its tab, or open one left of `paneId` (the
 * surface pane asking for it, e.g. a browser sending an annotation).
 */
export function showThreadChatBeside(threadRef: ScopedThreadRef, paneId: string | null): void {
  const store = useLayoutStore.getState();
  const chat = findThreadChat(store.layout, threadRef);
  if (chat) {
    store.focusTab(chat.tab.id);
    return;
  }
  const draftId = readThreadShell(threadRef)
    ? null
    : useComposerDraftStore.getState().getDraftIdByRef(threadRef);
  const target: ThreadRouteTarget = draftId
    ? { kind: "draft", draftId }
    : { kind: "server", threadRef };
  const content = { kind: "chat", target } as const;
  if (paneId !== null && findLayoutPane(store.layout, paneId)) {
    store.placeContent(content, { kind: "split", paneId, side: "left" });
  } else {
    store.openTab(content);
  }
}

/**
 * A workspace for one pull request (pen u9hG1h): move (or open) the thread
 * into a new workspace named after the PR, bring its surfaces along beside it
 * and open its terminal below it.
 */
export function openPullRequestWorkspace(threadRef: ScopedThreadRef, number: number): void {
  const store = useLayoutStore.getState();
  store.showChatInNewWorkspace({ kind: "server", threadRef }, `PR #${number}`);
  const layout = useLayoutStore.getState().layout;
  const chat = findThreadChat(layout, threadRef);
  let terminalBelow = false;
  if (chat) {
    const tabs = findLayoutSurfaceTabs(layout, threadRef);
    const isTerminal = (location: LayoutTabLocation) =>
      location.tab.content.kind === "surface" &&
      location.tab.content.surfaceId === THREAD_TERMINAL_SURFACE_ID;
    gatherBeside(
      tabs.filter((location) => !isTerminal(location)),
      chat,
      "right",
    );
    // An open terminal comes along below; opening it again would not move it.
    const terminal = tabs.find(isTerminal);
    if (terminal) gatherBeside([terminal], chat, "down");
    else terminalBelow = true;
    store.focusTab(chat.tab.id);
  }
  const openTerminal = () => useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
  if (terminalBelow) openLayoutSurfaceAt(threadRef, { kind: "below" }, openTerminal);
  else openTerminal();
}

/** Column widths captured when companions hide, keyed by thread: session-only like the resize itself. */
const companionColumnsHiddenByOpen = new Map<
  string,
  Array<{ content: LayoutTabContent; width: number; cameraWidth: number | null }>
>();

function chatThreadRef(target: ThreadRouteTarget): ScopedThreadRef | null {
  if (target.kind === "server") return target.threadRef;
  const draft = useComposerDraftStore.getState().getDraftSession(target.draftId);
  return draft ? scopeThreadRef(draft.environmentId, draft.threadId) : null;
}

/** The thread a tab shows: its chat's, or the one its surface belongs to. */
function tabThreadKey(content: LayoutTabContent | undefined): string | null {
  if (content?.kind === "surface") return scopedThreadKey(content.threadRef);
  if (content?.kind !== "chat") return null;
  const threadRef = chatThreadRef(content.target);
  return threadRef ? scopedThreadKey(threadRef) : layoutTabContentKey(content);
}

/**
 * Showing `content` in pane `paneId`, which `before` already has, switches to another thread's chat:
 * a navigation, which panes do not animate. A pane opened beside for it is a person's open, which does.
 */
export function isThreadSwitch(
  before: LayoutState,
  paneId: string | undefined,
  content: LayoutTabContent | undefined,
): boolean {
  return (
    content?.kind === "chat" &&
    paneId !== undefined &&
    findLayoutPane(before, paneId) !== null &&
    tabThreadKey(content) !== tabThreadKey(selectFocusedTab(before)?.content)
  );
}

const SWITCHING = "data-layout-switching";

/** Marks the document for the frames a thread switch lands in: its pane chrome holds still there
 * (index.css, PaneTabs). Returns the early unmark. */
export function markLayoutSwitching(): () => void {
  const root = document.documentElement;
  root.setAttribute(SWITCHING, "");
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => root.removeAttribute(SWITCHING));
  });
  return () => {
    cancelAnimationFrame(frame);
    root.removeAttribute(SWITCHING);
  };
}

export const isLayoutSwitching = () => document.documentElement.hasAttribute(SWITCHING);

/** `after` focuses another thread's chat than `before` (see `isThreadSwitch`). */
export function switchesThread(before: LayoutState, after: LayoutState): boolean {
  return isThreadSwitch(before, selectFocusedPane(after)?.id, selectFocusedTab(after)?.content);
}

/**
 * Run a chat switch (sidebar click, tab click, ctrl+Tab, route) so a thread's terminal and side
 * panes follow its chat: a chat swapped off a pane hides its companions in that workspace while
 * keeping shells and browsers running, and a chat returning restores the ones previously hidden.
 */
export function followLayoutCompanions(open: () => void): void {
  const before = useLayoutStore.getState().layout;
  open();
  const after = useLayoutStore.getState().layout;
  if (switchesThread(before, after)) useLayoutStore.getState().noteNavigation();
  for (const swap of layoutChatSwaps(before, after)) {
    const from = chatThreadRef(swap.from);
    const to = chatThreadRef(swap.to);
    if (from && to && scopedThreadKey(from) === scopedThreadKey(to)) continue;
    if (from) hideCompanionsOf(from, before);
    if (to) showCompanionsOf(to);
  }
}

function hideCompanionsOf(threadRef: ScopedThreadRef, before: LayoutState) {
  const workspaceId = before.focusedWorkspaceId;
  const layout = useLayoutStore.getState().layout;
  const tabs = findLayoutSurfaceTabs(layout, threadRef);
  const panelTabs = tabs.filter(
    (location) =>
      location.tab.content.kind === "surface" &&
      location.tab.content.surfaceId !== THREAD_TERMINAL_SURFACE_ID,
  );
  const terminalTab = tabs.find(
    (location) =>
      location.tab.content.kind === "surface" &&
      location.tab.content.surfaceId === THREAD_TERMINAL_SURFACE_ID,
  );
  const panel =
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).isOpen &&
    panelTabs.length > 0 &&
    panelTabs.every((location) => location.workspace.id === workspaceId);
  const terminal =
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalOpen && terminalTab?.workspace.id === workspaceId;
  if (!panel && !terminal) return;
  // An open that replaced the chat's ghost tab leaves its column only in the layout before it.
  const chat = findThreadChat(layout, threadRef) ?? findThreadChat(before, threadRef);
  const locations = [...(chat ? [chat] : []), ...tabs];
  const columns = new Map(
    locations.map(({ column, tab, workspace }) => [
      column.id,
      { content: tab.content, width: column.width, cameraWidth: workspace.cameraWidth },
    ]),
  );
  companionColumnsHiddenByOpen.set(scopedThreadKey(threadRef), [...columns.values()]);
  useLayoutStore.getState().setHiddenCompanions(scopedThreadKey(threadRef), { panel, terminal });
  if (panel) useRightPanelStore.getState().close(threadRef);
  if (terminal) useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
}

function showCompanionsOf(threadRef: ScopedThreadRef) {
  const key = scopedThreadKey(threadRef);
  const store = useLayoutStore.getState();
  const hidden = store.hiddenCompanionsByThreadKey[key];
  const hiddenColumns = companionColumnsHiddenByOpen.get(key) ?? [];
  companionColumnsHiddenByOpen.delete(key);
  if (!hidden) return;
  store.setHiddenCompanions(key, null);
  const chat = findThreadChat(store.layout, threadRef);
  const focused = selectFocusedTab(store.layout);
  if (!chat) return;
  if (hidden.panel) {
    openLayoutSurfaceAt(threadRef, layoutSurfacePlacement(chat, false), () =>
      useRightPanelStore.getState().syncFromLayout(threadRef, { open: true }),
    );
  }
  if (hidden.terminal) {
    openLayoutSurfaceAt(threadRef, layoutSurfacePlacement(chat, true), () =>
      useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true),
    );
  }
  if (focused) useLayoutStore.getState().focusTab(focused.id);
  // A navigation hide refits the remaining columns; returning restores the widths it borrowed.
  useLayoutStore.setState((state) => {
    let layout = state.layout;
    for (const column of hiddenColumns) {
      const location = findLayoutTabByContent(layout, column.content);
      if (!location) continue;
      const scale =
        column.cameraWidth && location.workspace.cameraWidth
          ? column.cameraWidth / location.workspace.cameraWidth
          : 1;
      layout = resizeLayoutColumn(layout, location.column.id, column.width * scale);
    }
    return { layout };
  });
}
