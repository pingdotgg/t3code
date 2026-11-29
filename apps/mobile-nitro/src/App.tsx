import { RegistryContext } from "@effect/atom-react";
import { useEffect } from "react";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
  type StackNavigationProp,
  useNavigation,
} from "react-nitro-navigation";

import pullRequestIcon from "./assets/pull-request.png";
import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { IssueEditScreen } from "./features/issues/IssueEditScreen.tsx";
import { IssueFilterSearchScreen } from "./features/issues/IssueFilterSearchScreen.tsx";
import { IssueAssigneesScreen, IssueLabelsScreen } from "./features/issues/IssuePickerScreens.tsx";
import { IssueScreen } from "./features/issues/IssueScreen.tsx";
import { NewChatBranchScreen } from "./features/newChat/NewChatBranchScreen.tsx";
import { NewChatRepositoriesScreen } from "./features/newChat/NewChatRepositoriesScreen.tsx";
import { NewChatScreen } from "./features/newChat/NewChatScreen.tsx";
import { addProjectScreens } from "./features/projects/addProjectStack.tsx";
import { PullRequestDiffScreen } from "./features/pull-requests/PullRequestDiffScreen.tsx";
import { PullRequestGuideStopScreen } from "./features/pull-requests/guide/PullRequestGuideStopScreen.tsx";
import { PullRequestInlineCommentScreen } from "./features/pull-requests/PullRequestInlineCommentScreen.tsx";
import { PullRequestFilterSearchScreen } from "./features/pull-requests/PullRequestFilterSearchScreen.tsx";
import { PullRequestSavedViewScreen } from "./features/pull-requests/PullRequestSavedViews.tsx";
import { PullRequestFilesScreen } from "./features/pull-requests/PullRequestFilesScreen.tsx";
import { PullRequestScreen } from "./features/pull-requests/PullRequestScreen.tsx";
import { PullRequestDiscussionScreen } from "./features/pull-requests/PullRequestDiscussionScreen.tsx";
import { PullRequestEditScreen } from "./features/pull-requests/PullRequestEditScreen.tsx";
import { PullRequestLabelsScreen } from "./features/pull-requests/PullRequestLabelsScreen.tsx";
import { PullRequestReviewersScreen } from "./features/pull-requests/PullRequestReviewersScreen.tsx";
import { PullRequestReviewScreen } from "./features/pull-requests/PullRequestReviewScreen.tsx";
import { ThreadReviewScreen } from "./features/review/ThreadReviewScreen.tsx";
import { ReviewCommentScreen } from "./features/review/ReviewCommentScreen.tsx";
import { ThreadAttachmentScreen } from "./features/files/AttachmentScreen.tsx";
import { ImagePreviewScreen } from "./features/files/FilePreviews.tsx";
import { ThreadFileScreen } from "./features/files/FileScreen.tsx";
import { ThreadFilesScreen } from "./features/files/FilesScreen.tsx";
import { ForgeListScreen } from "./features/forge/forgeList.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { HtmlRenderScreen } from "./features/thread/HtmlRender.tsx";
import { McpAppScreen } from "./features/thread/McpApp.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import { LinkedThreadScreen } from "./features/thread/LinkedThreadScreen.tsx";
import { ThreadAgentsScreen } from "./features/thread/ThreadAgentsScreen.tsx";
import { ThreadBackgroundWorkScreen } from "./features/thread/ThreadBackgroundWorkScreen.tsx";
import { ThreadGuestShareScreen } from "./features/thread/ThreadGuestShareScreen.tsx";
import { ThreadPullRequestsScreen } from "./features/thread/ThreadPullRequestsScreen.tsx";
import { GitBranchesScreen } from "./features/thread/git/GitBranchesScreen.tsx";
import { GitCommitScreen } from "./features/thread/git/GitCommitScreen.tsx";
import { GitOverviewScreen } from "./features/thread/git/GitOverviewScreen.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import {
  attachRootNavigation,
  flushRootNavigation,
  installAppLinks,
  recordRootNavigationState,
} from "./navigation/rootNavigation.ts";
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { startCloudAccount } from "./state/cloud.ts";
import { loadPreferences } from "./state/preferences.ts";
import { startThreadOutbox } from "./state/threadOutbox.ts";
import { beginNewChat } from "./state/newChat.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { installComposeTab, setComposeTabHidden } from "./ui/uikit.ts";
import { sideSafe } from "./ui/sideSafe.tsx";

const SideSafePullRequestDiff = sideSafe(PullRequestDiffScreen);
const SideSafeThreadReview = sideSafe(ThreadReviewScreen);
const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();
// Tab roots sit in stacks so they get a native navigation bar (inline title, search, filters), and
// push their details there so the tab bar stays, as in the iPhone Duo's rail.
const TabStack = createStackNavigator<TabStackRoutes>();

function detailScreens() {
  return (
    <>
      <TabStack.Screen name="NewChat" component={NewChatScreen} options={{ title: "New thread" }} />
      <TabStack.Screen
        name="NewChatBranch"
        component={NewChatBranchScreen}
        options={{ title: "Branch" }}
      />
      <TabStack.Screen
        name="NewChatRepositories"
        component={NewChatRepositoriesScreen}
        options={{ title: "Repositories" }}
      />
      {addProjectScreens()}
      <TabStack.Screen
        name="Thread"
        component={ThreadScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="PullRequest"
        component={PullRequestScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="PullRequestFiles"
        component={PullRequestFilesScreen}
        options={{ title: "Files changed" }}
      />
      <TabStack.Screen
        name="PullRequestDiff"
        component={SideSafePullRequestDiff}
        options={({ route }) => ({ title: `#${route.params.number} changes` })}
      />
      <TabStack.Screen
        name="PullRequestGuideStop"
        component={PullRequestGuideStopScreen}
        options={({ route }) => ({ title: `Stop ${route.params.position + 1}` })}
      />
      <TabStack.Screen
        name="PullRequestInlineComment"
        component={PullRequestInlineCommentScreen}
        options={{ title: "Review comment" }}
      />
      <TabStack.Screen
        name="PullRequestReview"
        component={PullRequestReviewScreen}
        options={({ route }) => ({
          title: route.params.mode === "review" ? "Submit review" : "Add comment",
        })}
      />
      <TabStack.Screen
        name="PullRequestDiscussion"
        component={PullRequestDiscussionScreen}
        options={{ title: "Discussion" }}
      />
      <TabStack.Screen
        name="PullRequestEdit"
        component={PullRequestEditScreen}
        options={({ route }) => ({
          title:
            route.params.field === "title"
              ? "Edit title"
              : route.params.field === "body"
                ? "Edit description"
                : "Edit comment",
        })}
      />
      <TabStack.Screen
        name="PullRequestLabels"
        component={PullRequestLabelsScreen}
        options={{ title: "Labels" }}
      />
      <TabStack.Screen
        name="PullRequestReviewers"
        component={PullRequestReviewersScreen}
        options={{ title: "Request review" }}
      />
      <TabStack.Screen
        name="ThreadReview"
        component={SideSafeThreadReview}
        options={{ title: "Review" }}
      />
      <TabStack.Screen
        name="HtmlRender"
        component={HtmlRenderScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="McpApp"
        component={McpAppScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="ThreadReviewComment"
        component={ReviewCommentScreen}
        options={{ title: "Add comment" }}
      />
      <TabStack.Screen
        name="ThreadFiles"
        component={ThreadFilesScreen}
        options={{ title: "Files" }}
      />
      <TabStack.Screen
        name="ThreadFile"
        component={ThreadFileScreen}
        options={({ route }) => ({ title: route.params.path.split("/").at(-1) ?? "File" })}
      />
      <TabStack.Screen
        name="ThreadAttachment"
        component={ThreadAttachmentScreen}
        options={({ route }) => ({ title: route.params.attachment.name })}
      />
      <TabStack.Screen
        name="ImagePreview"
        component={ImagePreviewScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="GitOverview"
        component={GitOverviewScreen}
        options={{ title: "Git" }}
      />
      <TabStack.Screen
        name="GitCommit"
        component={GitCommitScreen}
        options={{ title: "Commit changes" }}
      />
      <TabStack.Screen
        name="GitBranches"
        component={GitBranchesScreen}
        options={{ title: "Branches & worktrees" }}
      />
      <TabStack.Screen
        name="ThreadAgents"
        component={ThreadAgentsScreen}
        options={{ title: "Agents" }}
      />
      <TabStack.Screen
        name="ThreadBackgroundWork"
        component={ThreadBackgroundWorkScreen}
        options={{ title: "Background work" }}
      />
      <TabStack.Screen
        name="ThreadPullRequests"
        component={ThreadPullRequestsScreen}
        options={{ title: "Linked pull requests" }}
      />
      <TabStack.Screen
        name="ThreadGuestShare"
        component={ThreadGuestShareScreen}
        options={{ title: "Share with guest" }}
      />
      <TabStack.Screen
        name="LinkedThread"
        component={LinkedThreadScreen}
        options={({ route }) => ({
          title: route.params.title ?? `Thread on ${route.params.label}`,
        })}
      />
      <TabStack.Screen
        name="Issue"
        component={IssueScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="IssueEdit"
        component={IssueEditScreen}
        options={({ route }) => ({
          title: route.params.field === "title" ? "Edit title" : "Edit description",
        })}
      />
      <TabStack.Screen
        name="IssueLabels"
        component={IssueLabelsScreen}
        options={{ title: "Labels" }}
      />
      <TabStack.Screen
        name="IssueAssignees"
        component={IssueAssigneesScreen}
        options={{ title: "Assignees" }}
      />
      <TabStack.Screen
        name="IssueFilterSearch"
        component={IssueFilterSearchScreen}
        options={({ route }) => ({
          title: route.params.kind === "labels" ? "Filter by label" : "Filter by assignee",
        })}
      />
      <TabStack.Screen
        name="PullRequestFilterSearch"
        component={PullRequestFilterSearchScreen}
        options={({ route }) => ({
          title: route.params.kind === "labels" ? "Filter by label" : "Filter by author",
        })}
      />
      <TabStack.Screen
        name="PullRequestSavedView"
        component={PullRequestSavedViewScreen}
        options={({ route }) => ({
          title: route.params.viewId === undefined ? "Save PR view" : "Rename PR view",
        })}
      />
    </>
  );
}

function ChatsTab() {
  return (
    <TabStack.Navigator initialRouteName="Chats">
      <TabStack.Screen name="Chats" component={HomeScreen} options={{ title: "Chats" }} />
      {detailScreens()}
    </TabStack.Navigator>
  );
}

function PullRequestsTab() {
  return (
    <TabStack.Navigator initialRouteName="PullRequestList">
      <TabStack.Screen
        name="PullRequestList"
        component={ForgeListScreen}
        options={{ title: "Pull requests" }}
      />
      {detailScreens()}
    </TabStack.Navigator>
  );
}

function UsageTab() {
  return (
    <UsageStack.Navigator initialRouteName="Usage">
      <UsageStack.Screen name="Usage" component={UsageScreen} options={{ title: "Usage" }} />
      <UsageStack.Screen
        name="UsageAccount"
        component={UsageAccountScreen}
        options={{ title: "Account" }}
      />
    </UsageStack.Navigator>
  );
}

export function App() {
  // Restores the Clerk session, saved preferences and unsent threads; Clerk failures surface on the
  // Connect screen.
  useEffect(() => {
    startCloudAccount().catch(() => undefined);
    void loadPreferences();
    installAppLinks();
    void startThreadOutbox();
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <NavigationContainer
        ref={attachRootNavigation}
        onReady={flushRootNavigation}
        // Like apps/mobile on a phone, a screen pushed in the selected tab covers the floating
        // tab bar. Screens nested this deep don't re-render the tab root, so read the whole state.
        onStateChange={(state) => {
          const tabs = state?.routes[0]?.state;
          const selected = tabs?.routes[tabs.index ?? 0];
          setComposeTabHidden((selected?.state?.routes.length ?? 1) > 1);
          recordRootNavigationState();
        }}
      >
        <RootStack.Navigator initialRouteName="Tabs">
          <RootStack.Screen name="Tabs" component={TabsScreen} options={{ headerShown: false }} />
        </RootStack.Navigator>
      </NavigationContainer>
    </RegistryContext.Provider>
  );
}

function TabsScreen() {
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  // The compose button floats beside the native tab bar (T3UIKit), like apps/mobile's.
  useEffect(() => {
    // Selected-state symbols per tab, in tab order: Chats fills its bubble like apps/mobile.
    installComposeTab("New chat", "square.and.pencil", ["text.bubble.fill"], () => {
      beginNewChat();
      navigation.navigate("Tabs", { screen: "Chats", params: { screen: "NewChat" } });
    });
  }, [navigation]);
  return (
    <Tabs.Navigator initialRouteName="Chats">
      <Tabs.Screen
        name="Chats"
        component={ChatsTab}
        options={{
          title: "Chats",
          tabBarIcon: { sfSymbol: "text.bubble" },
        }}
      />
      <Tabs.Screen
        name="PullRequests"
        component={PullRequestsTab}
        options={{
          title: "PRs",
          tabBarIcon: pullRequestIcon,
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
