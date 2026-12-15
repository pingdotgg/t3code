import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import { addProjectScreens } from "../features/projects/addProjectStack.tsx";
import type { MessageResolver } from "../i18n/messages.ts";
import type { DetailRoutes } from "../routes.ts";
import { sideSafe } from "../ui/sideSafe.tsx";
import { lazyScreen } from "./lazyScreen.ts";

declare function require(id: string): unknown;

const getBrowserPreviewScreen = lazyScreen(
  () =>
    (
      require("../features/browser/BrowserPreviewScreen.tsx") as typeof import("../features/browser/BrowserPreviewScreen.tsx")
    ).BrowserPreviewScreen,
);
const getLocalPreviewScreen = lazyScreen(
  () =>
    (
      require("../features/browser/LocalPreviewScreen.tsx") as typeof import("../features/browser/LocalPreviewScreen.tsx")
    ).LocalPreviewScreen,
);
const getDevicePreviewScreen = lazyScreen(
  () =>
    (
      require("../features/devices/DevicePreviewScreen.tsx") as typeof import("../features/devices/DevicePreviewScreen.tsx")
    ).DevicePreviewScreen,
);
const getThreadArrangementSheet = lazyScreen(
  () =>
    (
      require("../features/home/ThreadArrangementSheet.tsx") as typeof import("../features/home/ThreadArrangementSheet.tsx")
    ).ThreadArrangementSheet,
);
const getThreadAttachmentScreen = lazyScreen(
  () =>
    (
      require("../features/files/AttachmentScreen.tsx") as typeof import("../features/files/AttachmentScreen.tsx")
    ).ThreadAttachmentScreen,
);
const getImagePreviewScreen = lazyScreen(
  () =>
    (
      require("../features/files/FilePreviews.tsx") as typeof import("../features/files/FilePreviews.tsx")
    ).ImagePreviewScreen,
);
const getThreadFileScreen = lazyScreen(
  () =>
    (
      require("../features/files/FileScreen.tsx") as typeof import("../features/files/FileScreen.tsx")
    ).ThreadFileScreen,
);
const getThreadFilesScreen = lazyScreen(
  () =>
    (
      require("../features/files/FilesScreen.tsx") as typeof import("../features/files/FilesScreen.tsx")
    ).ThreadFilesScreen,
);
const getVideoPreviewScreen = lazyScreen(
  () =>
    (
      require("../features/files/VideoFilePreview.tsx") as typeof import("../features/files/VideoFilePreview.tsx")
    ).VideoPreviewScreen,
);
const getIssueEditScreen = lazyScreen(
  () =>
    (
      require("../features/issues/IssueEditScreen.tsx") as typeof import("../features/issues/IssueEditScreen.tsx")
    ).IssueEditScreen,
);
const getIssueFilterSearchScreen = lazyScreen(
  () =>
    (
      require("../features/issues/IssueFilterSearchScreen.tsx") as typeof import("../features/issues/IssueFilterSearchScreen.tsx")
    ).IssueFilterSearchScreen,
);
const getIssueLabelsScreen = lazyScreen(
  () =>
    (
      require("../features/issues/IssuePickerScreens.tsx") as typeof import("../features/issues/IssuePickerScreens.tsx")
    ).IssueLabelsScreen,
);
const getIssueAssigneesScreen = lazyScreen(
  () =>
    (
      require("../features/issues/IssuePickerScreens.tsx") as typeof import("../features/issues/IssuePickerScreens.tsx")
    ).IssueAssigneesScreen,
);
const getIssueScreen = lazyScreen(
  () =>
    (
      require("../features/issues/IssueScreen.tsx") as typeof import("../features/issues/IssueScreen.tsx")
    ).IssueScreen,
);
const getNewChatBranchScreen = lazyScreen(
  () =>
    (
      require("../features/newChat/NewChatBranchScreen.tsx") as typeof import("../features/newChat/NewChatBranchScreen.tsx")
    ).NewChatBranchScreen,
);
const getNewChatEnvironmentScreen = lazyScreen(
  () =>
    (
      require("../features/newChat/NewChatEnvironmentScreen.tsx") as typeof import("../features/newChat/NewChatEnvironmentScreen.tsx")
    ).NewChatEnvironmentScreen,
);
const getNewChatProjectScreen = lazyScreen(
  () =>
    (
      require("../features/newChat/NewChatProjectScreen.tsx") as typeof import("../features/newChat/NewChatProjectScreen.tsx")
    ).NewChatProjectScreen,
);
const getNewChatRepositoriesScreen = lazyScreen(
  () =>
    (
      require("../features/newChat/NewChatRepositoriesScreen.tsx") as typeof import("../features/newChat/NewChatRepositoriesScreen.tsx")
    ).NewChatRepositoriesScreen,
);
const getNewChatScreen = lazyScreen(
  () =>
    (
      require("../features/newChat/NewChatScreen.tsx") as typeof import("../features/newChat/NewChatScreen.tsx")
    ).NewChatScreen,
);
const getThreadWorkspaceFolderScreen = lazyScreen(
  () =>
    (
      require("../features/projects/AddProjectScreens.tsx") as typeof import("../features/projects/AddProjectScreens.tsx")
    ).ThreadWorkspaceFolderScreen,
);
const getSideSafePullRequestDiff = lazyScreen(() =>
  sideSafe(
    (
      require("../features/pull-requests/PullRequestDiffScreen.tsx") as typeof import("../features/pull-requests/PullRequestDiffScreen.tsx")
    ).PullRequestDiffScreen,
  ),
);
const getPullRequestDiscussionScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestDiscussionScreen.tsx") as typeof import("../features/pull-requests/PullRequestDiscussionScreen.tsx")
    ).PullRequestDiscussionScreen,
);
const getPullRequestEditScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestEditScreen.tsx") as typeof import("../features/pull-requests/PullRequestEditScreen.tsx")
    ).PullRequestEditScreen,
);
const getPullRequestFilesScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestFilesScreen.tsx") as typeof import("../features/pull-requests/PullRequestFilesScreen.tsx")
    ).PullRequestFilesScreen,
);
const getPullRequestFilterSearchScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestFilterSearchScreen.tsx") as typeof import("../features/pull-requests/PullRequestFilterSearchScreen.tsx")
    ).PullRequestFilterSearchScreen,
);
const getPullRequestGuideStopScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/guide/PullRequestGuideStopScreen.tsx") as typeof import("../features/pull-requests/guide/PullRequestGuideStopScreen.tsx")
    ).PullRequestGuideStopScreen,
);
const getPullRequestInlineCommentScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestInlineCommentScreen.tsx") as typeof import("../features/pull-requests/PullRequestInlineCommentScreen.tsx")
    ).PullRequestInlineCommentScreen,
);
const getPullRequestLabelsScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestLabelsScreen.tsx") as typeof import("../features/pull-requests/PullRequestLabelsScreen.tsx")
    ).PullRequestLabelsScreen,
);
const getPullRequestReviewersScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestReviewersScreen.tsx") as typeof import("../features/pull-requests/PullRequestReviewersScreen.tsx")
    ).PullRequestReviewersScreen,
);
const getPullRequestReviewScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestReviewScreen.tsx") as typeof import("../features/pull-requests/PullRequestReviewScreen.tsx")
    ).PullRequestReviewScreen,
);
const getPullRequestScreen = lazyScreen(
  () =>
    (
      require("../features/pull-requests/PullRequestScreen.tsx") as typeof import("../features/pull-requests/PullRequestScreen.tsx")
    ).PullRequestScreen,
);
const getReviewCommentScreen = lazyScreen(
  () =>
    (
      require("../features/review/ReviewCommentScreen.tsx") as typeof import("../features/review/ReviewCommentScreen.tsx")
    ).ReviewCommentScreen,
);
const getSideSafeThreadReview = lazyScreen(() =>
  sideSafe(
    (
      require("../features/review/ThreadReviewScreen.tsx") as typeof import("../features/review/ThreadReviewScreen.tsx")
    ).ThreadReviewScreen,
  ),
);
const getTerminalOutputScreen = lazyScreen(
  () =>
    (
      require("../features/terminal/TerminalOutputScreen.tsx") as typeof import("../features/terminal/TerminalOutputScreen.tsx")
    ).TerminalOutputScreen,
);
const getThreadTerminalScreen = lazyScreen(
  () =>
    (
      require("../features/terminal/ThreadTerminalScreen.tsx") as typeof import("../features/terminal/ThreadTerminalScreen.tsx")
    ).ThreadTerminalScreen,
);
const getGitBranchesScreen = lazyScreen(
  () =>
    (
      require("../features/thread/git/GitBranchesScreen.tsx") as typeof import("../features/thread/git/GitBranchesScreen.tsx")
    ).GitBranchesScreen,
);
const getGitCommitScreen = lazyScreen(
  () =>
    (
      require("../features/thread/git/GitCommitScreen.tsx") as typeof import("../features/thread/git/GitCommitScreen.tsx")
    ).GitCommitScreen,
);
const getGitConfirmScreen = lazyScreen(
  () =>
    (
      require("../features/thread/git/GitConfirmScreen.tsx") as typeof import("../features/thread/git/GitConfirmScreen.tsx")
    ).GitConfirmScreen,
);
const getGitOverviewScreen = lazyScreen(
  () =>
    (
      require("../features/thread/git/GitOverviewScreen.tsx") as typeof import("../features/thread/git/GitOverviewScreen.tsx")
    ).GitOverviewScreen,
);
const getHtmlRenderScreen = lazyScreen(
  () =>
    (
      require("../features/thread/HtmlRender.tsx") as typeof import("../features/thread/HtmlRender.tsx")
    ).HtmlRenderScreen,
);
const getLinkedThreadScreen = lazyScreen(
  () =>
    (
      require("../features/thread/LinkedThreadScreen.tsx") as typeof import("../features/thread/LinkedThreadScreen.tsx")
    ).LinkedThreadScreen,
);
const getMcpAppScreen = lazyScreen(
  () =>
    (require("../features/thread/McpApp.tsx") as typeof import("../features/thread/McpApp.tsx"))
      .McpAppScreen,
);
const getThreadAgentsScreen = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadAgentsScreen.tsx") as typeof import("../features/thread/ThreadAgentsScreen.tsx")
    ).ThreadAgentsScreen,
);
const getThreadBackgroundWorkScreen = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadBackgroundWorkScreen.tsx") as typeof import("../features/thread/ThreadBackgroundWorkScreen.tsx")
    ).ThreadBackgroundWorkScreen,
);
const getNativeChildWorkSheet = lazyScreen(
  () =>
    (
      require("../features/thread/NativeChildWorkSheet.tsx") as typeof import("../features/thread/NativeChildWorkSheet.tsx")
    ).NativeChildWorkSheet,
);
const getThreadGuestShareScreen = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadGuestShareScreen.tsx") as typeof import("../features/thread/ThreadGuestShareScreen.tsx")
    ).ThreadGuestShareScreen,
);
const getThreadHandoffSheet = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadHandoffSheet.tsx") as typeof import("../features/thread/ThreadHandoffSheet.tsx")
    ).ThreadHandoffSheet,
);
const getThreadPullRequestsScreen = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadPullRequestsScreen.tsx") as typeof import("../features/thread/ThreadPullRequestsScreen.tsx")
    ).ThreadPullRequestsScreen,
);
const getThreadScreen = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadScreen.tsx") as typeof import("../features/thread/ThreadScreen.tsx")
    ).ThreadScreen,
);
const getThreadWorkspaceSheet = lazyScreen(
  () =>
    (
      require("../features/thread/ThreadWorkspaceSheet.tsx") as typeof import("../features/thread/ThreadWorkspaceSheet.tsx")
    ).ThreadWorkspaceSheet,
);
const getStandaloneWorkflowsScreen = lazyScreen(() => {
  const { WorkflowsScreen } =
    require("../features/workflows/WorkflowsScreen.tsx") as typeof import("../features/workflows/WorkflowsScreen.tsx");
  return function StandaloneWorkflowsScreen() {
    return <WorkflowsScreen standalone />;
  };
});
const getWorkflowRunScreen = lazyScreen(
  () =>
    (
      require("../features/workflows/WorkflowRunScreen.tsx") as typeof import("../features/workflows/WorkflowRunScreen.tsx")
    ).WorkflowRunScreen,
);
const getWorkflowStepScreen = lazyScreen(
  () =>
    (
      require("../features/workflows/WorkflowStepScreen.tsx") as typeof import("../features/workflows/WorkflowStepScreen.tsx")
    ).WorkflowStepScreen,
);

const DetailStack = createStackNavigator<DetailRoutes>();

/** Shared detail screens pushed onto any tab stack (Chats, PRs, Issues, and Settings overflow). */
export function detailScreens(m: MessageResolver) {
  return (
    <>
      <DetailStack.Screen
        name="NewChat"
        getComponent={getNewChatScreen}
        getId={() => "new-chat"}
        options={{ title: m(msg("New thread")) }}
      />
      <DetailStack.Screen
        name="NewChatBranch"
        getComponent={getNewChatBranchScreen}
        options={{ title: m(msg("Branch")) }}
      />
      <DetailStack.Screen
        name="NewChatRepositories"
        getComponent={getNewChatRepositoriesScreen}
        options={{ title: m(msg("Repositories")) }}
      />
      <DetailStack.Screen
        name="NewChatProject"
        getComponent={getNewChatProjectScreen}
        options={{ title: m(msg("Choose project")) }}
      />
      <DetailStack.Screen
        name="NewChatEnvironment"
        getComponent={getNewChatEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      {addProjectScreens(m)}
      <DetailStack.Screen
        name="Thread"
        getComponent={getThreadScreen}
        getId={({ params }) => `${params.environmentId}:${params.threadId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequest"
        getComponent={getPullRequestScreen}
        getId={({ params }) =>
          params.fromLinkedList
            ? undefined
            : `${params.environmentId}:${params.projectId}:${params.host ?? ""}:${params.repository}:${params.number}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequestFiles"
        getComponent={getPullRequestFilesScreen}
        options={{ title: m(msg("Files changed")) }}
      />
      <DetailStack.Screen
        name="PullRequestDiff"
        getComponent={getSideSafePullRequestDiff}
        options={({ route }) => ({
          title: m(msg`#${{ number: route.params.number }} changes`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestGuideStop"
        getComponent={getPullRequestGuideStopScreen}
        options={({ route }) => ({
          title: m(msg`Stop ${{ position: route.params.position + 1 }}`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestInlineComment"
        getComponent={getPullRequestInlineCommentScreen}
        options={{ title: m(msg("Review comment")) }}
      />
      <DetailStack.Screen
        name="PullRequestReview"
        getComponent={getPullRequestReviewScreen}
        options={({ route }) => ({
          title: route.params.mode === "review" ? m(msg("Submit review")) : m(msg("Add comment")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestDiscussion"
        getComponent={getPullRequestDiscussionScreen}
        options={{ title: m(msg("Discussion")) }}
      />
      <DetailStack.Screen
        name="PullRequestEdit"
        getComponent={getPullRequestEditScreen}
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
        getComponent={getPullRequestLabelsScreen}
        options={{
          title: m(msg({ context: "pull request labels sheet title" })`Labels`),
        }}
      />
      <DetailStack.Screen
        name="PullRequestReviewers"
        getComponent={getPullRequestReviewersScreen}
        options={{ title: m(msg("Request review")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminal"
        getComponent={getThreadTerminalScreen}
        options={{ title: m(msg("Terminal")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminalOutput"
        getComponent={getTerminalOutputScreen}
        options={{ title: m(msg("Terminal output")) }}
      />
      <DetailStack.Screen
        name="ThreadReview"
        getComponent={getSideSafeThreadReview}
        options={{ title: m(msg({ context: "screen title, thread code review" })`Review`) }}
      />
      <DetailStack.Screen
        name="HtmlRender"
        getComponent={getHtmlRenderScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="McpApp"
        getComponent={getMcpAppScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadBrowserPreview"
        getComponent={getBrowserPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadDevicePreview"
        getComponent={getDevicePreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Devices`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadLocalPreview"
        getComponent={getLocalPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadReviewComment"
        getComponent={getReviewCommentScreen}
        options={{ title: m(msg("Add comment")) }}
      />
      <DetailStack.Screen
        name="ThreadFiles"
        getComponent={getThreadFilesScreen}
        options={{ title: m(msg("Files")) }}
      />
      <DetailStack.Screen
        name="ThreadFile"
        getComponent={getThreadFileScreen}
        options={({ route }) => ({
          title: route.params.path.split("/").at(-1) ?? m(msg({ context: "noun" })`File`),
        })}
      />
      <DetailStack.Screen
        name="ThreadAttachment"
        getComponent={getThreadAttachmentScreen}
        options={({ route }) => ({ title: route.params.attachment.name })}
      />
      <DetailStack.Screen
        name="VideoPreview"
        getComponent={getVideoPreviewScreen}
        options={({ route }) => ({ title: route.params.name })}
      />
      <DetailStack.Screen
        name="ImagePreview"
        getComponent={getImagePreviewScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="GitOverview"
        getComponent={getGitOverviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Git`) }}
      />
      <DetailStack.Screen
        name="GitCommit"
        getComponent={getGitCommitScreen}
        options={{ title: m(msg("Commit changes")) }}
      />
      <DetailStack.Screen
        name="GitBranches"
        getComponent={getGitBranchesScreen}
        options={{ title: m(msg("Branches & worktrees")) }}
      />
      <DetailStack.Screen
        name="GitConfirm"
        getComponent={getGitConfirmScreen}
        options={{ title: m(msg("Confirm action")) }}
      />
      <DetailStack.Screen
        name="ThreadAgents"
        getComponent={getThreadAgentsScreen}
        options={{ title: m(msg("Agents")) }}
      />
      <DetailStack.Screen
        name="ThreadBackgroundWork"
        getComponent={getThreadBackgroundWorkScreen}
        options={{ title: m(msg("Background work")) }}
      />
      <DetailStack.Screen
        name="Workflows"
        getComponent={getStandaloneWorkflowsScreen}
        options={{
          title: m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`),
        }}
      />
      <DetailStack.Screen
        name="WorkflowRun"
        getComponent={getWorkflowRunScreen}
        getId={({ params }) => `${params.environmentId}:${params.runId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="WorkflowStep"
        getComponent={getWorkflowStepScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadPullRequests"
        getComponent={getThreadPullRequestsScreen}
        options={{ title: m(msg("Linked pull requests")) }}
      />
      <DetailStack.Screen
        name="ThreadGuestShare"
        getComponent={getThreadGuestShareScreen}
        options={{ title: m(msg("Share with guest")) }}
      />
      <DetailStack.Screen
        name="ThreadHandoff"
        getComponent={getThreadHandoffSheet}
        options={{ title: m(msg("Continue on another machine")) }}
      />
      <DetailStack.Screen
        name="ThreadWorkspace"
        getComponent={getThreadWorkspaceSheet}
        options={({ route }) => ({
          title:
            route.params.mode === "scratch"
              ? m(msg("Continue without project"))
              : m(msg("Move thread to project")),
        })}
      />
      <DetailStack.Screen
        name="ThreadWorkspaceFolder"
        getComponent={getThreadWorkspaceFolderScreen}
        options={({ route }) => ({
          title:
            route.params.mode === "project-directory"
              ? m(msg("Change project folder"))
              : m(msg("Choose a workspace folder")),
        })}
      />
      <DetailStack.Screen
        name="NativeChildWork"
        getComponent={getNativeChildWorkSheet}
        options={{ title: m(msg("Subagent work")) }}
      />
      <DetailStack.Screen
        name="ThreadArrangement"
        getComponent={getThreadArrangementSheet}
        options={{ title: m(msg("Arrange threads")) }}
      />
      <DetailStack.Screen
        name="LinkedThread"
        getComponent={getLinkedThreadScreen}
        options={({ route }) => ({
          title: route.params.title ?? m(msg`Thread on ${{ label: route.params.label }}`),
        })}
      />
      <DetailStack.Screen
        name="Issue"
        getComponent={getIssueScreen}
        getId={({ params }) =>
          `${params.environmentId}:${params.projectId}:${params.tracker}:${params.host ?? ""}:${params.scope}:${params.issueKey}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="IssueEdit"
        getComponent={getIssueEditScreen}
        options={({ route }) => ({
          title: route.params.field === "title" ? m(msg("Edit title")) : m(msg("Edit description")),
        })}
      />
      <DetailStack.Screen
        name="IssueLabels"
        getComponent={getIssueLabelsScreen}
        options={{ title: m(msg("Labels")) }}
      />
      <DetailStack.Screen
        name="IssueAssignees"
        getComponent={getIssueAssigneesScreen}
        options={{ title: m(msg("Assignees")) }}
      />
      <DetailStack.Screen
        name="IssueFilterSearch"
        getComponent={getIssueFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels"
              ? m(msg("Filter by label"))
              : m(msg("Filter by assignee")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestFilterSearch"
        getComponent={getPullRequestFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels" ? m(msg("Filter by label")) : m(msg("Filter by author")),
        })}
      />
    </>
  );
}
