import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isShownUnderParent,
  resolveListedAncestorThreadRef,
} from "@t3tools/client-runtime/state/threads";
import type { SplitDisplayMode, StackNavigationProp } from "nitro-ui-navigation";

import type { TabRoutes } from "../routes.ts";

/** Where a screen currently sits inside a split navigator. */
export type SplitRole = "sidebar" | "detail" | "inspector" | "sheet";

export interface TabSplitLayoutState {
  readonly isCollapsed: boolean;
  readonly displayMode: Exclude<SplitDisplayMode, "automatic">;
  readonly hasInspector?: boolean;
  readonly isInspectorVisible?: boolean;
}

export interface TabSplitController {
  readonly isCollapsed: () => boolean;
  readonly displayMode: () => Exclude<SplitDisplayMode, "automatic">;
  readonly showSidebar: () => void;
  readonly hideSidebar: () => void;
  readonly hasInspector: () => boolean;
  readonly isInspectorVisible: () => boolean;
  readonly showInspector: () => void;
  readonly hideInspector: () => void;
  readonly toggleInspector: () => void;
}

const tabSplitLayouts = new Map<keyof TabRoutes, TabSplitLayoutState>();
const tabSplitControllers = new Map<keyof TabRoutes, TabSplitController>();
const tabSplitListeners = new Set<() => void>();

function notifyTabSplitListeners(): void {
  for (const listener of tabSplitListeners) listener();
}

/** Records the current native split layout for `tab` and notifies listeners (e.g. tab bar chrome). */
export function reportTabSplitLayout(tab: keyof TabRoutes, layout: TabSplitLayoutState): void {
  const prev = tabSplitLayouts.get(tab);
  if (
    prev !== undefined &&
    prev.isCollapsed === layout.isCollapsed &&
    prev.displayMode === layout.displayMode &&
    prev.hasInspector === layout.hasInspector &&
    prev.isInspectorVisible === layout.isInspectorVisible
  ) {
    return;
  }
  tabSplitLayouts.set(tab, layout);
  notifyTabSplitListeners();
}

/** Removes a tab's layout entry on unmount (e.g. tab reordering). */
export function clearTabSplitLayout(tab: keyof TabRoutes): void {
  const deletedLayout = tabSplitLayouts.delete(tab);
  const deletedController = tabSplitControllers.delete(tab);
  if (!deletedLayout && !deletedController) return;
  notifyTabSplitListeners();
}

export function getTabSplitLayout(tab: keyof TabRoutes): TabSplitLayoutState | null {
  return tabSplitLayouts.get(tab) ?? null;
}

export function registerTabSplitController(
  tab: keyof TabRoutes,
  controller: TabSplitController,
): void {
  tabSplitControllers.set(tab, controller);
}

export function unregisterTabSplitController(
  tab: keyof TabRoutes,
  controller: TabSplitController,
): void {
  if (tabSplitControllers.get(tab) === controller) {
    tabSplitControllers.delete(tab);
  }
}

export function getTabSplitController(tab: keyof TabRoutes): TabSplitController | null {
  return tabSplitControllers.get(tab) ?? null;
}

export function subscribeTabSplitLayout(listener: () => void): () => void {
  tabSplitListeners.add(listener);
  return () => {
    tabSplitListeners.delete(listener);
  };
}

export interface MountedInspectorState {
  readonly routeKey: string | null;
  readonly mountedKeys: ReadonlyArray<string>;
}

export const EMPTY_MOUNTED_INSPECTOR_STATE: MountedInspectorState = {
  routeKey: null,
  mountedKeys: [],
};

/**
 * Tracks which inspector pane keys stay mounted for the focused route so toggling the inspector
 * closed/open and switching between panes preserves React state and native scroll positions,
 * while switching routes resets cleanly and compact phones never mount any inspector panes.
 */
export function reconcileMountedInspectorPanes(
  current: MountedInspectorState,
  input: {
    readonly routeKey: string | null;
    readonly activeKey: string | null;
    readonly visible: boolean;
    readonly availableKeys: ReadonlyArray<string>;
  },
): MountedInspectorState {
  const { routeKey, activeKey, visible, availableKeys } = input;
  if (routeKey === null || availableKeys.length === 0) {
    if (current.mountedKeys.length === 0) return current;
    return { routeKey, mountedKeys: [] };
  }
  const available = new Set(availableKeys);
  const canMountActive = visible && activeKey !== null && available.has(activeKey);
  if (current.routeKey !== routeKey) {
    if (!canMountActive && current.mountedKeys.length === 0) return current;
    return { routeKey, mountedKeys: canMountActive ? [activeKey] : [] };
  }
  const kept = current.mountedKeys.filter((key) => available.has(key));
  const nextKeys = canMountActive && !kept.includes(activeKey) ? [...kept, activeKey] : kept;
  if (
    nextKeys.length === current.mountedKeys.length &&
    nextKeys.every((key, index) => key === current.mountedKeys[index])
  ) {
    return current;
  }
  return { routeKey, mountedKeys: nextKeys };
}

/** Minimum viewport width (pt) to host the side-by-side 3rd Inspector column; narrower windows present it in a bottom sheet. Matches apps/mobile's FILE_INSPECTOR_MIN_VIEWPORT_WIDTH. */
export const FILE_INSPECTOR_MIN_VIEWPORT_WIDTH = 820;

export interface InspectorVisibilityState {
  /** Root detail route key (`base[1]?.key ?? null`) the inspector was opened under; a different one resets visibility. */
  readonly rootDetailKey: string | null;
  /** Whether the user (or an active pushed route's auto-reveal) wants the 3rd inspector column shown. */
  readonly showsColumn: boolean;
  /** Route key for which the user opened the inspector bottom sheet on a narrow/compact viewport. */
  readonly sheetRouteKey: string | null;
  /** Route key whose `revealKey` auto-opened `showsColumn`, so popping it does not open a parent's default pane. */
  readonly autoRevealedRouteKey: string | null;
}

export const EMPTY_INSPECTOR_VISIBILITY_STATE: InspectorVisibilityState = {
  rootDetailKey: null,
  showsColumn: false,
  sheetRouteKey: null,
  autoRevealedRouteKey: null,
};

/**
 * Reconciles inspector visibility across navigation and posture changes: root detail switches reset
 * visibility, in-detail pushes/pops preserve `showsColumn`, and expanding promotes sheets to column.
 */
export function reconcileInspectorVisibility(
  current: InspectorVisibilityState,
  input: {
    readonly rootDetailKey: string | null;
    readonly baseRouteKeys: ReadonlySet<string>;
    readonly inspectorColumnSupported: boolean;
  },
): InspectorVisibilityState {
  if (current.rootDetailKey !== input.rootDetailKey) {
    // Nothing to reset. A navigator opened on a nested screen gets a new key for that route on
    // every render until it commits, so following the key here would re-render without end.
    if (
      !current.showsColumn &&
      current.sheetRouteKey === null &&
      current.autoRevealedRouteKey === null
    ) {
      return current;
    }
    return {
      rootDetailKey: input.rootDetailKey,
      showsColumn: false,
      sheetRouteKey: null,
      autoRevealedRouteKey: null,
    };
  }
  let showsColumn = current.showsColumn;
  let sheetRouteKey = current.sheetRouteKey;
  let autoRevealedRouteKey = current.autoRevealedRouteKey;

  if (autoRevealedRouteKey !== null && !input.baseRouteKeys.has(autoRevealedRouteKey)) {
    showsColumn = false;
    autoRevealedRouteKey = null;
  }
  if (
    sheetRouteKey !== null &&
    (input.inspectorColumnSupported || !input.baseRouteKeys.has(sheetRouteKey))
  ) {
    sheetRouteKey = null;
  }
  if (
    showsColumn === current.showsColumn &&
    sheetRouteKey === current.sheetRouteKey &&
    autoRevealedRouteKey === current.autoRevealedRouteKey
  ) {
    return current;
  }
  return {
    rootDetailKey: current.rootDetailKey,
    showsColumn,
    sheetRouteKey,
    autoRevealedRouteKey,
  };
}

/** User-initiated inspector open: docks in the 3rd column when wide, or opens a sheet for `focusedKey` when narrow. */
export function openInspectorVisibility(
  current: InspectorVisibilityState,
  input: {
    readonly rootDetailKey: string | null;
    readonly focusedKey: string | null;
    readonly inspectorColumnSupported: boolean;
  },
): InspectorVisibilityState {
  return {
    rootDetailKey: input.rootDetailKey,
    showsColumn: true,
    sheetRouteKey: input.inspectorColumnSupported ? null : input.focusedKey,
    autoRevealedRouteKey: null,
  };
}

/** Explicit inspector close (close button, toggle, sheet swipe-dismiss, or sidebar taking inspector's place). */
export function closeInspectorVisibility(
  current: InspectorVisibilityState,
): InspectorVisibilityState {
  if (
    !current.showsColumn &&
    current.sheetRouteKey === null &&
    current.autoRevealedRouteKey === null
  ) {
    return current;
  }
  return {
    rootDetailKey: current.rootDetailKey,
    showsColumn: false,
    sheetRouteKey: null,
    autoRevealedRouteKey: null,
  };
}

/** Auto-reveals the inspector column for `routeKey` without clobbering an already-open user inspector. */
export function autoRevealInspectorVisibility(
  current: InspectorVisibilityState,
  input: { readonly rootDetailKey: string | null; readonly routeKey: string },
): InspectorVisibilityState {
  if (current.showsColumn) return current;
  return {
    rootDetailKey: input.rootDetailKey,
    showsColumn: true,
    sheetRouteKey: current.sheetRouteKey,
    autoRevealedRouteKey: input.routeKey,
  };
}

/**
 * Whether the split navigator has enough width to dock the Inspector as a side-by-side 3rd column.
 * Narrower expanded poses (e.g. iPhone Duo unfolded portrait) and collapsed poses present it as a sheet.
 */
export function supportsInspectorColumn(input: {
  readonly isCollapsed: boolean;
  readonly containerWidth: number;
  readonly fallback: boolean;
}): boolean {
  if (input.isCollapsed) return false;
  if (input.containerWidth > 0) {
    return input.containerWidth >= FILE_INSPECTOR_MIN_VIEWPORT_WIDTH;
  }
  return input.fallback;
}

/**
 * Whether an inspector config's `revealKey` should auto-open the inspector column for `routeKey`.
 * Never auto-reveals when collapsed (compact phones), and reveals at most once per `(routeKey, revealKey)`.
 */
export function shouldAutoRevealInspector(input: {
  readonly isCollapsed: boolean;
  readonly routeKey: string | undefined;
  readonly revealKey: string | undefined;
  readonly revealedByRoute: ReadonlyMap<string, string>;
}): boolean {
  if (input.isCollapsed || input.routeKey === undefined || input.revealKey === undefined) {
    return false;
  }
  return input.revealedByRoute.get(input.routeKey) !== input.revealKey;
}

/**
 * Computes whether the floating/bottom tab bar should be hidden for the active tab.
 * Compact stacks hide it whenever a non-sheet screen is pushed; expanded split views keep it
 * visible (on iOS, hiding it only when the user collapses the sidebar into detail-only mode).
 */
export function shouldHideComposeTabBar(input: {
  readonly platform: "ios" | "android";
  readonly splitLayout: TabSplitLayoutState | null;
  readonly visibleBaseRouteCount: number;
}): boolean {
  if (input.splitLayout !== null && !input.splitLayout.isCollapsed) {
    return input.platform === "ios" && input.splitLayout.displayMode === "detailOnly";
  }
  return input.visibleBaseRouteCount > 1;
}

interface SelectableNavigation {
  readonly dispatch: (action: {
    readonly type: "SHOW_DETAIL";
    readonly payload: { readonly name: string; readonly params?: object };
  }) => void;
  readonly push: (screen: never, params?: never) => void;
}

/**
 * Opens `screen` as the active detail when called from a split sidebar (replacing any prior detail
 * cleanly, or keeping an already-open route with the same `getId`), and pushes when drilling in
 * from a detail or overflow screen so Back returns.
 */
export function selectSplitDetail<
  ParamList extends Record<string, object | undefined>,
  RouteName extends keyof ParamList & string,
>(
  navigation: Pick<StackNavigationProp<ParamList>, "dispatch" | "push">,
  role: SplitRole | null,
  ...args: undefined extends ParamList[RouteName]
    ? [screen: RouteName, params?: ParamList[RouteName]]
    : [screen: RouteName, params: ParamList[RouteName]]
): void {
  const [name, params] = args;
  const nav = navigation as unknown as SelectableNavigation;
  if (role === "sidebar") {
    nav.dispatch({
      type: "SHOW_DETAIL",
      payload: params === undefined ? { name } : { name, params },
    });
    return;
  }
  nav.push(name as never, params as never);
}

/**
 * Resolves the sidebar row key (`environmentId:threadId`) that represents `openThreadKey`.
 * Subagents, side chats, and remote delegated tasks resolve to their nearest listed ancestor.
 */
export function resolveSidebarRowThreadKey(
  openThreadKey: string | null,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
  >[],
): string | null {
  if (openThreadKey === null) return null;
  const openThreadRef = parseScopedThreadKey(openThreadKey);
  if (openThreadRef === null) return openThreadKey;
  return scopedThreadKey(resolveListedAncestorThreadRef(openThreadRef, threads));
}

/**
 * Removes threads that live under a listed parent (including remote delegates whose parent is
 * known live while another environment's steady rows are held). Returns `shells` unchanged when
 * nothing is excluded.
 */
export function filterDelegatedNavigationShells<
  T extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "lineage">,
>(shells: readonly T[], delegatedUnderParent: ReadonlySet<string>): readonly T[] {
  if (delegatedUnderParent.size === 0) return shells;
  let filtered: T[] | null = null;
  for (let index = 0; index < shells.length; index += 1) {
    const thread = shells[index]!;
    if (
      isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      )
    ) {
      if (filtered === null) filtered = shells.slice(0, index);
      continue;
    }
    if (filtered !== null) filtered.push(thread);
  }
  return filtered ?? shells;
}
