import type { NavigationState, PartialState } from "@react-navigation/native";

import {
  dispatchRootStackReset,
  resetRootStack,
  rootStackState,
  type RootStackNavigation,
} from "../../lib/root-stack-reset";

import {
  isHaloUsageLinkParams,
  isHaloWorkspaceLinkPage,
  type HaloUsageLinkParams,
} from "../layout/workspace/halo-phone-tabs";

type RootParams = ReactNavigation.RootParamList;

/** Settings routes that open as modals over whatever is on screen, not as Settings pages. */
const SETTINGS_MODAL_ROUTES = new Set(["SettingsLegal", "SettingsAuth", "SettingsWaitlist"]);

/** Root routes that make up the Settings tab: its list and the pages it opens. */
export type SettingsRouteName = Exclude<
  Extract<keyof RootParams, `Settings${string}`>,
  "SettingsLegal" | "SettingsAuth" | "SettingsWaitlist"
>;

/** A page in the Settings tab's detail column. */
export type SettingsPageName = Exclude<SettingsRouteName, "Settings">;

export function isSettingsRoute(name: string): boolean {
  return name.startsWith("Settings") && !SETTINGS_MODAL_ROUTES.has(name);
}

/**
 * Settings is open while its `Settings` route is under the topmost workspace page and that
 * page is a Settings page. A Settings page pushed without it, such as a usage account opened
 * from the Usage tab, stays a detail of the current tab.
 */
export function settingsOpenIn(workspaceRoutes: readonly { readonly name: string }[]): boolean {
  return (
    workspaceRoutes.some((route) => route.name === "Settings") &&
    isSettingsRoute(workspaceRoutes.at(-1)?.name ?? "")
  );
}

let nextUsageTabRequestId = 0;

/** Home's params for an iPhone Usage link; a fresh request id lets a repeated link apply again. */
function usageTabLinkParams(params: object | undefined): HaloUsageLinkParams {
  const tabRequestId = ++nextUsageTabRequestId;
  return { ...params, haloTab: "usage", tabRequestId };
}

export interface SettingsLinkOptions {
  /** On iPhone, Usage links open the Usage tab and the Workspace tab's pages open over Home. */
  readonly phoneTabs?: boolean;
}

/**
 * A `settings/...` link names only its page, so put the Settings tab's route under it. A bare
 * `settings` link opens `page` beside the list when the window has columns.
 */
export function restoreSettingsLinkState(
  state: PartialState<NavigationState> | undefined,
  page: SettingsPageName | undefined,
  options?: SettingsLinkOptions,
) {
  if (!state) return state;
  const routes = [...state.routes];
  const list = routes.findIndex((route) => route.name === "Settings");
  const first = routes.findIndex((route) => isSettingsRoute(route.name));
  if (first < 0) return state;
  const top = routes.at(-1);
  if (options?.phoneTabs && list < 0 && top?.name === "SettingsUsage") {
    return {
      ...state,
      index: 0,
      routes: [{ name: "Home", params: usageTabLinkParams(top.params) }],
    };
  }
  if (options?.phoneTabs && list < 0 && top && isHaloWorkspaceLinkPage(top.name)) {
    const nextRoutes = routes.slice(0, -1);
    if (!nextRoutes.some((route) => route.name === "Home")) {
      nextRoutes.unshift({ name: "Home" });
    }
    nextRoutes.push(top);
    return { ...state, index: nextRoutes.length - 1, routes: nextRoutes };
  }
  if (list < 0) routes.splice(first, 0, { name: "Settings" });
  if (page && top?.name === "Settings") routes.push({ name: page });
  return routes.length === state.routes.length
    ? state
    : { ...state, index: routes.length - 1, routes };
}

type SettingsPageArgs<Name extends SettingsPageName> = undefined extends RootParams[Name]
  ? [params?: RootParams[Name]]
  : [params: RootParams[Name]];

type RouteLike = { readonly name: string; readonly key?: string; readonly params?: object };

/**
 * Settings pages sit on the root stack above Home, under a `Settings` route that keeps the
 * Settings list as the workspace's primary content. Opening a page replaces whatever was above
 * Home, so the tab always starts from its list and Back returns there. Routes already on screen
 * keep their keys, so reopening the open page doesn't rebuild it.
 */
export function settingsNavigationState<State extends { readonly routes: readonly RouteLike[] }>(
  state: State,
  page: SettingsPageName | undefined,
  params?: object,
  key?: string,
) {
  const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
  const list = state.routes.find((route) => route.name === "Settings") ?? { name: "Settings" };
  const current = page
    ? state.routes.find(
        (route) => route.name === page && JSON.stringify(route.params) === JSON.stringify(params),
      )
    : undefined;
  const routes = [
    home,
    list,
    ...(page ? [current ?? (key ? { key, name: page, params } : { name: page, params })] : []),
  ];
  return { ...state, index: routes.length - 1, routes };
}

/**
 * A Settings link opened while the app runs resets the root stack the way the Settings tab
 * does. React Navigation's default action pushes the linked route over whatever is open.
 */
export function settingsLinkAction(
  link: PartialState<NavigationState>,
  current: NavigationState | undefined,
  options?: SettingsLinkOptions,
) {
  const top = link.routes.at(-1);
  // restoreSettingsLinkState has already turned an iPhone Usage link into Home with these params.
  if (options?.phoneTabs && current && top?.name === "Home" && isHaloUsageLinkParams(top.params)) {
    const home = current.routes.find((route) => route.name === "Home") ?? { name: "Home" };
    const routes = [{ ...home, params: top.params }];
    return {
      type: "RESET" as const,
      payload: { ...current, index: 0, routes },
      target: current.key,
    };
  }
  if (!current || !top || top.state || !isSettingsRoute(top.name)) return undefined;
  if (options?.phoneTabs && isHaloWorkspaceLinkPage(top.name)) {
    const activeRoutes = current.routes.slice(0, current.index + 1);
    const home = activeRoutes.find((route) => route.name === "Home") ?? { name: "Home" };
    const existingPage = activeRoutes.find((route) => route.name === top.name);
    const baseCandidates = existingPage
      ? activeRoutes.slice(0, activeRoutes.indexOf(existingPage))
      : activeRoutes;
    const base =
      baseCandidates.length === 2 &&
      baseCandidates[0]?.name === "Home" &&
      baseCandidates[1]?.name === "Thread"
        ? baseCandidates
        : [home];
    const page = existingPage
      ? { key: existingPage.key, name: top.name, params: top.params }
      : { name: top.name, params: top.params };
    const routes = [...base, page];
    return {
      type: "RESET" as const,
      payload: { ...current, index: routes.length - 1, routes },
      target: current.key,
    };
  }
  const page = top.name === "Settings" ? undefined : (top.name as SettingsPageName);
  return {
    type: "RESET" as const,
    payload: settingsNavigationState(current, page, top.params),
    target: current.key,
  };
}

/** Opens one Settings page in the Settings tab, from anywhere outside it. */
export function openSettings<Name extends SettingsPageName>(
  navigation: RootStackNavigation,
  page: Name,
  ...[params]: SettingsPageArgs<Name>
) {
  resetRootStack(navigation, (state) => settingsNavigationState(state, page, params));
}

/**
 * Closes a Settings page that finished its job. The first page beside the list is replaced with
 * `fallback` when the window has columns, since going back would leave the detail column empty.
 */
export function leaveSettingsPage(
  navigation: RootStackNavigation & { readonly goBack: () => void },
  columns: boolean,
  fallback: SettingsPageName,
) {
  const state = rootStackState(navigation);
  const below = state?.routes[state.index - 1];
  if (state && columns && below?.name === "Settings") {
    dispatchRootStackReset(navigation, state, settingsNavigationState(state, fallback));
  } else {
    navigation.goBack();
  }
}
