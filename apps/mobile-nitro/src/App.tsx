import { RegistryContext } from "@effect/atom-react";
import { useEffect } from "react";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
} from "react-nitro-navigation";

import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { IssueScreen } from "./features/issues/IssueScreen.tsx";
import { IssuesScreen } from "./features/issues/IssuesScreen.tsx";
import { PullRequestScreen } from "./features/pull-requests/PullRequestScreen.tsx";
import { PullRequestsScreen } from "./features/pull-requests/PullRequestsScreen.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import type { RootRoutes, TabRoutes, UsageRoutes } from "./routes.ts";
import { startCloudAccount } from "./state/cloud.ts";
import { loadPreferences } from "./state/preferences.ts";
import { appAtomRegistry } from "./state/registry.ts";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();

function UsageTab() {
  return (
    <UsageStack.Navigator initialRouteName="Usage">
      <UsageStack.Screen name="Usage" component={UsageScreen} options={{ headerShown: false }} />
      <UsageStack.Screen
        name="UsageAccount"
        component={UsageAccountScreen}
        options={{ title: "Account" }}
      />
    </UsageStack.Navigator>
  );
}

export function App() {
  // Restores the Clerk session and saved preferences; Clerk failures surface on the Connect screen.
  useEffect(() => {
    startCloudAccount().catch(() => undefined);
    void loadPreferences();
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <NavigationContainer>
        <RootStack.Navigator initialRouteName="Tabs">
          <RootStack.Screen name="Tabs" component={TabsScreen} options={{ headerShown: false }} />
          <RootStack.Screen
            name="Thread"
            component={ThreadScreen}
            options={({ route }) => ({ title: route.params.title })}
          />
          <RootStack.Screen
            name="PullRequest"
            component={PullRequestScreen}
            options={({ route }) => ({ title: route.params.title })}
          />
          <RootStack.Screen
            name="Issue"
            component={IssueScreen}
            options={({ route }) => ({ title: route.params.title })}
          />
        </RootStack.Navigator>
      </NavigationContainer>
    </RegistryContext.Provider>
  );
}

function TabsScreen() {
  return (
    <Tabs.Navigator initialRouteName="Chats">
      <Tabs.Screen
        name="Chats"
        component={HomeScreen}
        options={{
          title: "Chats",
          tabBarIcon: { sfSymbol: "bubble.left.and.text.bubble.right" },
        }}
      />
      <Tabs.Screen
        name="PullRequests"
        component={PullRequestsScreen}
        options={{
          title: "PRs",
          tabBarIcon: { sfSymbol: "arrow.triangle.pull" },
        }}
      />
      <Tabs.Screen
        name="Issues"
        component={IssuesScreen}
        options={{
          title: "Issues",
          tabBarIcon: { sfSymbol: "smallcircle.circle" },
        }}
      />
      <Tabs.Screen
        name="UsageTab"
        component={UsageTab}
        options={{ title: "Usage", tabBarIcon: { sfSymbol: "chart.bar.xaxis" } }}
      />
      <Tabs.Screen
        name="SettingsTab"
        component={SettingsTab}
        options={{ title: "Settings", tabBarIcon: { sfSymbol: "gearshape" } }}
      />
    </Tabs.Navigator>
  );
}
