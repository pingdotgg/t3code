import { RegistryContext } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useEffect } from "react";
import { Platform } from "nitro-ui-core";
import {
  createBottomTabNavigator,
  createStackNavigator,
  NavigationContainer,
  type StackNavigationProp,
  useNavigation,
} from "nitro-ui-navigation";

import pullRequestIcon from "./assets/pull-request.png";
import { androidSymbolIcons } from "./ui/icons/androidSymbols.ts";
import { ConnectDeviceApprovalCoordinator } from "./features/connection/ConnectDeviceApprovalCoordinator.tsx";
import { HomeScreen } from "./features/home/HomeScreen.tsx";
import { ThreadArrangementSheet } from "./features/home/ThreadArrangementSheet.tsx";
import { HardwareKeyboardCommandProvider } from "./features/keyboard/HardwareKeyboardCommandProvider.tsx";
import { GlobalVoiceInputControl } from "./features/voice/GlobalVoiceInputControl.tsx";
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
import { PullRequestFilesScreen } from "./features/pull-requests/PullRequestFilesScreen.tsx";
import { PullRequestScreen } from "./features/pull-requests/PullRequestScreen.tsx";
import { PullRequestDiscussionScreen } from "./features/pull-requests/PullRequestDiscussionScreen.tsx";
import { PullRequestEditScreen } from "./features/pull-requests/PullRequestEditScreen.tsx";
import { PullRequestLabelsScreen } from "./features/pull-requests/PullRequestLabelsScreen.tsx";
import { PullRequestReviewersScreen } from "./features/pull-requests/PullRequestReviewersScreen.tsx";
import { PullRequestReviewScreen } from "./features/pull-requests/PullRequestReviewScreen.tsx";
import { ThreadReviewScreen } from "./features/review/ThreadReviewScreen.tsx";
import { TerminalOutputScreen } from "./features/terminal/TerminalOutputScreen.tsx";
import { ThreadTerminalScreen } from "./features/terminal/ThreadTerminalScreen.tsx";
import { ReviewCommentScreen } from "./features/review/ReviewCommentScreen.tsx";
import { ThreadAttachmentScreen } from "./features/files/AttachmentScreen.tsx";
import { ImagePreviewScreen } from "./features/files/FilePreviews.tsx";
import { ThreadFileScreen } from "./features/files/FileScreen.tsx";
import { ThreadFilesScreen } from "./features/files/FilesScreen.tsx";
import { ForgeListScreen } from "./features/forge/forgeList.tsx";
import { SettingsTab } from "./features/settings/SettingsTab.tsx";
import { HtmlRenderScreen } from "./features/thread/HtmlRender.tsx";
import { McpAppScreen } from "./features/thread/McpApp.tsx";
import { BrowserPreviewScreen } from "./features/browser/BrowserPreviewScreen.tsx";
import { LocalPreviewScreen } from "./features/browser/LocalPreviewScreen.tsx";
import { DevicePreviewScreen } from "./features/devices/DevicePreviewScreen.tsx";
import { ThreadScreen } from "./features/thread/ThreadScreen.tsx";
import { LinkedThreadScreen } from "./features/thread/LinkedThreadScreen.tsx";
import { ThreadAgentsScreen } from "./features/thread/ThreadAgentsScreen.tsx";
import { ThreadBackgroundWorkScreen } from "./features/thread/ThreadBackgroundWorkScreen.tsx";
import { WorkflowsScreen } from "./features/workflows/WorkflowsScreen.tsx";
import { WorkflowRunScreen } from "./features/workflows/WorkflowRunScreen.tsx";
import { WorkflowStepScreen } from "./features/workflows/WorkflowStepScreen.tsx";
import { ThreadGuestShareScreen } from "./features/thread/ThreadGuestShareScreen.tsx";
import { ThreadHandoffSheet } from "./features/thread/ThreadHandoffSheet.tsx";
import { NativeChildWorkSheet } from "./features/thread/NativeChildWorkSheet.tsx";
import { ThreadPullRequestsScreen } from "./features/thread/ThreadPullRequestsScreen.tsx";
import { GitBranchesScreen } from "./features/thread/git/GitBranchesScreen.tsx";
import { GitCommitScreen } from "./features/thread/git/GitCommitScreen.tsx";
import { GitConfirmScreen } from "./features/thread/git/GitConfirmScreen.tsx";
import { GitOverviewScreen } from "./features/thread/git/GitOverviewScreen.tsx";
import { UsageAccountScreen } from "./features/usage/UsageAccountScreen.tsx";
import { UsageScreen } from "./features/usage/UsageScreen.tsx";
import { type MessageResolver, useMessages } from "./i18n/messages.ts";
import { createSheetStackNavigator } from "./navigation/createSheetStackNavigator.tsx";
import { isPresentedRoute, routePresentation } from "./navigation/routePresentations.ts";
import {
  attachRootNavigation,
  flushRootNavigation,
  installAppLinks,
  recordRootNavigationState,
} from "./navigation/rootNavigation.ts";
import type { RootRoutes, TabRoutes, TabStackRoutes, UsageRoutes } from "./routes.ts";
import { loadPreferences } from "./state/preferences.ts";
import { startThreadOutbox } from "./state/threadOutbox.ts";
import { beginNewChat } from "./state/newChat.ts";
import { appAtomRegistry } from "./state/registry.ts";
import { installComposeTab, setAlertButtonTitles, setComposeTabHidden } from "./ui/uikit.ts";
import { sideSafe } from "./ui/sideSafe.tsx";

const SideSafePullRequestDiff = sideSafe(PullRequestDiffScreen);
const SideSafeThreadReview = sideSafe(ThreadReviewScreen);
function StandaloneWorkflowsScreen() {
  return <WorkflowsScreen standalone />;
}
const Tabs = createBottomTabNavigator<TabRoutes>();
const RootStack = createStackNavigator<RootRoutes>();
const UsageStack = createStackNavigator<UsageRoutes>();
// Tab roots sit in stacks so they get a native navigation bar (inline title, search, filters), and
// push their details there so the tab bar stays, as in the iPhone Duo's rail.
const TabStack = createSheetStackNavigator<TabStackRoutes>();

function detailScreens(m: MessageResolver) {
  return (
    <>
      <TabStack.Screen
        name="NewChat"
        component={NewChatScreen}
        options={{ title: m(msg("New thread")) }}
      />
      <TabStack.Screen
        name="NewChatBranch"
        component={NewChatBranchScreen}
        options={{ title: m(msg("Branch")) }}
      />
      <TabStack.Screen
        name="NewChatRepositories"
        component={NewChatRepositoriesScreen}
        options={{ title: m(msg("Repositories")) }}
      />
      {addProjectScreens(m)}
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
        options={{ title: m(msg("Files changed")) }}
      />
      <TabStack.Screen
        name="PullRequestDiff"
        component={SideSafePullRequestDiff}
        options={({ route }) => ({
          title: m(msg`#${{ number: route.params.number }} changes`),
        })}
      />
      <TabStack.Screen
        name="PullRequestGuideStop"
        component={PullRequestGuideStopScreen}
        options={({ route }) => ({
          title: m(msg`Stop ${{ position: route.params.position + 1 }}`),
        })}
      />
      <TabStack.Screen
        name="PullRequestInlineComment"
        component={PullRequestInlineCommentScreen}
        options={{ title: m(msg("Review comment")) }}
      />
      <TabStack.Screen
        name="PullRequestReview"
        component={PullRequestReviewScreen}
        options={({ route }) => ({
          title: route.params.mode === "review" ? m(msg("Submit review")) : m(msg("Add comment")),
        })}
      />
      <TabStack.Screen
        name="PullRequestDiscussion"
        component={PullRequestDiscussionScreen}
        options={{ title: m(msg("Discussion")) }}
      />
      <TabStack.Screen
        name="PullRequestEdit"
        component={PullRequestEditScreen}
        options={({ route }) => ({
          title:
            route.params.field === "title"
              ? m(msg("Edit title"))
              : route.params.field === "body"
                ? m(msg("Edit description"))
                : m(msg("Edit comment")),
        })}
      />
      <TabStack.Screen
        name="PullRequestLabels"
        component={PullRequestLabelsScreen}
        options={{
          title: m(msg({ context: "pull request labels sheet title" })`Labels`),
        }}
      />
      <TabStack.Screen
        name="PullRequestReviewers"
        component={PullRequestReviewersScreen}
        options={{ title: m(msg("Request review")) }}
      />
      <TabStack.Screen
        name="ThreadTerminal"
        component={ThreadTerminalScreen}
        options={{ title: m(msg("Terminal")) }}
      />
      <TabStack.Screen
        name="ThreadTerminalOutput"
        component={TerminalOutputScreen}
        options={{ title: m(msg("Terminal output")) }}
      />
      <TabStack.Screen
        name="ThreadReview"
        component={SideSafeThreadReview}
        options={{ title: m(msg({ context: "screen title, thread code review" })`Review`) }}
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
        name="ThreadBrowserPreview"
        component={BrowserPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <TabStack.Screen
        name="ThreadDevicePreview"
        component={DevicePreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Devices`), headerShown: false }}
      />
      <TabStack.Screen
        name="ThreadLocalPreview"
        component={LocalPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <TabStack.Screen
        name="ThreadReviewComment"
        component={ReviewCommentScreen}
        options={{ title: m(msg("Add comment")) }}
      />
      <TabStack.Screen
        name="ThreadFiles"
        component={ThreadFilesScreen}
        options={{ title: m(msg("Files")) }}
      />
      <TabStack.Screen
        name="ThreadFile"
        component={ThreadFileScreen}
        options={({ route }) => ({
          title: route.params.path.split("/").at(-1) ?? m(msg({ context: "noun" })`File`),
        })}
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
        options={{ title: m(msg({ context: "screen title" })`Git`) }}
      />
      <TabStack.Screen
        name="GitCommit"
        component={GitCommitScreen}
        options={{ title: m(msg("Commit changes")) }}
      />
      <TabStack.Screen
        name="GitBranches"
        component={GitBranchesScreen}
        options={{ title: m(msg("Branches & worktrees")) }}
      />
      <TabStack.Screen
        name="GitConfirm"
        component={GitConfirmScreen}
        options={{ title: m(msg("Confirm action")) }}
      />
      <TabStack.Screen
        name="ThreadAgents"
        component={ThreadAgentsScreen}
        options={{ title: m(msg("Agents")) }}
      />
      <TabStack.Screen
        name="ThreadBackgroundWork"
        component={ThreadBackgroundWorkScreen}
        options={{ title: m(msg("Background work")) }}
      />
      <TabStack.Screen
        name="Workflows"
        component={StandaloneWorkflowsScreen}
        options={{
          title: m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`),
        }}
      />
      <TabStack.Screen
        name="WorkflowRun"
        component={WorkflowRunScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="WorkflowStep"
        component={WorkflowStepScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <TabStack.Screen
        name="ThreadPullRequests"
        component={ThreadPullRequestsScreen}
        options={{ title: m(msg("Linked pull requests")) }}
      />
      <TabStack.Screen
        name="ThreadGuestShare"
        component={ThreadGuestShareScreen}
        options={{ title: m(msg("Share with guest")) }}
      />
      <TabStack.Screen
        name="ThreadHandoff"
        component={ThreadHandoffSheet}
        options={{ title: m(msg("Continue on another machine")) }}
      />
      <TabStack.Screen
        name="NativeChildWork"
        component={NativeChildWorkSheet}
        options={{ title: m(msg("Subagent work")) }}
      />
      <TabStack.Screen
        name="ThreadArrangement"
        component={ThreadArrangementSheet}
        options={{ title: m(msg("Arrange threads")) }}
      />
      <TabStack.Screen
        name="LinkedThread"
        component={LinkedThreadScreen}
        options={({ route }) => ({
          title: route.params.title ?? m(msg`Thread on ${{ label: route.params.label }}`),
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
          title: route.params.field === "title" ? m(msg("Edit title")) : m(msg("Edit description")),
        })}
      />
      <TabStack.Screen
        name="IssueLabels"
        component={IssueLabelsScreen}
        options={{ title: m(msg("Labels")) }}
      />
      <TabStack.Screen
        name="IssueAssignees"
        component={IssueAssigneesScreen}
        options={{ title: m(msg("Assignees")) }}
      />
      <TabStack.Screen
        name="IssueFilterSearch"
        component={IssueFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels"
              ? m(msg("Filter by label"))
              : m(msg("Filter by assignee")),
        })}
      />
      <TabStack.Screen
        name="PullRequestFilterSearch"
        component={PullRequestFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels" ? m(msg("Filter by label")) : m(msg("Filter by author")),
        })}
      />
    </>
  );
}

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

export function App() {
  // Restore saved preferences and unsent threads once navigation mounts.
  useEffect(() => {
    void loadPreferences();
    installAppLinks();
    void startThreadOutbox();
  }, []);

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectDeviceApprovalCoordinator />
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
  const composeTitle = m(msg("New chat"));
  const cancelTitle = m(msg("Cancel"));
  const okTitle = m(msg("OK"));
  // The compose button floats beside the native tab bar (T3UIKit), like apps/mobile's.
  useEffect(() => {
    // Selected-state symbols per tab, in tab order: Chats fills its bubble like apps/mobile.
    installComposeTab(composeTitle, "square.and.pencil", ["text.bubble.fill"], () => {
      beginNewChat();
      navigation.navigate("Tabs", { screen: "Chats", params: { screen: "NewChat" } });
    });
  }, [composeTitle, navigation]);
  useEffect(() => setAlertButtonTitles(cancelTitle, okTitle), [cancelTitle, okTitle]);
  return (
    <Tabs.Navigator initialRouteName="Chats">
      <Tabs.Screen
        name="Chats"
        component={ChatsTab}
        options={{
          title: m(msg({ context: "navigation tab, list of chat threads" })`Chats`),
          tabBarIcon: Platform.select({
            ios: { sfSymbol: "text.bubble" },
            android: androidSymbolIcons["text.bubble"],
          }),
        }}
      />
      <Tabs.Screen
        name="PullRequests"
        component={PullRequestsTab}
        options={{
          title: m(msg({ context: "navigation tab, pull requests" })`PRs`),
          tabBarIcon: pullRequestIcon,
        }}
      />
      <Tabs.Screen
        name="UsageTab"
        component={UsageTab}
        options={{
          title: m(msg({ context: "navigation tab, provider usage limits" })`Usage`),
          tabBarIcon: Platform.select({
            ios: { sfSymbol: "chart.bar.xaxis" },
            android: androidSymbolIcons["chart.bar.xaxis"],
          }),
        }}
      />
      <Tabs.Screen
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
