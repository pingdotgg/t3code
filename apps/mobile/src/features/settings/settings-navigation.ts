import type { NavigationAction, NavigationState, PartialState } from "@react-navigation/native";

import {
  dispatchRootStackReset,
  resetRootStack,
  rootStackState,
  type RootStackNavigation,
} from "../../lib/root-stack-reset";
import { threadSelectionDeferral } from "../layout/deferred-navigation";
import { SETTINGS_PAGE_TARGETS, type SettingsPageTarget } from "./components/settings-page-targets";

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

const SETTINGS_PAGE_TARGET_SET: ReadonlySet<string> = new Set(SETTINGS_PAGE_TARGETS);

const SETTINGS_ROW_TARGET: Readonly<
  Record<Exclude<SettingsPageName, SettingsPageTarget>, SettingsPageTarget | null> &
    Partial<Record<SettingsPageTarget, SettingsPageTarget | null>>
> = {
  SettingsEnvironmentDetail: "SettingsEnvironments",
  SettingsEnvironmentNew: "SettingsEnvironments",
  SettingsLinkEnvironment: "SettingsEnvironments",
  SettingsLinkedEnvironments: "SettingsEnvironments",
  SettingsEnvironmentRoute: "SettingsEnvironments",
  SettingsEnvironmentDiagnosis: "SettingsEnvironments",
  SettingsPullRequestRouting: "SettingsEnvironments",
  SettingsAccessClient: "SettingsAccess",
  SettingsAccessPermissions: "SettingsAccess",
  SettingsPairingLink: "SettingsAccess",
  SettingsProjectGrouping: "SettingsOrganization",
  SettingsLanguage: "SettingsOrganization",
  SettingsVoiceAdvanced: "SettingsVoice",
  SettingsVoiceModels: "SettingsVoice",
  SettingsProviderEnvironments: "SettingsProviderAccounts",
  SettingsProvider: "SettingsProviderAccounts",
  SettingsProviderModels: "SettingsProviderAccounts",
  SettingsProviderSessions: "SettingsProviderAccounts",
  SettingsUsageSource: "SettingsProviderAccounts",
  SettingsTextGenerator: "SettingsProviderAccounts",
  SettingsTextGeneratorModels: "SettingsProviderAccounts",
  SettingsEnvironmentNewThreads: "SettingsThreads",
  SettingsEnvironmentAgentBehavior: "SettingsThreads",
  SettingsModel: "SettingsThreads",
  SettingsScheduledTaskNew: "SettingsScheduledTasks",
  SettingsScheduledTaskEdit: "SettingsScheduledTasks",
  SettingsScheduledTaskBranch: "SettingsScheduledTasks",
  SettingsScheduledTaskThread: "SettingsScheduledTasks",
  SettingsScheduledTaskModel: "SettingsScheduledTasks",
  SettingsScheduledTaskSignature: "SettingsScheduledTasks",
  SettingsScheduledTaskDeliveries: "SettingsScheduledTasks",
  SettingsScheduledTaskDelivery: "SettingsScheduledTasks",
  SettingsToolsServer: "SettingsTools",
  SettingsSourceControlHost: "SettingsEnvironmentSourceControl",
  SettingsSourceControlProvider: "SettingsEnvironmentSourceControl",
  SettingsIssueTrackerOverview: "SettingsEnvironmentSourceControl",
  SettingsIssueTracker: "SettingsEnvironmentSourceControl",
  SettingsModelPicker: "SettingsEnvironmentSourceControl",
  SettingsWorktreeBranch: "SettingsWorktrees",
  SettingsClientStorage: "SettingsAbout",
  SettingsDiagnostics: "SettingsAbout",
  SettingsOpenSourceLicenses: "SettingsAbout",
  SettingsOpenSourceLicense: "SettingsAbout",
  SettingsUsage: null,
  SettingsUsageAccount: null,
};

/** The top-level Settings sidebar row that owns `routeName`, or `null` when none does. */
export function selectedSettingsRowTarget(routeName: string | null): SettingsPageTarget | null {
  if (routeName === null) return null;
  if (Object.hasOwn(SETTINGS_ROW_TARGET, routeName)) {
    return SETTINGS_ROW_TARGET[routeName as keyof typeof SETTINGS_ROW_TARGET] ?? null;
  }
  return SETTINGS_PAGE_TARGET_SET.has(routeName) ? (routeName as SettingsPageTarget) : null;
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

/**
 * A `settings/...` link names only its page, so put the Settings tab's route under it. A bare
 * `settings` link opens `page` beside the list when the window has columns.
 */
export function restoreSettingsLinkState(
  state: PartialState<NavigationState> | undefined,
  page: SettingsPageName | undefined,
) {
  if (!state) return state;
  const routes = [...state.routes];
  const list = routes.findIndex((route) => route.name === "Settings");
  const first = routes.findIndex((route) => isSettingsRoute(route.name));
  if (first < 0) return state;
  if (list < 0) routes.splice(first, 0, { name: "Settings" });
  const top = routes.at(-1);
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
) {
  const top = link.routes.at(-1);
  if (!current || !top || top.state || !isSettingsRoute(top.name)) return undefined;
  const page = top.name === "Settings" ? undefined : (top.name as SettingsPageName);
  return {
    type: "RESET" as const,
    payload: settingsNavigationState(current, page, top.params),
    target: current.key,
  };
}

/**
 * Opens one Settings page in the Settings tab, from anywhere outside it. Waits for a native Back
 * that is still running, since the page would replace Home in UIKit's stack and lose its own Back.
 */
export function openSettings<Name extends SettingsPageName>(
  navigation: RootStackNavigation,
  page: Name,
  ...[params]: SettingsPageArgs<Name>
) {
  threadSelectionDeferral.run(() =>
    resetRootStack(navigation, (state) => settingsNavigationState(state, page, params)),
  );
}

/**
 * Opens a Settings page on top of the current one. `navigate` over the union of every page is
 * past TypeScript's 25-member overload limit, so the name is checked here, one page at a time.
 * The action is written out, as `CommonActions.navigate` builds it: importing that would pull
 * react-native into this module's unit tests.
 */
export function pushSettingsPage<Name extends SettingsPageName>(
  navigation: { readonly dispatch: (action: NavigationAction) => void },
  page: Name,
  ...[params]: SettingsPageArgs<Name>
) {
  navigation.dispatch({ type: "NAVIGATE", payload: { name: page, params } });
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
