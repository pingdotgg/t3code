import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import { BrowserPreviewScreen } from "../features/browser/BrowserPreviewScreen.tsx";
import { LocalPreviewScreen } from "../features/browser/LocalPreviewScreen.tsx";
import { DevicePreviewScreen } from "../features/devices/DevicePreviewScreen.tsx";
import { ActiveBuildsScreen } from "../features/home/ActiveBuilds.tsx";
import { ThreadGroupEditSheet } from "../features/home/ThreadGroupEditSheet.tsx";
import { ThreadArrangementSheet } from "../features/home/ThreadArrangementSheet.tsx";
import { ThreadAttachmentScreen } from "../features/files/AttachmentScreen.tsx";
import { ImagePreviewScreen } from "../features/files/FilePreviews.tsx";
import { ThreadFileScreen, ThreadMarkdownScreen } from "../features/files/FileScreen.tsx";
import { ThreadFilesScreen } from "../features/files/FilesScreen.tsx";
import { VideoPreviewScreen } from "../features/files/VideoFilePreview.tsx";
import { IssueEditScreen } from "../features/issues/IssueEditScreen.tsx";
import { IssueFilterSearchScreen } from "../features/issues/IssueFilterSearchScreen.tsx";
import { IssueAssigneesScreen, IssueLabelsScreen } from "../features/issues/IssuePickerScreens.tsx";
import { IssueScreen } from "../features/issues/IssueScreen.tsx";
import { NewChatBranchScreen } from "../features/newChat/NewChatBranchScreen.tsx";
import { NewChatEnvironmentScreen } from "../features/newChat/NewChatEnvironmentScreen.tsx";
import { NewChatProjectScreen } from "../features/newChat/NewChatProjectScreen.tsx";
import { NewChatRepositoriesScreen } from "../features/newChat/NewChatRepositoriesScreen.tsx";
import { NewChatScreen } from "../features/newChat/NewChatScreen.tsx";
import { ThreadWorkspaceFolderScreen } from "../features/projects/AddProjectScreens.tsx";
import { addProjectScreens } from "../features/projects/addProjectStack.tsx";
import { PullRequestDiffScreen } from "../features/pull-requests/PullRequestDiffScreen.tsx";
import { PullRequestDiscussionScreen } from "../features/pull-requests/PullRequestDiscussionScreen.tsx";
import { PullRequestEditScreen } from "../features/pull-requests/PullRequestEditScreen.tsx";
import { PullRequestFilesScreen } from "../features/pull-requests/PullRequestFilesScreen.tsx";
import { PullRequestFilterSearchScreen } from "../features/pull-requests/PullRequestFilterSearchScreen.tsx";
import { PullRequestGuideStopScreen } from "../features/pull-requests/guide/PullRequestGuideStopScreen.tsx";
import { PullRequestInlineCommentScreen } from "../features/pull-requests/PullRequestInlineCommentScreen.tsx";
import { PullRequestLabelsScreen } from "../features/pull-requests/PullRequestLabelsScreen.tsx";
import { PullRequestReviewersScreen } from "../features/pull-requests/PullRequestReviewersScreen.tsx";
import { PullRequestReviewScreen } from "../features/pull-requests/PullRequestReviewScreen.tsx";
import { PullRequestScreen } from "../features/pull-requests/PullRequestScreen.tsx";
import { ReviewCommentScreen } from "../features/review/ReviewCommentScreen.tsx";
import { ThreadReviewScreen } from "../features/review/ThreadReviewScreen.tsx";
import { TerminalOutputScreen } from "../features/terminal/TerminalOutputScreen.tsx";
import { ThreadTerminalScreen } from "../features/terminal/ThreadTerminalScreen.tsx";
import { GitBranchesScreen } from "../features/thread/git/GitBranchesScreen.tsx";
import { WorktreeManagerScreen } from "../features/thread/git/WorktreeManagerScreen.tsx";
import {
  IssueAutoFixScreen,
  IssueAutoFixEditorScreen,
  IssueAutoFixTestScreen,
} from "../features/settings/IssueAutoFixScreen.tsx";
import { InfinityScreen } from "../features/settings/InfinityScreen.tsx";
import {
  SystemMonitorScreen,
  ThreadDetailsScreen,
} from "../features/settings/SystemMonitorScreen.tsx";
import { GitCommitScreen } from "../features/thread/git/GitCommitScreen.tsx";
import { GitConfirmScreen } from "../features/thread/git/GitConfirmScreen.tsx";
import { GitOverviewScreen } from "../features/thread/git/GitOverviewScreen.tsx";
import { HtmlRenderScreen } from "../features/thread/HtmlRender.tsx";
import { LinkedThreadScreen } from "../features/thread/LinkedThreadScreen.tsx";
import { McpAppScreen } from "../features/thread/McpApp.tsx";
import { ThreadAgentsScreen } from "../features/thread/ThreadAgentsScreen.tsx";
import { ThreadBackgroundWorkScreen } from "../features/thread/ThreadBackgroundWorkScreen.tsx";
import { NativeChildWorkSheet } from "../features/thread/NativeChildWorkSheet.tsx";
import { ThreadGuestShareScreen } from "../features/thread/ThreadGuestShareScreen.tsx";
import { ThreadHandoffSheet } from "../features/thread/ThreadHandoffSheet.tsx";
import { ThreadPullRequestsScreen } from "../features/thread/ThreadPullRequestsScreen.tsx";
import { ThreadScreen } from "../features/thread/ThreadScreen.tsx";
import { ThreadWorkspaceSheet } from "../features/thread/ThreadWorkspaceSheet.tsx";
import { WorkflowsScreen } from "../features/workflows/WorkflowsScreen.tsx";
import { WorkflowRunScreen } from "../features/workflows/WorkflowRunScreen.tsx";
import { WorkflowStepScreen } from "../features/workflows/WorkflowStepScreen.tsx";
import { WrappedScreen } from "../features/wrapped/WrappedScreen.tsx";
import type { MessageResolver } from "../i18n/messages.ts";
import type { DetailRoutes } from "../routes.ts";
import { sideSafe } from "../ui/sideSafe.tsx";

const SideSafePullRequestDiff = sideSafe(PullRequestDiffScreen);
const SideSafeThreadReview = sideSafe(ThreadReviewScreen);
function StandaloneWorkflowsScreen() {
  return <WorkflowsScreen standalone />;
}
const DetailStack = createStackNavigator<DetailRoutes>();

/** Shared detail screens pushed onto any tab stack (Chats, PRs, Issues, and Settings overflow). */
export function detailScreens(m: MessageResolver) {
  return (
    <>
      <DetailStack.Screen
        name="NewChat"
        component={NewChatScreen}
        getId={() => "new-chat"}
        options={{ title: m(msg("New thread")) }}
      />
      <DetailStack.Screen
        name="NewChatBranch"
        component={NewChatBranchScreen}
        options={{ title: m(msg("Branch")) }}
      />
      <DetailStack.Screen
        name="NewChatRepositories"
        component={NewChatRepositoriesScreen}
        options={{ title: m(msg("Repositories")) }}
      />
      <DetailStack.Screen
        name="NewChatProject"
        component={NewChatProjectScreen}
        options={{ title: m(msg("Choose project")) }}
      />
      <DetailStack.Screen
        name="NewChatEnvironment"
        component={NewChatEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      <DetailStack.Screen
        name="Wrapped"
        component={WrappedScreen}
        getId={() => "wrapped"}
        options={{ title: m(msg("Wrapped 2026")) }}
      />
      {addProjectScreens(m)}
      <DetailStack.Screen
        name="Thread"
        component={ThreadScreen}
        getId={({ params }) => `${params.environmentId}:${params.threadId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequest"
        component={PullRequestScreen}
        getId={({ params }) =>
          params.fromLinkedList
            ? undefined
            : `${params.environmentId}:${params.projectId}:${params.host ?? ""}:${params.repository}:${params.number}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequestFiles"
        component={PullRequestFilesScreen}
        options={{ title: m(msg("Files changed")) }}
      />
      <DetailStack.Screen
        name="PullRequestDiff"
        component={SideSafePullRequestDiff}
        options={({ route }) => ({
          title: m(msg`#${{ number: route.params.number }} changes`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestGuideStop"
        component={PullRequestGuideStopScreen}
        options={({ route }) => ({
          title: m(msg`Stop ${{ position: route.params.position + 1 }}`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestInlineComment"
        component={PullRequestInlineCommentScreen}
        options={{ title: m(msg("Review comment")) }}
      />
      <DetailStack.Screen
        name="PullRequestReview"
        component={PullRequestReviewScreen}
        options={({ route }) => ({
          title: route.params.mode === "review" ? m(msg("Submit review")) : m(msg("Add comment")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestDiscussion"
        component={PullRequestDiscussionScreen}
        options={{ title: m(msg("Discussion")) }}
      />
      <DetailStack.Screen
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
      <DetailStack.Screen
        name="PullRequestLabels"
        component={PullRequestLabelsScreen}
        options={{
          title: m(msg({ context: "pull request labels sheet title" })`Labels`),
        }}
      />
      <DetailStack.Screen
        name="PullRequestReviewers"
        component={PullRequestReviewersScreen}
        options={{ title: m(msg("Request review")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminal"
        component={ThreadTerminalScreen}
        options={{ title: m(msg("Terminal")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminalOutput"
        component={TerminalOutputScreen}
        options={{ title: m(msg("Terminal output")) }}
      />
      <DetailStack.Screen
        name="ThreadReview"
        component={SideSafeThreadReview}
        options={{ title: m(msg({ context: "screen title, thread code review" })`Review`) }}
      />
      <DetailStack.Screen
        name="HtmlRender"
        component={HtmlRenderScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="McpApp"
        component={McpAppScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadBrowserPreview"
        component={BrowserPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadDevicePreview"
        component={DevicePreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Devices`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadLocalPreview"
        component={LocalPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadReviewComment"
        component={ReviewCommentScreen}
        options={{ title: m(msg("Add comment")) }}
      />
      <DetailStack.Screen
        name="ThreadFiles"
        component={ThreadFilesScreen}
        options={{ title: m(msg("Files")) }}
      />
      <DetailStack.Screen
        name="ThreadFile"
        component={ThreadFileScreen}
        options={({ route }) => ({
          title: route.params.path.split("/").at(-1) ?? m(msg({ context: "noun" })`File`),
        })}
      />
      <DetailStack.Screen
        name="ThreadMarkdown"
        component={ThreadMarkdownScreen}
        options={({ route }) => ({
          title:
            "attachment" in route.params
              ? route.params.attachment.name
              : (route.params.path.split("/").at(-1) ?? m(msg({ context: "noun" })`File`)),
          presentation: "modal",
          sheetAllowedDetents: [0.92, 1],
          sheetGrabberVisible: true,
        })}
      />
      <DetailStack.Screen
        name="ThreadAttachment"
        component={ThreadAttachmentScreen}
        options={({ route }) => ({ title: route.params.attachment.name })}
      />
      <DetailStack.Screen
        name="VideoPreview"
        component={VideoPreviewScreen}
        options={({ route }) => ({ title: route.params.name })}
      />
      <DetailStack.Screen
        name="ImagePreview"
        component={ImagePreviewScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="GitOverview"
        component={GitOverviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Git`) }}
      />
      <DetailStack.Screen
        name="GitCommit"
        component={GitCommitScreen}
        options={{ title: m(msg("Commit changes")) }}
      />
      <DetailStack.Screen
        name="GitBranches"
        component={GitBranchesScreen}
        options={{ title: m(msg("Branches & worktrees")) }}
      />
      <DetailStack.Screen
        name="ManageWorktrees"
        component={WorktreeManagerScreen}
        options={{ title: m(msg("Manage worktrees")) }}
      />
      <DetailStack.Screen
        name="IssueAutoFix"
        component={IssueAutoFixScreen}
        options={{ title: m(msg("Issue Auto-Fix")) }}
      />
      <DetailStack.Screen
        name="IssueAutoFixEditor"
        component={IssueAutoFixEditorScreen}
        options={({ route }) => ({
          title: route.params.rule ? m(msg("Edit rule")) : m(msg("New rule")),
        })}
      />
      <DetailStack.Screen
        name="IssueAutoFixTest"
        component={IssueAutoFixTestScreen}
        options={{ title: m(msg("Test match")) }}
      />
      <DetailStack.Screen
        name="InfinityCanvas"
        component={InfinityScreen}
        options={{ title: m(msg("Spatial Canvas")) }}
      />
      <DetailStack.Screen
        name="ActiveBuilds"
        component={ActiveBuildsScreen}
        options={{ title: m(msg("Active Builds & Lanes")) }}
      />
      <DetailStack.Screen
        name="SystemMonitor"
        component={SystemMonitorScreen}
        options={{ title: m(msg("System")) }}
      />
      <DetailStack.Screen
        name="ThreadDetails"
        component={ThreadDetailsScreen}
        options={{ title: m(msg("Thread details")) }}
      />
      <DetailStack.Screen
        name="GitConfirm"
        component={GitConfirmScreen}
        options={{ title: m(msg("Confirm action")) }}
      />
      <DetailStack.Screen
        name="ThreadAgents"
        component={ThreadAgentsScreen}
        options={{ title: m(msg("Agents")) }}
      />
      <DetailStack.Screen
        name="ThreadBackgroundWork"
        component={ThreadBackgroundWorkScreen}
        options={{ title: m(msg("Background work")) }}
      />
      <DetailStack.Screen
        name="Workflows"
        component={StandaloneWorkflowsScreen}
        options={{
          title: m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`),
        }}
      />
      <DetailStack.Screen
        name="WorkflowRun"
        component={WorkflowRunScreen}
        getId={({ params }) => `${params.environmentId}:${params.runId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="WorkflowStep"
        component={WorkflowStepScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadPullRequests"
        component={ThreadPullRequestsScreen}
        options={{ title: m(msg("Linked pull requests")) }}
      />
      <DetailStack.Screen
        name="ThreadGuestShare"
        component={ThreadGuestShareScreen}
        options={{ title: m(msg("Share with guest")) }}
      />
      <DetailStack.Screen
        name="ThreadHandoff"
        component={ThreadHandoffSheet}
        options={{ title: m(msg("Continue on another machine")) }}
      />
      <DetailStack.Screen
        name="ThreadWorkspace"
        component={ThreadWorkspaceSheet}
        options={({ route }) => ({
          title:
            route.params.mode === "scratch"
              ? m(msg("Continue without project"))
              : m(msg("Move thread to project")),
        })}
      />
      <DetailStack.Screen
        name="ThreadWorkspaceFolder"
        component={ThreadWorkspaceFolderScreen}
        options={({ route }) => ({
          title:
            route.params.mode === "project-directory"
              ? m(msg("Change project folder"))
              : m(msg("Choose a workspace folder")),
        })}
      />
      <DetailStack.Screen
        name="NativeChildWork"
        component={NativeChildWorkSheet}
        options={{ title: m(msg("Subagent work")) }}
      />
      <DetailStack.Screen
        name="ThreadGroupEdit"
        component={ThreadGroupEditSheet}
        options={{ title: m(msg("Edit group")) }}
      />
      <DetailStack.Screen
        name="ThreadArrangement"
        component={ThreadArrangementSheet}
        options={{ title: m(msg("Arrange threads")) }}
      />
      <DetailStack.Screen
        name="LinkedThread"
        component={LinkedThreadScreen}
        options={({ route }) => ({
          title: route.params.title ?? m(msg`Thread on ${{ label: route.params.label }}`),
        })}
      />
      <DetailStack.Screen
        name="Issue"
        component={IssueScreen}
        getId={({ params }) =>
          `${params.environmentId}:${params.projectId}:${params.tracker}:${params.host ?? ""}:${params.scope}:${params.issueKey}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="IssueEdit"
        component={IssueEditScreen}
        options={({ route }) => ({
          title: route.params.field === "title" ? m(msg("Edit title")) : m(msg("Edit description")),
        })}
      />
      <DetailStack.Screen
        name="IssueLabels"
        component={IssueLabelsScreen}
        options={{ title: m(msg("Labels")) }}
      />
      <DetailStack.Screen
        name="IssueAssignees"
        component={IssueAssigneesScreen}
        options={{ title: m(msg("Assignees")) }}
      />
      <DetailStack.Screen
        name="IssueFilterSearch"
        component={IssueFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels"
              ? m(msg("Filter by label"))
              : m(msg("Filter by assignee")),
        })}
      />
      <DetailStack.Screen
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
