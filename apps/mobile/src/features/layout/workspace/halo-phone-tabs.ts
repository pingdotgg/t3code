import type { NavigationTab } from "./navigation-tab-order";

/**
 * Halo's iPhone tabs, in slot order. Pull requests and issues share one slot and open from the
 * Workspace page, so the bar never shows them.
 */
export const HALO_PHONE_TAB_ORDER = [
  "workspace",
  "threads",
  "pullRequests",
  "issues",
  "usage",
] as const satisfies readonly NavigationTab[];

export type HaloDockTab = "workspace" | "threads" | "settings" | "usage";

/** The order the iPhone bar draws its tabs in. */
export const HALO_PHONE_DOCK_TABS: readonly HaloDockTab[] = [
  "workspace",
  "threads",
  "settings",
  "usage",
];

export const HALO_TAB_ROW_HEIGHT = 48;

/** The iPhone tab bar's full height; its row dips partly into the home indicator's inset. */
export function haloTabBarHeight(bottomInset: number) {
  return HALO_TAB_ROW_HEIGHT + Math.max(bottomInset - 12, 8);
}

/** The bar item to highlight: pages opened from the Workspace page keep Workspace selected. */
export function haloDockSelection(selected: NavigationTab, settingsOpen: boolean): HaloDockTab {
  if (settingsOpen) return "settings";
  if (selected === "threads" || selected === "usage") return selected;
  return "workspace";
}

/** Whether a selected tab is one the Workspace page opened, which shows a way back to it. */
export function haloOpenedFromWorkspace(selected: NavigationTab) {
  return selected === "pullRequests" || selected === "issues";
}

const MOVED_SETTINGS_PAGES = [
  "SettingsUsage",
  "SettingsScheduledTasks",
  "SettingsPermissions",
  "SettingsProjectOverview",
  "SettingsEnvironmentSourceControl",
  "SettingsWorktrees",
] as const;

/** Whether a Settings page left the iPhone Settings list for the Workspace or Usage tab. */
export function isHaloMovedSettingsPage(
  name: string,
): name is (typeof MOVED_SETTINGS_PAGES)[number] {
  return (MOVED_SETTINGS_PAGES as readonly string[]).includes(name);
}

/** Settings pages the iPhone tabs hold instead of the Settings list; their links open over Home. */
export function isHaloWorkspaceLinkPage(name: string) {
  return isHaloMovedSettingsPage(name) || name === "SettingsScheduledTaskNew";
}

/** Home's params for an iPhone Usage link; the Usage tab reads `tab` for the view it opens on. */
export interface HaloUsageLinkParams {
  readonly haloTab: "usage";
  readonly tab?: string;
  readonly tabRequestId: number;
}

export function isHaloUsageLinkParams(params: unknown): params is HaloUsageLinkParams {
  return (
    typeof params === "object" &&
    params !== null &&
    "haloTab" in params &&
    params.haloTab === "usage"
  );
}
