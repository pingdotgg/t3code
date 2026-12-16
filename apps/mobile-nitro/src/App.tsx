import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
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
import { WelcomeCoordinator } from "./features/connection/WelcomeCoordinator.tsx";
import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { installAgentThreadRowLayout } from "./features/home/agentThreadRowLayout.ts";
import { installAppShortcuts } from "./features/shortcuts/appShortcutsRuntime.ts";
import { useMessages } from "./i18n/messages.ts";
import { createSheetSplitNavigator } from "./navigation/createSheetSplitNavigator.tsx";
import { detailScreens } from "./navigation/detailScreens.tsx";
import { lazyComponent, preloadLazyComponents } from "./ui/lazyComponent.tsx";
import {
  NAVIGATION_TAB_LABELS,
  type NavigationTab,
  visibleNavigationTabs,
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
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { beginNewChat } from "./state/newChat.ts";
import { preferencesAtom, preferencesLoadedAtom } from "./state/preferences.ts";
import { resolveAndroidNavigationStyle } from "./state/preferences.logic.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { workspaceConnections } from "./state/threadList.ts";
import { startThreadOutbox } from "./state/threadOutbox.ts";
import { t3Platform } from "./platform/native.ts";
import { onLiveThreadShellDrawn } from "./platform/startupTrace.ts";
import { useAppearanceTypography } from "./ui/fonts.ts";
import { buildAndroidChromeConfigJson, useTheme } from "./ui/theme.ts";
import { installComposeTab, setAlertButtonTitles, setAndroidNavigationStyle } from "./ui/uikit.ts";

// Chats is the launch tab; the others evaluate when first shown.
const SettingsTab = lazyComponent(() =>
  import("./features/settings/SettingsTab.tsx").then((module) => module.SettingsTab),
);
const ForgeListScreen = lazyComponent(() =>
  import("./features/forge/ForgeListScreen.tsx").then((module) => module.ForgeListScreen),
);
const IssuesScreen = lazyComponent(() =>
  import("./features/issues/IssuesScreen.tsx").then((module) => module.IssuesScreen),
);
const UsageScreen = lazyComponent(() =>
  import("./features/usage/UsageScreen.tsx").then((module) => module.UsageScreen),
);
const UsageAccountScreen = lazyComponent(() =>
  import("./features/usage/UsageAccountScreen.tsx").then((module) => module.UsageAccountScreen),
);
const ConnectDeviceApprovalCoordinator = lazyComponent(() =>
  import("./features/connection/ConnectDeviceApprovalCoordinator.tsx").then(
    (module) => module.ConnectDeviceApprovalCoordinator,
  ),
);
const WidgetSyncCoordinator = lazyComponent(() =>
  import("./widgets/WidgetSyncCoordinator.tsx").then((module) => module.WidgetSyncCoordinator),
);
const GlobalVoiceInputControl = lazyComponent(() =>
  import("./features/voice/GlobalVoiceInputControl.tsx").then(
    (module) => module.GlobalVoiceInputControl,
  ),
);
const HardwareKeyboardCommandProvider = lazyComponent(() =>
  import("./features/keyboard/HardwareKeyboardCommandProvider.tsx").then(
    (module) => module.HardwareKeyboardCommandProvider,
  ),
);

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

const LAUNCH_SETTLE_FALLBACK_MS = 1000;

/**
 * Runs `task` once the first live thread list has drawn, or after a fallback when none will
 * (offline, unpaired, or no threads), so launch work stays off the frames that show Chats.
 */
function afterLaunch(task: () => () => void): () => void {
  let started = false;
  let stopTask: (() => void) | undefined;
  let stopListening: (() => void) | undefined;
  const run = () => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    stopListening?.();
    stopTask = task();
  };
  const timer = setTimeout(run, LAUNCH_SETTLE_FALLBACK_MS);
  stopListening = onLiveThreadShellDrawn(run);
  return () => {
    started = true;
    clearTimeout(timer);
    stopListening?.();
    stopTask?.();
  };
}

const ROUTE_FOR_TAB: Readonly<Record<NavigationTab, keyof TabRoutes>> = {
  threads: "Chats",
  pullRequests: "PullRequests",
  issues: "IssuesTab",
  usage: "UsageTab",
};

export function App() {
  const [deferredReady, setDeferredReady] = useState(false);

  // Restore unsent threads once navigation mounts.
  useEffect(() => {
    installAppLinks();
    void startThreadOutbox();
    const stopShortcuts = installAppShortcuts();
    const stopSplitSync = subscribeTabSplitLayout(syncComposeTabVisibility);
    const stopAgentRowLayout = installAgentThreadRowLayout();
    let cancelled = false;
    let stopIntents: (() => void) | undefined;
    let stopShares: (() => void) | undefined;
    let sharesLoading = false;
    const loadShares = (immediate: boolean) => {
      if (sharesLoading) return;
      sharesLoading = true;
      void import("./features/sharing/incomingShareRuntime.ts")
        .then(({ installIncomingShareRuntime }) => {
          if (!cancelled) stopShares = installIncomingShareRuntime({ immediate });
        })
        .catch(() => undefined);
    };
    // Android keeps one pending share until a listener attaches, so attach before launch settles.
    try {
      t3Platform().setIncomingShareListener(() => loadShares(true));
    } catch {}
    // Native queues intents until their listener attaches, so they can wait for launch.
    const stopAfterLaunch = afterLaunch(() => {
      setDeferredReady(true);
      const stopPreload = preloadLazyComponents();
      void import("./features/intents/intentsRuntime.ts")
        .then(({ installAppIntents }) => {
          if (!cancelled) stopIntents = installAppIntents();
        })
        .catch(() => undefined);
      loadShares(false);
      return stopPreload;
    });
    return () => {
      cancelled = true;
      stopAfterLaunch();
      stopAgentRowLayout();
      stopShortcuts();
      stopIntents?.();
      if (stopShares) stopShares();
      else {
        try {
          t3Platform().setIncomingShareListener(undefined);
        } catch {}
      }
      stopSplitSync();
    };
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      {deferredReady ? <ConnectDeviceApprovalCoordinator /> : null}
      {deferredReady ? <WidgetSyncCoordinator /> : null}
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
      {deferredReady ? <GlobalVoiceInputControl /> : null}
      {deferredReady ? <HardwareKeyboardCommandProvider /> : null}
    </RegistryContext.Provider>
  );
}

function NativeChromeSync() {
  const theme = useTheme();
  const navPreference = useAtomValue(preferencesAtom, (prefs) => prefs.androidNavigationStyle);
  const { uiFonts } = useAppearanceTypography();
  const hasConnections = useAtomValue(
    workspaceConnections.environmentsAtom,
    (envs) => envs.length > 0,
  );
  useEffect(() => {
    try {
      const manufacturer = t3Platform().deviceManufacturer();
      const style = resolveAndroidNavigationStyle(navPreference, manufacturer);
      setAndroidNavigationStyle(
        buildAndroidChromeConfigJson({
          theme,
          style,
          hasConnections,
          uiFont: uiFonts.regular,
          uiFontMedium: uiFonts.medium,
        }),
      );
    } catch {
      // Non-fatal on stub runtimes.
    }
  }, [theme, navPreference, hasConnections, uiFonts]);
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
  const [launchTabsKey, setLaunchTabsKey] = useState(() =>
    preferencesLoaded ? visibleTabsKey : undefined,
  );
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
