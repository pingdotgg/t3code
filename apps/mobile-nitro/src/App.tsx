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
import { AddEnvironmentScreen } from "./features/settings/AddEnvironmentScreen.tsx";
import { ConnectScreen } from "./features/settings/ConnectScreen.tsx";
import { EnvironmentScreen } from "./features/settings/EnvironmentScreen.tsx";
import { EnvironmentsScreen } from "./features/settings/EnvironmentsScreen.tsx";
import { SettingsScreen } from "./features/settings/SettingsScreen.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import type { RootRoutes, SettingsRoutes, TabRoutes, UsageRoutes } from "./routes.ts";
import { startCloudAccount } from "./state/cloud.ts";
import { appAtomRegistry } from "./state/registry.ts";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const SettingsStack = createStackNavigator<SettingsRoutes>();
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

function SettingsTab() {
  return (
    <SettingsStack.Navigator initialRouteName="Settings">
      <SettingsStack.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ headerShown: false }}
      />
      <SettingsStack.Screen
        name="Environments"
        component={EnvironmentsScreen}
        options={{ title: "Environments" }}
      />
      <SettingsStack.Screen
        name="Environment"
        component={EnvironmentScreen}
        options={{ title: "Environment" }}
      />
      <SettingsStack.Screen
        name="AddEnvironment"
        component={AddEnvironmentScreen}
        options={{ title: "Pair with a link" }}
      />
      <SettingsStack.Screen
        name="Connect"
        component={ConnectScreen}
        options={{ title: "T3 Connect" }}
      />
    </SettingsStack.Navigator>
  );
}

export function App() {
  // Clerk restores a saved session natively; failures surface on the Connect screen instead.
  useEffect(() => {
    startCloudAccount().catch(() => undefined);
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
