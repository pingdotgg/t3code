import type { SplitDisplayMode, StackNavigationProp } from "nitro-ui-navigation";

import type { TabRoutes } from "../routes.ts";

/** Where a screen currently sits inside a split navigator. */
export type SplitRole = "sidebar" | "detail" | "sheet";

export interface TabSplitLayoutState {
  readonly isCollapsed: boolean;
  readonly displayMode: Exclude<SplitDisplayMode, "automatic">;
}

const tabSplitLayouts = new Map<keyof TabRoutes, TabSplitLayoutState>();
const tabSplitListeners = new Set<() => void>();

/** Records the current native split layout for `tab` and notifies listeners (e.g. tab bar chrome). */
export function reportTabSplitLayout(tab: keyof TabRoutes, layout: TabSplitLayoutState): void {
  const prev = tabSplitLayouts.get(tab);
  if (
    prev !== undefined &&
    prev.isCollapsed === layout.isCollapsed &&
    prev.displayMode === layout.displayMode
  ) {
    return;
  }
  tabSplitLayouts.set(tab, layout);
  for (const listener of tabSplitListeners) listener();
}

/** Removes a tab's layout entry on unmount (e.g. tab reordering). */
export function clearTabSplitLayout(tab: keyof TabRoutes): void {
  if (!tabSplitLayouts.delete(tab)) return;
  for (const listener of tabSplitListeners) listener();
}

export function getTabSplitLayout(tab: keyof TabRoutes): TabSplitLayoutState | null {
  return tabSplitLayouts.get(tab) ?? null;
}

export function subscribeTabSplitLayout(listener: () => void): () => void {
  tabSplitListeners.add(listener);
  return () => {
    tabSplitListeners.delete(listener);
  };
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
