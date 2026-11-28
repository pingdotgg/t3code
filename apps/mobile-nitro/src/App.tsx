import { RegistryContext } from "@effect/atom-react";
import { useEffect } from "react";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
  type StackNavigationProp,
  useNavigation,
} from "react-nitro-navigation";

import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { IssueScreen } from "./features/issues/IssueScreen.tsx";
import { NewChatScreen } from "./features/newChat/NewChatScreen.tsx";
import { PullRequestDiffScreen } from "./features/pull-requests/PullRequestDiffScreen.tsx";
import { PullRequestFilesScreen } from "./features/pull-requests/PullRequestFilesScreen.tsx";
import { PullRequestScreen } from "./features/pull-requests/PullRequestScreen.tsx";
import { ThreadReviewScreen } from "./features/review/ThreadReviewScreen.tsx";
import { ForgeListScreen } from "./features/forge/forgeList.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import type { RootRoutes, TabRoutes, UsageRoutes } from "./routes.ts";
import { startCloudAccount } from "./state/cloud.ts";
import { loadPreferences } from "./state/preferences.ts";
import { beginNewChat } from "./state/newChat.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { installComposeTab } from "./ui/uikit.ts";
import { sideSafe } from "./ui/sideSafe.tsx";

const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();
// Tab roots sit in stacks so they get a native navigation bar (inline title, search, filters).
const ChatsStack = createStackNavigator<{ Chats: undefined }>();
const PullRequestsStack = createStackNavigator<{ PullRequestList: undefined }>();

function ChatsTab() {
  return (
    <ChatsStack.Navigator initialRouteName="Chats">
      <ChatsStack.Screen
        name="Chats"
        component={sideSafe(HomeScreen)}
        options={{ title: "Chats" }}
      />
    </ChatsStack.Navigator>
  );
}

function PullRequestsTab() {
  return (
    <PullRequestsStack.Navigator initialRouteName="PullRequestList">
      <PullRequestsStack.Screen
        name="PullRequestList"
        component={sideSafe(ForgeListScreen)}
        options={{ title: "Pull requests" }}
      />
    </PullRequestsStack.Navigator>
  );
}

function UsageTab() {
  return (
    <UsageStack.Navigator initialRouteName="Usage">
      <UsageStack.Screen
        name="Usage"
        component={sideSafe(UsageScreen)}
        options={{ title: "Usage" }}
      />
      <UsageStack.Screen
        name="UsageAccount"
        component={sideSafe(UsageAccountScreen)}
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
            name="NewChat"
            component={sideSafe(NewChatScreen)}
            options={{ title: "New thread" }}
          />
          <RootStack.Screen
            name="Thread"
            component={sideSafe(ThreadScreen)}
            options={({ route }) => ({ title: route.params.title })}
          />
          <RootStack.Screen
            name="PullRequest"
            component={sideSafe(PullRequestScreen)}
            options={({ route }) => ({ title: route.params.title })}
          />
          <RootStack.Screen
            name="PullRequestFiles"
            component={sideSafe(PullRequestFilesScreen)}
            options={{ title: "Files changed" }}
          />
          <RootStack.Screen
            name="PullRequestDiff"
            component={sideSafe(PullRequestDiffScreen)}
            options={({ route }) => ({ title: `#${route.params.number} changes` })}
          />
          <RootStack.Screen
            name="ThreadReview"
            component={sideSafe(ThreadReviewScreen)}
            options={{ title: "Review" }}
          />
          <RootStack.Screen
            name="Issue"
            component={sideSafe(IssueScreen)}
            options={({ route }) => ({ title: route.params.title })}
          />
        </RootStack.Navigator>
      </NavigationContainer>
    </RegistryContext.Provider>
  );
}

function TabsScreen() {
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  // The compose button floats beside the native tab bar (T3UIKit), like apps/mobile's.
  useEffect(() => {
    installComposeTab("New chat", "square.and.pencil", () => {
      beginNewChat();
      navigation.push("NewChat");
    });
  }, [navigation]);
  return (
    <Tabs.Navigator initialRouteName="Chats">
      <Tabs.Screen
        name="Chats"
        component={ChatsTab}
        options={{
          title: "Chats",
          tabBarIcon: { sfSymbol: "bubble.left.and.text.bubble.right" },
        }}
      />
      <Tabs.Screen
        name="PullRequests"
        component={PullRequestsTab}
        options={{
          title: "PRs",
          tabBarIcon: { sfSymbol: "arrow.triangle.pull" },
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
