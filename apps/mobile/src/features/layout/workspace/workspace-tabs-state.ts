import { Atom } from "effect/reactivity";
import {
  NAVIGATION_TAB_ORDER,
  navigationCustomizationAvailable,
  resolveNavigationTabOrder,
  type NavigationTab,
} from "./navigation-tab-order";

export function resolveWorkspaceTabOrder(
  saved: readonly unknown[] | undefined,
  // Bot and Requirements are mutually exclusive, so the bar always registers one fewer section.
  _botEnabled = false,
) {
  const registeredSections = NAVIGATION_TAB_ORDER.length - 1;
  return navigationCustomizationAvailable(registeredSections)
    ? resolveNavigationTabOrder(saved)
    : NAVIGATION_TAB_ORDER;
}

export type WorkspaceTab = NavigationTab;
/** Lists with their own search: the searchable tabs and the Settings list. */
export type WorkspaceSearchTab = WorkspaceTab | "settings";
export type WorkspaceSearchMode = "resting" | "active" | "expanded";

/** Settings, Chats, pull requests and issues pair a list with a detail column; the others are one page. */
export function workspaceUsesColumns(tab: WorkspaceTab, settingsOpen = false) {
  return (
    settingsOpen ||
    (tab !== "bot" && tab !== "usage" && tab !== "requirements" && tab !== "workflows")
  );
}

export interface WorkspaceTabState {
  readonly query: string;
  readonly searchMode: WorkspaceSearchMode;
  readonly scrollOffset: number;
  readonly searchEntryOffset: number;
}

export interface WorkspaceTabsState {
  readonly selectedTab: WorkspaceTab;
  readonly selectionRevision: number;
  readonly tabs: Readonly<Record<WorkspaceSearchTab, WorkspaceTabState>>;
}

/**
 * The tab state as a slot for `tab` sees it: live, except that its own tab stays selected, so a
 * retained iOS slot keeps rendering its own page after the user switches away.
 */
export function pinnedWorkspaceTabsAtom(base: Atom.Atom<WorkspaceTabsState>, tab: WorkspaceTab) {
  return Atom.make((get) => ({ ...get(base), selectedTab: tab }));
}

function emptyTab(): WorkspaceTabState {
  return { query: "", searchMode: "resting", scrollOffset: 0, searchEntryOffset: 0 };
}

/** The list a workspace page belongs to. */
export function workspaceTabOf(routeName: string | undefined): WorkspaceTab {
  if (routeName === "Issue") return "issues";
  return routeName === "PullRequest"
    ? "pullRequests"
    : routeName === "Requirements" ||
        routeName === "WorkItems" ||
        routeName === "IssueDetail" ||
        routeName === "IssueCreate"
      ? "requirements"
      : "threads";
}

export function initialWorkspaceTabsState(
  selectedTab: WorkspaceTab = "threads",
): WorkspaceTabsState {
  return {
    selectedTab,
    selectionRevision: 0,
    tabs: {
      threads: emptyTab(),
      bot: emptyTab(),
      requirements: emptyTab(),
      pullRequests: emptyTab(),
      issues: emptyTab(),
      workflows: emptyTab(),
      usage: emptyTab(),
      settings: emptyTab(),
    },
  };
}

export type WorkspaceTabsAction =
  | { readonly type: "select"; readonly tab: WorkspaceTab }
  | { readonly type: "search"; readonly tab?: WorkspaceSearchTab }
  | { readonly type: "query"; readonly query: string; readonly tab?: WorkspaceSearchTab }
  | { readonly type: "expand"; readonly tab?: WorkspaceSearchTab }
  | { readonly type: "cancel"; readonly tab?: WorkspaceSearchTab; readonly scrollToTop?: boolean }
  | { readonly type: "scroll"; readonly tab: WorkspaceSearchTab; readonly offset: number };

export function workspaceTabsReducer(
  state: WorkspaceTabsState,
  action: WorkspaceTabsAction,
): WorkspaceTabsState {
  if (action.type === "select")
    return action.tab === state.selectedTab
      ? state
      : {
          ...state,
          selectedTab: action.tab,
          selectionRevision: state.selectionRevision + 1,
        };
  const tab = action.tab ?? state.selectedTab;
  if (tab === "bot" || tab === "usage" || tab === "requirements" || tab === "workflows")
    return state;
  const current = state.tabs[tab];
  let next: WorkspaceTabState;
  switch (action.type) {
    case "search":
      next = {
        ...current,
        searchMode: "active",
        searchEntryOffset:
          current.searchMode === "resting" ? current.scrollOffset : current.searchEntryOffset,
      };
      break;
    case "query":
      next = { ...current, query: action.query };
      break;
    case "expand":
      if (current.searchMode === "resting") return state;
      next = { ...current, searchMode: "expanded" };
      break;
    case "cancel":
      next = {
        ...current,
        query: "",
        searchMode: "resting",
        scrollOffset: action.scrollToTop ? 0 : current.searchEntryOffset,
        searchEntryOffset: action.scrollToTop ? 0 : current.searchEntryOffset,
      };
      break;
    case "scroll":
      if (current.scrollOffset === action.offset) return state;
      next = { ...current, scrollOffset: action.offset };
      break;
  }
  return { ...state, tabs: { ...state.tabs, [tab]: next } };
}

/**
 * iOS 27's integrated search X closes the field with only a blur, leaving `expanded`.
 * An empty one has nothing to restore, except where the caller keeps it open (the Duo).
 */
export function shouldRestoreNativeSearch(tab: WorkspaceTabState, keepsEmptySearchOpen: boolean) {
  if (tab.searchMode === "resting") return false;
  return tab.searchMode === "active" || tab.query !== "" || keepsEmptySearchOpen;
}

export const WORKSPACE_TOOLBAR = { height: 48, edge: 16, gap: 8 };
export const WORKSPACE_DOCK = { height: 48, tabsWidth: 176, gap: 12, bottomGap: 6 };

export function workspaceDockBottomClearance(input: {
  readonly bottomInset: number;
  readonly keyboardHeight: number;
}) {
  return 64 + Math.max(input.bottomInset, input.keyboardHeight) + 16;
}

export function workspaceSearchBottomClearance(input: {
  readonly bottomInset: number;
  readonly bottomBarInset?: number;
  readonly keyboardHeight: number;
}) {
  const bottom = input.bottomBarInset ?? Math.max(input.bottomInset, 12);
  // AboveKeyboard lifts the field to an 8-point gap above the keyboard.
  return (
    Math.max(bottom, input.keyboardHeight > 0 ? input.keyboardHeight + 8 : 0) +
    WORKSPACE_TOOLBAR.height +
    16
  );
}

export const NATIVE_WORKSPACE_TAB_SLOTS = [
  "first",
  "second",
  "third",
  "fourth",
  "settings",
] as const;

export function workspaceTabForNativeSlot(order: readonly WorkspaceTab[], slot: string) {
  if (slot === "settings") return "settings";
  const index = NATIVE_WORKSPACE_TAB_SLOTS.findIndex((candidate) => candidate === slot);
  return order[index] ?? null;
}
