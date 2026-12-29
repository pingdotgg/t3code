import { msg, type Msg } from "gt-i18n";

export const NAVIGATION_TAB_ORDER = [
  "threads",
  "messaging",
  "bots",
  "pullRequests",
  "usage",
  "issues",
] as const;
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number];

/** Maximum customizable tabs shown in the bottom bar beside Settings (total 4 tabs + compose). */
export const DEFAULT_NAVIGATION_TAB_CAPACITY = 3;

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  messaging: msg({ context: "navigation tab, team chat channels and direct messages" })`Ping`,
  bots: msg({ context: "navigation tab, the user's AI bots" })`Bots`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
};

export const NAVIGATION_TAB_SETTINGS_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  messaging: msg({ context: "navigation tab, team chat channels and direct messages" })`Ping`,
  bots: msg({ context: "navigation tab, the user's AI bots" })`Bots`,
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
};

export function isNavigationTab(value: unknown): value is NavigationTab {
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
  if (from === -1) return order;
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(saved?: readonly unknown[]): readonly NavigationTab[] {
  return [...new Set(saved?.filter(isNavigationTab) ?? [])];
}

const ACCOUNT_TABS = ["messaging", "bots"] as const;
export type AccountTab = (typeof ACCOUNT_TABS)[number];

/** Tabs left out: the ones hidden in Settings, and account tabs with nothing behind them. */
export function unavailableNavigationTabs(
  hidden: readonly unknown[] | undefined,
  accessible: readonly unknown[],
): readonly NavigationTab[] {
  return resolveHiddenNavigationTabs([
    ...(hidden ?? []),
    ...ACCOUNT_TABS.filter((tab) => !accessible.includes(tab)),
  ]);
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
): readonly NavigationTab[] {
  const hidden = resolveHiddenNavigationTabs(saved);
  return hidden.includes(tab) ? hidden.filter((candidate) => candidate !== tab) : [...hidden, tab];
}

export function enabledNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
): readonly NavigationTab[] {
  const excluded = resolveHiddenNavigationTabs(hidden);
  return resolveNavigationTabOrder(saved).filter((tab) => !excluded.includes(tab));
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = DEFAULT_NAVIGATION_TAB_CAPACITY,
): readonly NavigationTab[] {
  return enabledNavigationTabs(saved, hidden).slice(0, capacity);
}

export function overflowNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = DEFAULT_NAVIGATION_TAB_CAPACITY,
): readonly NavigationTab[] {
  return enabledNavigationTabs(saved, hidden).slice(capacity);
}
