import { StackActions, type NavigationState } from "@react-navigation/native";

import { workspaceUsesPhoneDrawer } from "../layout/workspace/workspace-selection-store";

/** Pages the iPhone Workspace and Usage tabs hold instead of the Settings list. */
export type HaloWorkspacePage =
  | "AgentActivity"
  | "SettingsPermissions"
  | "SettingsScheduledTasks"
  | "SettingsProjectOverview"
  | "SettingsEnvironmentSourceControl"
  | "SettingsWorktrees"
  | "SettingsUsage";

// Method syntax keeps any screen's or the container's navigation assignable.
interface PageNavigation {
  dispatch(action: ReturnType<typeof StackActions.push>): void;
  getParent(): PageNavigation | undefined;
  getState(): NavigationState | undefined;
  getRootState?(): NavigationState | undefined;
}

function topRouteName(navigation: PageNavigation) {
  let root = navigation;
  for (let parent = root.getParent(); parent; parent = root.getParent()) root = parent;
  const state = root.getRootState?.() ?? root.getState();
  return state?.routes[state.index]?.name;
}

/** Pushes a page over the tabs, so Back returns to where it was opened rather than to Settings. */
export function pushHaloWorkspacePage(navigation: PageNavigation, page: HaloWorkspacePage) {
  // A quick second tap would stack the page twice.
  if (topRouteName(navigation) === page) return;
  navigation.dispatch(StackActions.push(page));
}

/** On iPhone, opens a page that left the Settings list; elsewhere returns false. */
export function openHaloWorkspacePage(navigation: PageNavigation, page: HaloWorkspacePage) {
  // A split view keeps these pages under the Settings list beside it.
  if (!workspaceUsesPhoneDrawer()) return false;
  pushHaloWorkspacePage(navigation, page);
  return true;
}
