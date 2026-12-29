import { BotsScreen } from "./features/bots/BotsScreen.tsx";
import { MessagingScreen } from "./features/messaging/MessagingScreen.tsx";
import { pierreSymbolIcons } from "./ui/icons/pierreSymbols.ts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
} from "nitro-ui-navigation";

import pullRequestIcon from "./assets/pull-request.png";
import barChartFillIcon from "./ui/icons/pierre/bar-chart-fill.svg";
import barChartIcon from "./ui/icons/pierre/bar-chart.svg";
import commentFillIcon from "./ui/icons/pierre/comment-fill.svg";
import commentIcon from "./ui/icons/pierre/comment.svg";
import gearFillIcon from "./ui/icons/pierre/gear-fill.svg";
import gearIcon from "./ui/icons/pierre/gear.svg";
import pierrePullRequestFillIcon from "./ui/icons/pierre/pull-request-fill.svg";
import pierrePullRequestIcon from "./ui/icons/pierre/pull-request.svg";
import squircleDotFillIcon from "./ui/icons/pierre/squircle-dot-fill.svg";
import squircleDotIcon from "./ui/icons/pierre/squircle-dot.svg";
import { installStoreUpdateChecks } from "./features/appStore/storeUpdate.ts";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator.tsx";
import { WelcomeCoordinator } from "./features/connection/WelcomeCoordinator.tsx";
import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { IssuesScreen } from "./features/issues/IssuesScreen.tsx";
import { HardwareKeyboardCommandProvider } from "./features/keyboard/HardwareKeyboardCommandProvider.tsx";
import { ForgeListScreen } from "./features/forge/forgeList.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { installIncomingShareRuntime } from "./features/sharing/incomingShareRuntime.ts";
import { installAgentThreadRowLayout } from "./features/home/agentThreadRowLayout.ts";
import { installAppShortcuts } from "./features/shortcuts/appShortcutsRuntime.ts";
import { installAppIntents } from "./features/intents/intentsRuntime.ts";
import { GlobalVoiceInputControl } from "./features/voice/GlobalVoiceInputControl.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import { WrappedScreen } from "./features/wrapped/WrappedScreen.tsx";
import { WidgetSyncCoordinator } from "./widgets/WidgetSyncCoordinator.tsx";
import { useMessages } from "./i18n/messages.ts";
import { createSheetSplitNavigator } from "./navigation/createSheetSplitNavigator.tsx";
import { detailScreens } from "./navigation/detailScreens.tsx";
import {
  NAVIGATION_TAB_LABELS,
  type NavigationTab,
  visibleNavigationTabs,
  unavailableNavigationTabs,
} from "./navigation/navigationTabs.ts";
import { routePresentation } from "./navigation/routePresentations.ts";
import {
  attachRootNavigation,
  flushRootNavigation,
  installAppLinks,
  openNewChatWithDraft,
  recordRootNavigationState,
  syncComposeTabVisibility,
} from "./navigation/rootNavigation.ts";
import { SplitEmptyDetail } from "./navigation/SplitEmptyDetail.tsx";
import { subscribeTabSplitLayout } from "./navigation/splitView.ts";
import { installTabAccess } from "./navigation/tabAccess.ts";
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { beginNewChat, restoreUnsentNewChats } from "./state/newChat.ts";
import { preferencesAtom, preferencesLoadedAtom } from "./state/preferences.ts";
import { installIdleThreadPages } from "./state/threads.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { workspaceConnections } from "./state/threadList.ts";
import { installMovedThreadDrafts } from "./state/threadRun.ts";
import { onAppStateChange } from "./platform/deviceSignals.ts";
import { flushComposerDrafts } from "./state/composerDrafts.ts";
import { useAppearanceTypography } from "./ui/fonts.ts";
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
  visibleNavigationTabs(
    prefs.navigationTabOrder,
    unavailableNavigationTabs(prefs.hiddenNavigationTabs, prefs.accessibleNavigationTabs),
  ).join(","),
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
        options={{ title: m(msg({ context: "navigation tab, list of agent threads" })`Agents`) }}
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
      <UsageStack.Screen
        name="Wrapped"
        component={WrappedScreen}
        options={{ title: m(msg("Wrapped 2026")) }}
      />
    </UsageStack.Navigator>
  );
}

function MessagingTabStack() {
  const m = useMessages();
  return (
    <TabStack.Navigator
      tabName="MessagingTab"
      initialRouteName="MessagingList"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="chats" />}
    >
      <TabStack.Screen
        name="MessagingList"
        component={MessagingScreen}
        options={{ title: m(NAVIGATION_TAB_LABELS.messaging) }}
      />
      {detailScreens(m)}
    </TabStack.Navigator>
  );
}

function BotsTabStack() {
  const m = useMessages();
  return (
    <TabStack.Navigator
      tabName="BotsTab"
      initialRouteName="BotList"
      screenOptions={routePresentation}
      placeholder={<SplitEmptyDetail kind="chats" />}
    >
      <TabStack.Screen
        name="BotList"
        component={BotsScreen}
        options={{ title: m(NAVIGATION_TAB_LABELS.bots) }}
      />
      {detailScreens(m)}
    </TabStack.Navigator>
  );
}

const ROUTE_FOR_TAB: Readonly<Record<NavigationTab, keyof TabRoutes>> = {
  threads: "Chats",
  messaging: "MessagingTab",
  bots: "BotsTab",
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
    const stopIntents = installAppIntents();
    const stopShares = installIncomingShareRuntime();
    const stopSplitSync = subscribeTabSplitLayout(syncComposeTabVisibility);
    const stopAgentRowLayout = installAgentThreadRowLayout();
    const stopMovedThreadDrafts = installMovedThreadDrafts();
    const stopTabAccess = installTabAccess();
    const stopIdleThreadPages = installIdleThreadPages();
    const stopStoreUpdateChecks = installStoreUpdateChecks();
    return () => {
      stopMovedThreadDrafts();
      stopTabAccess();
      stopIdleThreadPages();
      stopStoreUpdateChecks();
      stopDraftFlush();
      stopAgentRowLayout();
      stopShortcuts();
      stopIntents();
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
  const { uiFonts } = useAppearanceTypography();
  const hasConnections = useAtomValue(
    workspaceConnections.environmentsAtom,
    (envs) => envs.length > 0,
  );
  useEffect(() => {
    try {
      setAndroidNavigationStyle(
        buildAndroidChromeConfigJson({
          theme,
          hasConnections,
          uiFont: uiFonts.regular,
          uiFontMedium: uiFonts.medium,
        }),
      );
    } catch {
      // Non-fatal on stub runtimes.
    }
  }, [theme, hasConnections, uiFonts]);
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

  // The compose button floats beside the native tab bar (T3UIKit), like apps/mobile's. Installing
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
      {Platform.OS === "android" ? <NativeChromeSync /> : null}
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
                      android: commentIcon,
                    }),
                    tabBarSelectedIcon: Platform.select({
                      ios: undefined,
                      android: commentFillIcon,
                    }),
                  }}
                />
              );
            case "messaging":
              return (
                <Tabs.Screen
                  key="MessagingTab"
                  name="MessagingTab"
                  component={MessagingTabStack}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.messaging),
                    tabBarIcon: Platform.select({
                      ios: { sfSymbol: "bubble.left.and.bubble.right" },
                      android: pierreSymbolIcons["bubble.left.and.bubble.right"],
                    }),
                  }}
                />
              );
            case "bots":
              return (
                <Tabs.Screen
                  key="BotsTab"
                  name="BotsTab"
                  component={BotsTabStack}
                  options={{
                    title: m(NAVIGATION_TAB_LABELS.bots),
                    tabBarIcon: Platform.select({
                      ios: { sfSymbol: "bolt.circle" },
                      android: pierreSymbolIcons["bolt.circle"],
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
                    tabBarIcon: Platform.select({
                      ios: pullRequestIcon,
                      android: pierrePullRequestIcon,
                    }),
                    tabBarSelectedIcon: Platform.select({
                      ios: undefined,
                      android: pierrePullRequestFillIcon,
                    }),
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
                      android: squircleDotIcon,
                    }),
                    tabBarSelectedIcon: Platform.select({
                      ios: undefined,
                      android: squircleDotFillIcon,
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
                      android: barChartIcon,
                    }),
                    tabBarSelectedIcon: Platform.select({
                      ios: undefined,
                      android: barChartFillIcon,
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
              android: gearIcon,
            }),
            tabBarSelectedIcon: Platform.select({
              ios: undefined,
              android: gearFillIcon,
            }),
          }}
        />
      </Tabs.Navigator>
    </>
  );
}
