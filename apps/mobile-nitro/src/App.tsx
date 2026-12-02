import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
  type StackNavigationProp,
  useNavigation,
} from "nitro-ui-navigation";

import pullRequestIcon from "./assets/pull-request.png";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator.tsx";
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
import { createSheetStackNavigator } from "./navigation/createSheetStackNavigator.tsx";
import { detailScreens } from "./navigation/detailScreens.tsx";
import {
  NAVIGATION_TAB_LABELS,
  type NavigationTab,
  visibleNavigationTabs,
} from "./navigation/navigationTabs.ts";
import { isPresentedRoute, routePresentation } from "./navigation/routePresentations.ts";
import {
  attachRootNavigation,
  flushRootNavigation,
  installAppLinks,
  recordRootNavigationState,
} from "./navigation/rootNavigation.ts";
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { beginNewChat } from "./state/newChat.ts";
import { loadPreferences, preferencesAtom } from "./state/preferences.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { startThreadOutbox } from "./state/threadOutbox.ts";
import { androidSymbolIcons } from "./ui/icons/androidSymbols.ts";
import { installComposeTab, setAlertButtonTitles, setComposeTabHidden } from "./ui/uikit.ts";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();
// Tab roots sit in stacks so they get a native navigation bar (inline title, search, filters), and
// push their details there so the tab bar stays, as in the iPhone Duo's rail.
const TabStack = createSheetStackNavigator<TabStackRoutes>();

/** Selector-scoped visible tab list so unrelated preference changes never re-render TabsScreen. */
const visibleTabsKeyAtom = Atom.map(preferencesAtom, (prefs) =>
  visibleNavigationTabs(prefs.navigationTabOrder, prefs.hiddenNavigationTabs).join(","),
).pipe(Atom.keepAlive);

function ChatsTab() {
  const m = useMessages();
  return (
    <TabStack.Navigator initialRouteName="Chats" screenOptions={routePresentation}>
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
    <TabStack.Navigator initialRouteName="PullRequestList" screenOptions={routePresentation}>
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
    <TabStack.Navigator initialRouteName="IssueList" screenOptions={routePresentation}>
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
  // Restore saved preferences and unsent threads once navigation mounts.
  useEffect(() => {
    void loadPreferences();
    installAppLinks();
    void startThreadOutbox();
    const stopShortcuts = installAppShortcuts();
    const stopShares = installIncomingShareRuntime();
    return () => {
      stopShortcuts();
      stopShares();
    };
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectDeviceApprovalCoordinator />
      <WidgetSyncCoordinator />
      <NavigationContainer
        ref={attachRootNavigation}
        onReady={flushRootNavigation}
        // Like apps/mobile on a phone, a screen pushed in the selected tab covers the floating
        // tab bar; a sheet leaves it under the sheet. Screens nested this deep don't re-render
        // the tab root, so read the whole state.
        onStateChange={(state) => {
          const tabs = state?.routes[0]?.state;
          const selected = tabs?.routes[tabs.index ?? 0];
          const routes = selected?.state?.routes ?? [];
          const presented = routes.findIndex((route) => isPresentedRoute(route.name));
          setComposeTabHidden((presented < 0 ? routes.length : presented) > 1);
          recordRootNavigationState();
        }}
      >
        <RootStack.Navigator initialRouteName="Tabs">
          <RootStack.Screen name="Tabs" component={TabsScreen} options={{ headerShown: false }} />
        </RootStack.Navigator>
      </NavigationContainer>
      <GlobalVoiceInputControl />
      <HardwareKeyboardCommandProvider />
    </RegistryContext.Provider>
  );
}

function TabsScreen() {
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  const m = useMessages();
  const visibleTabsKey = useAtomValue(visibleTabsKeyAtom);
  const visibleTabs = (
    visibleTabsKey ? visibleTabsKey.split(",") : []
  ) as ReadonlyArray<NavigationTab>;
  const [initialTabsKey] = useState(visibleTabsKey);
  const tabsReordered = visibleTabsKey !== initialTabsKey;
  const firstTabRoute: keyof TabRoutes = visibleTabs[0]
    ? ROUTE_FOR_TAB[visibleTabs[0]]
    : "SettingsTab";
  const initialRouteName: keyof TabRoutes = tabsReordered ? "SettingsTab" : firstTabRoute;

  const composeTitle = m(msg("New chat"));
  const cancelTitle = m(msg("Cancel"));
  const okTitle = m(msg("OK"));
  const hasChatsTab = visibleTabs.includes("threads");

  // The compose button floats beside the native tab bar (T3UIKit), like apps/mobile's.
  useEffect(() => {
    const activeTabs = (
      visibleTabsKey ? visibleTabsKey.split(",") : []
    ) as ReadonlyArray<NavigationTab>;
    // Selected-state symbols per tab, in active tab order: Chats fills its bubble like apps/mobile.
    const selectedSymbols = activeTabs.map((tab) => (tab === "threads" ? "text.bubble.fill" : ""));
    installComposeTab(composeTitle, "square.and.pencil", selectedSymbols, () => {
      beginNewChat();
      navigation.navigate("Tabs", {
        screen: hasChatsTab ? "Chats" : "SettingsTab",
        params: { screen: "NewChat" },
      });
    });
  }, [composeTitle, hasChatsTab, navigation, visibleTabsKey]);

  useEffect(() => setAlertButtonTitles(cancelTitle, okTitle), [cancelTitle, okTitle]);

  return (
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
  );
}
