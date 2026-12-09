import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { createBottomTabNavigator, createStackNavigator, NavigationContainer } from "nitro-ui-navigation";

import pullRequestIcon from "./assets/pull-request.png";
import { installStoreUpdateChecks } from "./features/appStore/storeUpdate.ts";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator.tsx";
import { WelcomeCoordinator } from "./features/connection/WelcomeCoordinator.tsx";
import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { IssuesScreen } from "./features/issues/IssuesScreen.tsx";
import { HardwareKeyboardCommandProvider } from "./features/keyboard/HardwareKeyboardCommandProvider.tsx";
import { ForgeListScreen } from "./features/forge/forgeList.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { installIncomingShareRuntime } from "./features/sharing/incomingShareRuntime.ts";
import { installAppShortcuts } from "./features/shortcuts/appShortcutsRuntime.ts";
import { GlobalVoiceInputControl } from "./features/voice/GlobalVoiceInputControl.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import { WidgetSyncCoordinator } from "./widgets/WidgetSyncCoordinator.tsx";
import { useMessages } from "./i18n/messages.ts";
import { createSheetSplitNavigator } from "./navigation/createSheetSplitNavigator.tsx";
import { detailScreens } from "./navigation/detailScreens.tsx";
import { NAVIGATION_TAB_LABELS, type NavigationTab, visibleNavigationTabs } from "./navigation/navigationTabs.ts";
import { routePresentation } from "./navigation/routePresentations.ts";
import { attachRootNavigation, flushRootNavigation, installAppLinks, openNewChatWithDraft, recordRootNavigationState, syncComposeTabVisibility } from "./navigation/rootNavigation.ts";
import { SplitEmptyDetail } from "./navigation/SplitEmptyDetail.tsx";
import { subscribeTabSplitLayout } from "./navigation/splitView.ts";
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { beginNewChat, restoreUnsentNewChats } from "./state/newChat.ts";
import { preferencesAtom, preferencesLoadedAtom } from "./state/preferences.ts";
import { installIdleThreadPages } from "./state/threads.ts";
import { resolveAndroidNavigationStyle } from "./state/preferences.logic.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { workspaceConnections } from "./state/threadList.ts";
import { installMovedThreadDrafts } from "./state/threadRun.ts";
import { onAppStateChange } from "./platform/deviceSignals.ts";
import { flushComposerDrafts } from "./state/composerDrafts.ts";
import { t2Platform } from "./platform/native.ts";
import { androidSymbolIcons } from "./ui/icons/androidSymbols.ts";
import { buildAndroidChromeConfigJson, useTheme } from "./ui/theme.ts";
import { installComposeTab, setAlertButtonTitles, setAndroidNavigationStyle } from "./ui/uikit.ts";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();
// Tab roots sit in native split navigators (collapsing to a single stack on phones and expanding
// to sidebar + detail columns on iPad, iPhone Duo, foldables, and tablets).
const TabStack = createSheetSplitNavigator<TabStackRoutes>();

/** Selector-scoped visible tab list so unrelated preference changes never re-render TabsScreen. */
const visibleTabsKeyAtom = Atom.map(preferencesAtom, (prefs) =>
  visibleNavigationTabs(prefs.navigationTabOrder, prefs.hiddenNavigationTabs).join(","),
).pipe(Atom.keepAlive);

function ChatsTab() {
  const m = useMessages();
  return (
    <TabStack.Navigator
      tabName="Chats"
      initialRouteName="Chats"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="chats" />}
    >
      <TabStack.Screen
        name="Chats"
        component={HomeScreen}
        options={{ title: m(msg({ context: "navigation tab, list of chat threads" })`Chats`) }}
      />
      {detailScreens(m)}
    </TabStack.Navigator>
  );
}

function PullRequestsTab() {
  const m = useMessages();
  return (
    <TabStack.Navigator
      tabName="PullRequests"
      initialRouteName="PullRequestList"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="forge" />}
    >
      <TabStack.Screen
        name="PullRequestList"
        component={ForgeListScreen}
        options={{ title: m(msg("Pull requests")) }}
      />
      {detailScreens(m)}
    </TabStack.Navigator>
  );
}

function IssuesTab() {
  const m = useMessages();
  return (
    <TabStack.Navigator
      tabName="IssuesTab"
      initialRouteName="IssueList"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="issues" />}
    >
      <TabStack.Screen
        name="IssueList"
        component={IssuesScreen}
        options={{ title: m(msg({ context: "screen title, list of issues" })`Issues`) }}
      />
      {detailScreens(m)}
    </TabStack.Navigator>
  );
}

function UsageTab() {
  const m = useMessages();
  return (
    <UsageStack.Navigator initialRouteName="Usage">
      <UsageStack.Screen
        name="Usage"
        component={UsageScreen}
        options={{ title: m(msg({ context: "navigation tab, provider usage limits" })`Usage`) }}
      />
      <UsageStack.Screen
        name="UsageAccount"
        component={UsageAccountScreen}
        options={{ title: m(msg({ context: "screen title" })`Account`) }}
      />
    </UsageStack.Navigator>
  );
}

const ROUTE_FOR_TAB: Readonly<Record<NavigationTab, keyof TabRoutes>> = {
  threads: "Chats",
  pullRequests: "PullRequests",
  issues: "IssuesTab",
  usage: "UsageTab",
};

export function App() {
  // Restore unsent threads once navigation mounts.
  useEffect(() => {
    installAppLinks();
    void restoreUnsentNewChats();
    // iOS can suspend the app before a debounced draft save runs.
    const stopDraftFlush = onAppStateChange((state) => {
      if (state === "active") void restoreUnsentNewChats();
      else void flushComposerDrafts();
    });
    const stopShortcuts = installAppShortcuts();
    const stopShares = installIncomingShareRuntime();
    const stopSplitSync = subscribeTabSplitLayout(syncComposeTabVisibility);
    const stopAgentRowLayout = installAgentThreadRowLayout();
    const stopMovedThreadDrafts = installMovedThreadDrafts();
    const stopIdleThreadPages = installIdleThreadPages();
    const stopStoreUpdateChecks = installStoreUpdateChecks();
    return () => {
      stopMovedThreadDrafts();
      stopIdleThreadPages();
      stopStoreUpdateChecks();
      stopDraftFlush();
      stopAgentRowLayout();
      stopShortcuts();
      stopShares();
      stopSplitSync();
    };
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectDeviceApprovalCoordinator />
      <WidgetSyncCoordinator />
      <NavigationContainer
        ref={attachRootNavigation}
        onReady={flushRootNavigation}
        // Compact stacks hide the tab bar over pushed screens; expanded split views keep it beside
        // the sidebar (hiding on iOS only when the user collapses the sidebar into detail-only).
        onStateChange={() => {
          syncComposeTabVisibility();
          recordRootNavigationState();
        }}
      >
        <RootStack.Navigator initialRouteName="Tabs">
          <RootStack.Screen name="Tabs" component={TabsScreen} options={{ headerShown: false }} />
        </RootStack.Navigator>
      </NavigationContainer>
      <WelcomeCoordinator />
      <GlobalVoiceInputControl />
      <HardwareKeyboardCommandProvider />
    </RegistryContext.Provider>
  );
}

function NativeChromeSync() {
  const theme = useTheme();
  const navPreference = useAtomValue(preferencesAtom, (prefs) => prefs.androidNavigationStyle);
  const hasConnections = useAtomValue(
    workspaceConnections.environmentsAtom,
    (envs) => envs.length > 0,
  );
  useEffect(() => {
    try {
      const manufacturer = t2Platform().deviceManufacturer();
      const style = resolveAndroidNavigationStyle(navPreference, manufacturer);
      setAndroidNavigationStyle(
        buildAndroidChromeConfigJson({
          theme,
          style,
          hasConnections,
        }),
      );
    } catch {
      // Non-fatal on stub runtimes.
    }
  }, [theme, navPreference, hasConnections]);
  return null;
}

function TabsScreen() {
  const m = useMessages();
  const visibleTabsKey = useAtomValue(visibleTabsKeyAtom);
  const visibleTabs = (
    visibleTabsKey ? visibleTabsKey.split(",") : []
  ) as ReadonlyArray<NavigationTab>;
  // Saved tabs arrive after the first render and remount the navigator. Only a change after that,
  // which the user makes in Settings, keeps them on Settings.
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const [launchTabsKey, setLaunchTabsKey] = useState<string>();
  const [tabsEdited, setTabsEdited] = useState(false);
  if (preferencesLoaded && launchTabsKey === undefined) setLaunchTabsKey(visibleTabsKey);
  else if (launchTabsKey !== undefined && launchTabsKey !== visibleTabsKey && !tabsEdited)
    setTabsEdited(true);
  const homeTab = visibleTabs.includes("threads") ? "threads" : visibleTabs[0];
  const initialRouteName: keyof TabRoutes =
    tabsEdited || !homeTab ? "SettingsTab" : ROUTE_FOR_TAB[homeTab];

  const composeTitle = m(msg("New chat"));
  const cancelTitle = m(msg("Cancel"));
  const okTitle = m(msg("OK"));

  // The compose button floats beside the native tab bar (T2UIKit), like apps/mobile's. Installing
  // it decides whether the system tab bar shows, which has to be settled before UIKit first lays
  // the tabs out: decided later, the iPhone Duo's rail comes up without its tabs. A layout effect
  // is queued before that first pass; a passive effect lands on either side of it.
  useLayoutEffect(() => {
    const activeTabs = (
      visibleTabsKey ? visibleTabsKey.split(",") : []
    ) as ReadonlyArray<NavigationTab>;
    // Selected-state symbols per tab, in active tab order: Chats fills its bubble like apps/mobile.
    const selectedSymbols = activeTabs.map((tab) => (tab === "threads" ? "text.bubble.fill" : ""));
    installComposeTab(composeTitle, "square.and.pencil", selectedSymbols, () => {
      beginNewChat();
      openNewChatWithDraft();
    });
  }, [composeTitle, visibleTabsKey]);

  useEffect(() => setAlertButtonTitles(cancelTitle, okTitle), [cancelTitle, okTitle]);

  return (
    <>
      <NativeChromeSync />
      <Tabs.Navigator key={visibleTabsKey} initialRouteName={initialRouteName}>
        {visibleTabs.map((tab) => {
          switch (tab) {
            case "threads":
              return (
                <Tabs.Screen
                  key="Chats"
                  name="Chats"
                  component={ChatsTab}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.threads),
                    tabBarIcon: Platform.select({
                      ios: { sfSymbol: "text.bubble" },
                      android: androidSymbolIcons["text.bubble"],
                    }),
                  }}
                />
              );
            case "pullRequests":
              return (
                <Tabs.Screen
                  key="PullRequests"
                  name="PullRequests"
                  component={PullRequestsTab}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.pullRequests),
                    tabBarIcon: pullRequestIcon,
                  }}
                />
              );
            case "issues":
              return (
                <Tabs.Screen
                  key="IssuesTab"
                  name="IssuesTab"
                  component={IssuesTab}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.issues),
                    tabBarIcon: Platform.select({
                      ios: { sfSymbol: "smallcircle.filled.circle" },
                      android: androidSymbolIcons["smallcircle.filled.circle"],
                    }),
                  }}
                />
              );
            case "usage":
              return (
                <Tabs.Screen
                  key="UsageTab"
                  name="UsageTab"
                  component={UsageTab}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.usage),
                    tabBarIcon: Platform.select({
                      ios: { sfSymbol: "chart.bar.xaxis" },
                      android: androidSymbolIcons["chart.bar.xaxis"],
                    }),
                  }}
                />
              );
          }
        })}
        <Tabs.Screen
          key="SettingsTab"
          name="SettingsTab"
          component={SettingsTab}
          options={{
            title: m(msg("Settings")),
            tabBarIcon: Platform.select({
              ios: { sfSymbol: "gearshape" },
              android: androidSymbolIcons["gearshape"],
            }),
          }}
        />
      </Tabs.Navigator>
    </>
  );
}
