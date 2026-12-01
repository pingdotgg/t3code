import type { NavigationState } from "@react-navigation/native";
import { androidWorkspaceNavigationState } from "../../../lib/android-workspace-navigation";
import {
  isSettingsRoute,
  settingsNavigationState,
  settingsOpenIn,
} from "../../settings/settings-navigation";
import type { WorkspaceTab } from "./workspace-tabs-state";
import { rememberedSettingsPage, workspaceSelectionsIn } from "./workspace-tab-navigation";

/** Settings joins the two list tabs as a top-level Android destination. */
export type AndroidWorkspaceNavigationTab = WorkspaceTab | "settings";

const WORKSPACE_ROUTES = new Set(["Home", "Thread", "PullRequest", "Issue"]);

/** The Settings tab resets over Home alone so stale chat and PR history is dropped. */
export function androidWorkspaceTabNavigationState(
  state: NavigationState,
  tab: AndroidWorkspaceNavigationTab,
  columns = false,
) {
  const home = androidWorkspaceNavigationState(state);
  if (tab !== "settings") return home;
  const page = columns
    ? rememberedSettingsPage(workspaceSelectionsIn(state.routes, {}))
    : undefined;
  const current = state.routes.find((route) => route.name === page);
  return settingsNavigationState(state, page, current?.params);
}

/**
 * Without columns, Home draws the Settings tab as a retained pane: its list, and the Settings pages
 * right above it on a stack of their own. The root stack can't keep the list mounted itself, since
 * a native stack screen that was shown can never become preloaded. Routes above them stay there.
 */
export function androidSettingsStack<Route extends { readonly name: string }>(
  routes: readonly Route[],
) {
  const [home, list] = routes;
  if (home?.name !== "Home" || list?.name !== "Settings") {
    return { stack: [...routes], settingsPages: null };
  }
  let end = 2;
  while (end < routes.length && isSettingsRoute(routes[end]!.name)) end += 1;
  return { stack: [home, ...routes.slice(end)], settingsPages: routes.slice(2, end) };
}

/** Settings stays selected while one of its pages is the topmost workspace route. */
export function androidWorkspaceSettingsOpen(state: NavigationState): boolean {
  return settingsOpenIn(
    state.routes
      .slice(0, state.index + 1)
      .filter((route) => WORKSPACE_ROUTES.has(route.name) || isSettingsRoute(route.name)),
  );
}
