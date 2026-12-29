import { msg, type Msg } from "gt-react-native";

export const NAVIGATION_TAB_ORDER = [
  "threads",
  "messaging",
  "bots",
  "pullRequests",
  "issues",
  "usage",
] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number] | UnlistedTab;

/** One page each, rather than a list paired with a detail column. */
const PAGE_TABS = ["usage", "workflows", "messaging", "bots"] as const;
export type PageTab = (typeof PAGE_TABS)[number];

export function isPageTab(value: unknown): value is PageTab {
  return PAGE_TABS.some((tab) => tab === value);
}

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

/**
 * The destinations that get a labeled slot in the bottom row. Everything else (pull requests,
 * issues, usage) lives on the More page, so the row stays a few clear places that never shift
 * under the thumb. Work joins this list when its screen ships.
 */
export const BOTTOM_ROW_TABS = ["threads", "messaging", "bots"] as const;
export type BottomRowTab = (typeof BOTTOM_ROW_TABS)[number];

export type Place = NavigationTab | "settings" | "work";

export const PLACE_ENABLED: Readonly<Record<Place, boolean>> = {
  threads: true,
  messaging: true,
  bots: true,
  work: true,
  pullRequests: true,
  issues: true,
  usage: true,
  settings: true,
  workflows: false,
};

function inBottomRow(tab: NavigationTab): tab is BottomRowTab {
  return BOTTOM_ROW_TABS.some((candidate) => candidate === tab);
}

export function workspacePlaces(tabs: readonly NavigationTab[], access = PLACE_ENABLED): Place[] {
  const places: Place[] = tabs.filter((tab) => access[tab]);
  const lastPrimary = places.findLastIndex((place) => BOTTOM_ROW_TABS.some((tab) => tab === place));
  if (access.work) places.splice(lastPrimary + 1, 0, "work");
  if (access.settings) places.push("settings");
  return places;
}

export function selectedPlace(tab: NavigationTab, route?: string): Place {
  if (route?.startsWith("Settings")) return "settings";
  if (route === "Thread") return "threads";
  return tab;
}

export function navigationCustomizationAvailable(
  registeredSections: number = NAVIGATION_TAB_ORDER.length - 1,
) {
  return registeredSections > 4;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  messaging: msg({ context: "navigation tab, team chat channels and direct messages" })`Ping`,
  bots: msg({ context: "navigation tab, the user's AI bots" })`Bots`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`Pulls`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
};

function isNavigationTab(value: unknown): value is NavigationTab {
  return NAVIGATION_TAB_ORDER.some((tab) => tab === value);
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(saved?: readonly unknown[]): readonly NavigationTab[] {
  if (!saved?.length) return NAVIGATION_TAB_ORDER;
  return [...new Set([...saved.filter(isNavigationTab), ...NAVIGATION_TAB_ORDER])];
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved)];
  const from = order.indexOf(tab);
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(saved?: readonly unknown[]): readonly NavigationTab[] {
  return [...new Set(saved?.filter(isNavigationTab) ?? [])];
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
) {
  const hidden = resolveHiddenNavigationTabs(saved);
  return hidden.includes(tab) ? hidden.filter((candidate) => candidate !== tab) : [...hidden, tab];
}

export function enabledNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  const excluded = resolveHiddenNavigationTabs(hidden);
  return resolveNavigationTabOrder(saved).filter(
    (tab) => PLACE_ENABLED[tab] && !excluded.includes(tab),
  );
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = 4,
): readonly NavigationTab[] {
  return enabledNavigationTabs(saved, hidden).filter(inBottomRow).slice(0, capacity);
}

/** Enabled destinations that are not in the bottom row; the More page lists them. */
export function overflowNavigationTabs(saved?: readonly unknown[], hidden?: readonly unknown[]) {
  return enabledNavigationTabs(saved, hidden).filter((tab) => !inBottomRow(tab));
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden?: readonly unknown[],
  capacity = 4,
): NavigationTab | "settings" {
  return settingsOpen || !visibleNavigationTabs(saved, hidden, capacity).includes(selected)
    ? "settings"
    : selected;
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
) {
  const enabled = enabledNavigationTabs(saved, hidden);
  return enabled.includes(selected) ? selected : enabled[0];
}
