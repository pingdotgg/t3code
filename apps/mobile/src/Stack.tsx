import {
  createPathConfigForStaticNavigation,
  getPathFromState,
  NavigationState,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import { createNativeStackScreen } from "@react-navigation/native-stack";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { createElement, useEffect, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions } from "react-native";
import { useResolveClassNames } from "uniwind";

import {
  RenderErrorBoundary,
  RenderFailureView,
  type RenderFailureProps,
} from "./components/RenderErrorBoundary";
import { AppText as Text } from "./components/ui/AppText";
import { markPerfProbe } from "./connection/app-state-wakeups";
import { WorkspaceConnectionStatusProvider } from "./features/home/WorkspaceConnectionTitle";
import {
  recordHomeFocus,
  recordHomeTransitionEnd,
  recordHomeTransitionStart,
} from "./features/home/home-route-visibility";
import {
  HardwareKeyboardCommandOverlay,
  HardwareKeyboardCommandProvider,
} from "./features/keyboard/HardwareKeyboardCommandProvider";
import { AdaptiveWorkspaceLayout } from "./features/layout/AdaptiveWorkspaceLayout";
import { createWorkspaceStackNavigator } from "./features/layout/createWorkspaceStackNavigator";
import { immersiveRoute, modalRoute, pageRoute, sheetRoute } from "./features/layout/route-options";
import {
  isWorkspaceOverlayRoute,
  registerPresentedRoutes,
} from "./features/layout/workspace-overlay-routes";
import { AndroidWorkspaceTabsProvider } from "./features/layout/workspace/AndroidWorkspaceTabsProvider";
import { WorkspaceRootScreen } from "./features/layout/workspace/WorkspaceRootScreen";
import { getCompactBrandHeaderOptions } from "./features/layout/workspace/brand-header-options";
import { workspaceDetailRouter } from "./features/layout/workspace/workspace-detail-selection";
import { DEFAULT_SETTINGS_PAGE } from "./features/layout/workspace/workspace-tab-navigation";
import { SettingsEnvironmentFilterProvider } from "./features/settings/settings-environment-filter";
import { openSettings, settingsOpenIn } from "./features/settings/settings-navigation";
import { ShowcaseReadyMarker } from "./features/showcase/ShowcaseCaptureCoordinator";
import { NewTaskFlowProvider } from "./features/threads/new-task-flow-provider";
import { newTaskFlowKey } from "./features/threads/new-task-flow-state";
import { isDraftThreadRoute } from "./features/threads/thread-route-state";
import { androidWorkspaceDestinationAnimation } from "./lib/android-workspace-navigation";
import { FILE_PATH_LINK_PARAM } from "./lib/appLinking";
import { deriveLayout } from "./lib/layout";
import { useNativeLayoutMetrics } from "./native/native-layout-metrics";
import { isPresentedRoute } from "./native/workspace-stack-projection";

// Defers evaluating non-launch route modules until the route renders while preserving the exact
// component type for React Navigation static param inference. Skip closure caching in __DEV__ so
// Fast Refresh picks up updated screen exports cleanly.
function lazyScreen<T extends ComponentType<never>>(load: () => T): T {
  let Resolved: ComponentType<Record<string, unknown>> | null = null;
  function LazyScreen(props: Record<string, unknown>) {
    const Component =
      typeof __DEV__ !== "undefined" && __DEV__
        ? (load() as unknown as ComponentType<Record<string, unknown>>)
        : (Resolved ??= load() as unknown as ComponentType<Record<string, unknown>>);
    return createElement(Component, props);
  }
  return LazyScreen as unknown as T;
}

const ThreadRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadRouteScreen") as typeof import("./features/threads/ThreadRouteScreen")
    ).ThreadRouteScreen,
);
const FullscreenThreadRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadRouteScreen") as typeof import("./features/threads/ThreadRouteScreen")
    ).FullscreenThreadRouteScreen,
);

const ComponentCatalogScreenLazy = lazyScreen(
  () =>
    (
      require("./features/development/ComponentCatalogScreen") as typeof import("./features/development/ComponentCatalogScreen")
    ).ComponentCatalogScreen,
);
const PullRequestRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestRouteScreen,
);
const PullRequestFileRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestFileRouteScreen,
);
const PullRequestGuideStopScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/guide/PullRequestGuideScreen") as typeof import("./features/pull-requests/guide/PullRequestGuideScreen")
    ).PullRequestGuideStopScreen,
);
const PullRequestFilesSheetLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestFiles") as typeof import("./features/pull-requests/PullRequestFiles")
    ).PullRequestFilesSheet,
);
const PullRequestReviewersScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewersScreen") as typeof import("./features/pull-requests/PullRequestReviewersScreen")
    ).PullRequestReviewersScreen,
);
const PullRequestLabelsScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestLabelsScreen") as typeof import("./features/pull-requests/PullRequestLabelsScreen")
    ).PullRequestLabelsScreen,
);
const PullRequestFilterSearchScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestFilterSearchScreen") as typeof import("./features/pull-requests/PullRequestFilterSearchScreen")
    ).PullRequestFilterSearchScreen,
);
const PullRequestDiscussionScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestDiscussionScreen") as typeof import("./features/pull-requests/PullRequestDiscussionScreen")
    ).PullRequestDiscussionScreen,
);
const PullRequestInlineCommentScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestInlineCommentScreen") as typeof import("./features/pull-requests/PullRequestInlineCommentScreen")
    ).PullRequestInlineCommentScreen,
);
const PullRequestReviewSheetLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewSheet") as typeof import("./features/pull-requests/PullRequestReviewSheet")
    ).PullRequestReviewSheet,
);
const PullRequestEditScreenLazy = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestEditScreen") as typeof import("./features/pull-requests/PullRequestEditScreen")
    ).PullRequestEditScreen,
);
const IssueRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/issues/IssueRouteScreen") as typeof import("./features/issues/IssueRouteScreen")
    ).IssueRouteScreen,
);
const IssueEditScreenLazy = lazyScreen(
  () =>
    (
      require("./features/issues/IssueEditScreen") as typeof import("./features/issues/IssueEditScreen")
    ).IssueEditScreen,
);
const IssueLabelsScreenLazy = lazyScreen(
  () =>
    (
      require("./features/issues/IssueLabelsScreen") as typeof import("./features/issues/IssueLabelsScreen")
    ).IssueLabelsScreen,
);
const IssueAssigneesScreenLazy = lazyScreen(
  () =>
    (
      require("./features/issues/IssueAssigneesScreen") as typeof import("./features/issues/IssueAssigneesScreen")
    ).IssueAssigneesScreen,
);
const IssueFilterSearchScreenLazy = lazyScreen(
  () =>
    (
      require("./features/issues/IssueFilterSearchScreen") as typeof import("./features/issues/IssueFilterSearchScreen")
    ).IssueFilterSearchScreen,
);
const NewTaskRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskRouteScreen") as typeof import("./features/threads/NewTaskRouteScreen")
    ).NewTaskRouteScreen,
);
const NewTaskEnvironmentPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskEnvironmentPickerRouteScreen,
);
const NewTaskBranchPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskBranchPickerRouteScreen,
);
const NewTaskRepositoriesPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskRepositoriesPickerRouteScreen,
);
const AddProjectSourceRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectSourceRoute") as typeof import("./features/projects/AddProjectSourceRoute")
    ).AddProjectSourceRoute,
);
const AddProjectRepositoryRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectRepositoryRoute") as typeof import("./features/projects/AddProjectRepositoryRoute")
    ).AddProjectRepositoryRoute,
);
const AddProjectDestinationRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectDestinationRoute") as typeof import("./features/projects/AddProjectDestinationRoute")
    ).AddProjectDestinationRoute,
);
const AddProjectLocalRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectLocalRoute") as typeof import("./features/projects/AddProjectLocalRoute")
    ).AddProjectLocalRoute,
);
const ThreadWorkspaceFolderRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectLocalRoute") as typeof import("./features/projects/AddProjectLocalRoute")
    ).ThreadWorkspaceFolderRoute,
);
const AddProjectNewRouteLazy = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectNewRoute") as typeof import("./features/projects/AddProjectNewRoute")
    ).AddProjectNewRoute,
);
const ThreadFilesTreeScreenLazy = lazyScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFilesTreeScreen,
);
const ThreadFileScreenLazy = lazyScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFileScreen,
);
const AttachmentFileScreenLazy = lazyScreen(
  () =>
    (
      require("./features/files/AttachmentFileScreen") as typeof import("./features/files/AttachmentFileScreen")
    ).AttachmentFileScreen,
);
const NewTaskThreadSettingsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).NewTaskThreadSettingsRouteScreen,
);
const ExistingThreadSettingsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).ExistingThreadSettingsRouteScreen,
);
const ThreadTerminalRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/terminal/ThreadTerminalRouteScreen") as typeof import("./features/terminal/ThreadTerminalRouteScreen")
    ).ThreadTerminalRouteScreen,
);
const DevicePreviewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/devices/DevicePreviewRouteScreen") as typeof import("./features/devices/DevicePreviewRouteScreen")
    ).DevicePreviewRouteScreen,
);
const BrowserPreviewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/browser/BrowserPreviewRouteScreen") as typeof import("./features/browser/BrowserPreviewRouteScreen")
    ).BrowserPreviewRouteScreen,
);
const LocalPreviewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/browser/LocalPreviewRouteScreen") as typeof import("./features/browser/LocalPreviewRouteScreen")
    ).LocalPreviewRouteScreen,
);
const ReviewSheetLazy = lazyScreen(
  () =>
    (require("./features/review/ReviewSheet") as typeof import("./features/review/ReviewSheet"))
      .ReviewSheet,
);
const ReviewCommentComposerSheetLazy = lazyScreen(
  () =>
    (
      require("./features/review/ReviewCommentComposerSheet") as typeof import("./features/review/ReviewCommentComposerSheet")
    ).ReviewCommentComposerSheet,
);
const McpAppFullscreenScreenLazy = lazyScreen(
  () =>
    (
      require("./features/threads/McpAppFullscreenScreen") as typeof import("./features/threads/McpAppFullscreenScreen")
    ).McpAppFullscreenScreen,
);
const ThreadQueueSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadQueueControl") as typeof import("./features/threads/ThreadQueueControl")
    ).ThreadQueueSheet,
);
const WorkflowRunRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/workflows/WorkflowRunRouteScreen") as typeof import("./features/workflows/WorkflowRunRouteScreen")
    ).WorkflowRunRouteScreen,
);
const WorkflowStepSheetLazy = lazyScreen(
  () =>
    (
      require("./features/workflows/WorkflowStepSheet") as typeof import("./features/workflows/WorkflowStepSheet")
    ).WorkflowStepSheet,
);
const ThreadBackgroundWorkSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadBackgroundWorkSheet") as typeof import("./features/threads/ThreadBackgroundWorkSheet")
    ).ThreadBackgroundWorkSheet,
);
const ThreadAgentsSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadAgentsSheet") as typeof import("./features/threads/ThreadAgentsSheet")
    ).ThreadAgentsSheet,
);
const LinkedThreadSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/LinkedThreadSheet") as typeof import("./features/threads/LinkedThreadSheet")
    ).LinkedThreadSheet,
);
const ThreadGuestShareSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadGuestShareSheet") as typeof import("./features/threads/ThreadGuestShareSheet")
    ).ThreadGuestShareSheet,
);
const ThreadWorkspaceSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadWorkspaceSheet") as typeof import("./features/threads/ThreadWorkspaceSheet")
    ).ThreadWorkspaceSheet,
);
const ThreadHandoffSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadHandoffSheet") as typeof import("./features/threads/ThreadHandoffSheet")
    ).ThreadHandoffSheet,
);
const GitOverviewSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitOverviewSheet") as typeof import("./features/threads/git/GitOverviewSheet")
    ).GitOverviewSheet,
);
const ThreadPullRequestsSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadPullRequestsSheet") as typeof import("./features/threads/ThreadPullRequestsSheet")
    ).ThreadPullRequestsSheet,
);
const GitCommitSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitCommitSheet") as typeof import("./features/threads/git/GitCommitSheet")
    ).GitCommitSheet,
);
const GitBranchesSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitBranchesSheet") as typeof import("./features/threads/git/GitBranchesSheet")
    ).GitBranchesSheet,
);
const GitConfirmSheetLazy = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitConfirmSheet") as typeof import("./features/threads/git/GitConfirmSheet")
    ).GitConfirmSheet,
);
const SettingsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsRouteScreen") as typeof import("./features/settings/SettingsRouteScreen")
    ).SettingsRouteScreen,
);
const SettingsEnvironmentsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentsRouteScreen") as typeof import("./features/settings/SettingsEnvironmentsRouteScreen")
    ).SettingsEnvironmentsRouteScreen,
);
const SettingsEnvironmentDetailRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentDetailRouteScreen") as typeof import("./features/settings/SettingsEnvironmentDetailRouteScreen")
    ).SettingsEnvironmentDetailRouteScreen,
);
const SettingsThreadsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsThreadsRouteScreen,
);
const SettingsEnvironmentSourceControlRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentSourceControlRouteScreen,
);
const SettingsWorktreesRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsWorktreesRouteScreen,
);
const SettingsEnvironmentMaintenanceRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentMaintenanceRouteScreen,
);
const SettingsSourceControlProviderRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsSourceControlDetailRouteScreens") as typeof import("./features/settings/SettingsSourceControlDetailRouteScreens")
    ).SettingsSourceControlProviderRouteScreen,
);
const SettingsIssueTrackerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsSourceControlDetailRouteScreens") as typeof import("./features/settings/SettingsSourceControlDetailRouteScreens")
    ).SettingsIssueTrackerRouteScreen,
);
const SettingsLabsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/ThreadSettingsSections") as typeof import("./features/settings/ThreadSettingsSections")
    ).SettingsLabsRouteScreen,
);
const SettingsProviderAccountsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProviderAccountsRouteScreen") as typeof import("./features/settings/SettingsProviderAccountsRouteScreen")
    ).SettingsProviderAccountsRouteScreen,
);
const SettingsNotificationsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsNotificationsRouteScreen") as typeof import("./features/settings/SettingsNotificationsRouteScreen")
    ).SettingsNotificationsRouteScreen,
);
const SettingsAboutRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAboutRouteScreen") as typeof import("./features/settings/SettingsAboutRouteScreen")
    ).SettingsAboutRouteScreen,
);
const ConnectionsNewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/connection/ConnectionsNewRouteScreen") as typeof import("./features/connection/ConnectionsNewRouteScreen")
    ).ConnectionsNewRouteScreen,
);
const ArchivedThreadsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/archive/ArchivedThreadsRouteScreen") as typeof import("./features/archive/ArchivedThreadsRouteScreen")
    ).ArchivedThreadsRouteScreen,
);
const SettingsNavigationRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsNavigationRouteScreen") as typeof import("./features/settings/SettingsNavigationRouteScreen")
    ).SettingsNavigationRouteScreen,
);
const SettingsThreadRowsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsThreadRowsRouteScreen") as typeof import("./features/settings/SettingsThreadRowsRouteScreen")
    ).SettingsThreadRowsRouteScreen,
);
const SettingsAppearanceRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAppearanceRouteScreen") as typeof import("./features/settings/SettingsAppearanceRouteScreen")
    ).SettingsAppearanceRouteScreen,
);
const SettingsProjectGroupingRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProjectGroupingRouteScreen") as typeof import("./features/settings/SettingsProjectGroupingRouteScreen")
    ).SettingsProjectGroupingRouteScreen,
);
const SettingsLanguageRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsLanguageRouteScreen") as typeof import("./features/settings/SettingsLanguageRouteScreen")
    ).SettingsLanguageRouteScreen,
);
const SettingsProjectOverviewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProjectOverviewRouteScreen") as typeof import("./features/settings/SettingsProjectOverviewRouteScreen")
    ).SettingsProjectOverviewRouteScreen,
);
const SettingsKeyboardRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsKeyboardRouteScreen") as typeof import("./features/settings/SettingsKeyboardRouteScreen")
    ).SettingsKeyboardRouteScreen,
);
const SettingsVoiceRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsVoiceRouteScreen") as typeof import("./features/settings/SettingsVoiceRouteScreen")
    ).SettingsVoiceRouteScreen,
);
const SettingsVoiceModelsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsVoiceModelsRouteScreen") as typeof import("./features/settings/SettingsVoiceModelsRouteScreen")
    ).SettingsVoiceModelsRouteScreen,
);
const SettingsFollowUpRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsFollowUpRouteScreen") as typeof import("./features/settings/SettingsFollowUpRouteScreen")
    ).SettingsFollowUpRouteScreen,
);
const SettingsScheduledTasksRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTasksRouteScreen,
);
const SettingsScheduledTaskNewRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskNewRouteScreen,
);
const SettingsScheduledTaskEditRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskEditRouteScreen,
);
const ScheduledTaskBranchPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskBranchPickerRouteScreen,
);
const ScheduledTaskThreadPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskThreadPickerRouteScreen,
);
const ScheduledTaskModelPickerRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskModelPickerRouteScreen,
);
const SettingsClientStorageRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsClientStorageRouteScreen") as typeof import("./features/settings/SettingsClientStorageRouteScreen")
    ).SettingsClientStorageRouteScreen,
);
const SettingsDiagnosticsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/diagnostics/SettingsDiagnosticsRouteScreen") as typeof import("./features/diagnostics/SettingsDiagnosticsRouteScreen")
    ).SettingsDiagnosticsRouteScreen,
);
const UsageLimitAccountScreenLazy = lazyScreen(
  () =>
    (
      require("./features/usage/UsageLimitsPooled") as typeof import("./features/usage/UsageLimitsPooled")
    ).UsageLimitAccountScreen,
);
const SettingsOpenSourceLicensesRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicensesRouteScreen,
);
const SettingsOpenSourceLicenseRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicenseRouteScreen,
);
const UsageRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/usage/UsageRouteScreen") as typeof import("./features/usage/UsageRouteScreen")
    ).UsageRouteScreen,
);
const SettingsAuthRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAuthRouteScreen") as typeof import("./features/settings/SettingsAuthRouteScreen")
    ).SettingsAuthRouteScreen,
);
const SettingsLegalRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsLegalRouteScreen") as typeof import("./features/settings/SettingsLegalRouteScreen")
    ).SettingsLegalRouteScreen,
);
const ConnectOnboardingRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/cloud/ConnectOnboardingRouteScreen") as typeof import("./features/cloud/ConnectOnboardingRouteScreen")
    ).ConnectOnboardingRouteScreen,
);
const ConnectionsRouteScreenLazy = lazyScreen(
  () =>
    (
      require("./features/connection/ConnectionsRouteScreen") as typeof import("./features/connection/ConnectionsRouteScreen")
    ).ConnectionsRouteScreen,
);

const settingsPage = () => pageRoute({ itemStyle: "standard" });

const { title: _compactBrandTitle, ...compactBrandHeaderOptions } = getCompactBrandHeaderOptions();

// Resolved in the rendered Navigator's screenOptions so each header title follows the UI language;
// route options stay plain objects because registerPresentedRoutes reads them at load.
const ROUTE_TITLES: Readonly<Record<string, string | Msg>> = {
  Settings: msg("Settings"),
  SettingsEnvironments: msg("Environments"),
  SettingsEnvironmentDetail: msg("Environment"),
  SettingsEnvironmentNewThreads: msg("Threads"),
  SettingsEnvironmentSourceControl: msg("Source control & issues"),
  SettingsSourceControlProvider: msg({
    context: "settings page of one source control provider",
  })`Provider`,
  SettingsIssueTracker: msg("Issue tracker"),
  SettingsEnvironmentAgentBehavior: msg("Threads"),
  SettingsWorktrees: msg("Worktrees"),
  SettingsLabs: msg("Labs"),
  SettingsProviderAccounts: msg("Providers"),
  SettingsEnvironmentMaintenance: msg("Maintenance"),
  SettingsNotifications: msg("Notifications"),
  SettingsThreads: msg("Threads"),
  SettingsAbout: msg("About"),
  SettingsEnvironmentNew: msg("Add Environment"),
  SettingsArchive: msg({ context: "noun, settings page of archived threads" })`Archive`,
  SettingsNavigation: msg("Navigation tabs"),
  SettingsThreadRows: msg("Thread rows"),
  SettingsAppearance: msg("Appearance"),
  SettingsProjectGrouping: msg("General"),
  SettingsOrganization: msg("General"),
  SettingsLanguage: msg("Language"),
  SettingsProjectOverview: msg("Projects"),
  SettingsKeyboard: msg("Keyboard"),
  SettingsVoice: msg("Voice"),
  SettingsFollowUp: msg({ context: "noun, settings page title" })`Chat`,
  SettingsScheduledTasks: msg("Scheduled tasks"),
  SettingsScheduledTaskNew: msg("New scheduled task"),
  SettingsScheduledTaskEdit: msg("Edit scheduled task"),
  SettingsScheduledTaskBranch: msg("Base branch"),
  SettingsScheduledTaskThread: msg("Destination"),
  SettingsClientStorage: msg("Client Storage"),
  SettingsDiagnostics: msg("Diagnostics"),
  SettingsUsageAccount: msg("Account"),
  SettingsOpenSourceLicenses: msg("Open source licenses"),
  SettingsOpenSourceLicense: msg("License notice"),
  SettingsUsage: msg("Usage"),
  ComponentCatalog: msg("UI components"),
  NewTaskProject: msg("Choose project"),
  NewTaskEnvironment: msg("Environment"),
  NewTaskBranch: msg("Branch"),
  NewTaskRepositories: msg("Repositories"),
  AddProject: msg("Add project"),
  ThreadFiles: msg("Files"),
  WorkflowRun: msg({ context: "noun, page title for one workflow run" })`Run`,
  SettingsLegal: msg("Legal"),
  ConnectOnboarding: msg`Set up ${{ product: "T3 Connect" }}`,
  Connections: msg("Environments"),
  ConnectionsNew: msg("Add Environment"),
};

// Thread settings keep the Duo's vertical bar so cancel, search, filter and confirm sit in the
// rail. The picker stack spans the sheet so its header reaches the rail, and insets its content.
const THREAD_SETTINGS_ROUTE = sheetRoute({
  detent: "full",
  header: "none",
  android: "card",
  spansRail: true,
});

// Search sheets push on Android like the branch picker; a formSheet there leaves the list's
// header peeking above it once the keyboard opens.
const SEARCH_SHEET_ROUTE = sheetRoute({ detent: 0.75, android: "card", itemStyle: "editor" });

const SETTINGS_SCREENS = {
  Settings: createNativeStackScreen({
    screen: SettingsRouteScreenLazy,
    linking: "settings",
    options: {
      ...pageRoute({ itemStyle: "standard", root: true }),
      ...(Platform.OS === "android" ? { animation: "none" as const } : {}),
    },
  }),
  SettingsEnvironments: createNativeStackScreen({
    screen: SettingsEnvironmentsRouteScreenLazy,
    linking: "settings/environments",
    options: settingsPage(),
  }),
  SettingsEnvironmentDetail: createNativeStackScreen({
    screen: SettingsEnvironmentDetailRouteScreenLazy,
    linking: "settings/environments/:environmentId",
    options: settingsPage(),
  }),
  // Old links to New threads and Agent behavior open Threads, which absorbed them.
  SettingsEnvironmentNewThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreenLazy,
    linking: "settings/new-threads",
    options: settingsPage(),
  }),
  SettingsEnvironmentSourceControl: createNativeStackScreen({
    screen: SettingsEnvironmentSourceControlRouteScreenLazy,
    linking: "settings/source-control",
    options: settingsPage(),
  }),
  SettingsSourceControlProvider: createNativeStackScreen({
    screen: SettingsSourceControlProviderRouteScreenLazy,
    options: settingsPage(),
  }),
  SettingsIssueTracker: createNativeStackScreen({
    screen: SettingsIssueTrackerRouteScreenLazy,
    options: settingsPage(),
  }),
  SettingsEnvironmentAgentBehavior: createNativeStackScreen({
    screen: SettingsThreadsRouteScreenLazy,
    linking: "settings/agent-behavior",
    options: settingsPage(),
  }),
  SettingsWorktrees: createNativeStackScreen({
    screen: SettingsWorktreesRouteScreenLazy,
    linking: "settings/worktrees",
    options: settingsPage(),
  }),
  SettingsLabs: createNativeStackScreen({
    screen: SettingsLabsRouteScreenLazy,
    linking: "settings/labs",
    options: settingsPage(),
  }),
  SettingsProviderAccounts: createNativeStackScreen({
    screen: SettingsProviderAccountsRouteScreenLazy,
    linking: "settings/provider-accounts",
    options: settingsPage(),
  }),
  SettingsEnvironmentMaintenance: createNativeStackScreen({
    screen: SettingsEnvironmentMaintenanceRouteScreenLazy,
    linking: "settings/maintenance",
    options: settingsPage(),
  }),
  SettingsNotifications: createNativeStackScreen({
    screen: SettingsNotificationsRouteScreenLazy,
    linking: "settings/notifications",
    options: settingsPage(),
  }),
  SettingsThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreenLazy,
    linking: "settings/thread-preferences",
    options: settingsPage(),
  }),
  SettingsAbout: createNativeStackScreen({
    screen: SettingsAboutRouteScreenLazy,
    linking: "settings/about",
    options: settingsPage(),
  }),
  SettingsEnvironmentNew: createNativeStackScreen({
    screen: ConnectionsNewRouteScreenLazy,
    linking: "settings/environment-new",
    options: settingsPage(),
  }),
  SettingsArchive: createNativeStackScreen({
    screen: ArchivedThreadsRouteScreenLazy,
    linking: "settings/archive",
    options: settingsPage(),
  }),
  SettingsNavigation: createNativeStackScreen({
    screen: SettingsNavigationRouteScreenLazy,
    linking: "settings/navigation-tabs",
    options: settingsPage(),
  }),
  SettingsThreadRows: createNativeStackScreen({
    screen: SettingsThreadRowsRouteScreenLazy,
    linking: "settings/thread-rows",
    options: settingsPage(),
  }),
  SettingsAppearance: createNativeStackScreen({
    screen: SettingsAppearanceRouteScreenLazy,
    linking: "settings/appearance",
    options: settingsPage(),
  }),
  SettingsProjectGrouping: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreenLazy,
    linking: "settings/project-grouping",
    options: settingsPage(),
  }),
  SettingsOrganization: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreenLazy,
    linking: "settings/organization",
    options: settingsPage(),
  }),
  SettingsLanguage: createNativeStackScreen({
    screen: SettingsLanguageRouteScreenLazy,
    linking: "settings/language",
    options: settingsPage(),
  }),
  SettingsProjectOverview: createNativeStackScreen({
    screen: SettingsProjectOverviewRouteScreenLazy,
    linking: "settings/project",
    options: settingsPage(),
  }),
  SettingsKeyboard: createNativeStackScreen({
    screen: SettingsKeyboardRouteScreenLazy,
    linking: "settings/keyboard",
    options: settingsPage(),
  }),
  SettingsVoice: createNativeStackScreen({
    screen: SettingsVoiceRouteScreenLazy,
    linking: { path: "settings/voice", alias: ["settings/microphone"] },
    options: settingsPage(),
  }),
  SettingsVoiceModels: createNativeStackScreen({
    screen: SettingsVoiceModelsRouteScreenLazy,
    options: SEARCH_SHEET_ROUTE,
  }),
  SettingsFollowUp: createNativeStackScreen({
    screen: SettingsFollowUpRouteScreenLazy,
    linking: "settings/follow-ups",
    options: settingsPage(),
  }),
  SettingsScheduledTasks: createNativeStackScreen({
    screen: SettingsScheduledTasksRouteScreenLazy,
    linking: "settings/scheduled-tasks",
    options: {
      ...settingsPage(),
      headerTitleStyle: { fontSize: 16, fontWeight: "800" },
    },
  }),
  SettingsScheduledTaskNew: createNativeStackScreen({
    screen: SettingsScheduledTaskNewRouteScreenLazy,
    linking: "settings/scheduled-tasks/new",
    options: settingsPage(),
  }),
  SettingsScheduledTaskEdit: createNativeStackScreen({
    screen: SettingsScheduledTaskEditRouteScreenLazy,
    options: settingsPage(),
  }),
  SettingsScheduledTaskBranch: createNativeStackScreen({
    screen: ScheduledTaskBranchPickerRouteScreenLazy,
    options: settingsPage(),
  }),
  SettingsScheduledTaskThread: createNativeStackScreen({
    screen: ScheduledTaskThreadPickerRouteScreenLazy,
    options: settingsPage(),
  }),
  SettingsScheduledTaskModel: createNativeStackScreen({
    screen: ScheduledTaskModelPickerRouteScreenLazy,
    options: THREAD_SETTINGS_ROUTE,
  }),
  SettingsClientStorage: createNativeStackScreen({
    screen: SettingsClientStorageRouteScreenLazy,
    linking: "settings/client-storage",
    options: settingsPage(),
  }),
  SettingsDiagnostics: createNativeStackScreen({
    screen: SettingsDiagnosticsRouteScreenLazy,
    linking: "settings/diagnostics",
    options: settingsPage(),
  }),
  // These params snapshot the tap time, local filters, and freshly aggregated pools.
  // A linking path would round-trip them as URL query strings and preserve stale values.
  SettingsUsageAccount: createNativeStackScreen({
    screen: UsageLimitAccountScreenLazy,
    options: settingsPage(),
  }),
  SettingsOpenSourceLicenses: createNativeStackScreen({
    screen: SettingsOpenSourceLicensesRouteScreenLazy,
    linking: "settings/open-source-licenses",
    options: settingsPage(),
  }),
  SettingsOpenSourceLicense: createNativeStackScreen({
    screen: SettingsOpenSourceLicenseRouteScreenLazy,
    linking: "settings/open-source-licenses/:entryKey",
    options: settingsPage(),
  }),
  SettingsUsage: createNativeStackScreen({
    screen: UsageRouteScreenLazy,
    linking: "settings/usage",
    options: settingsPage(),
  }),
  SettingsAuth: createNativeStackScreen({
    screen: SettingsAuthRouteScreenLazy,
    linking: "settings/auth",
    options: { headerShown: false, presentation: "modal" },
  }),
  SettingsWaitlist: createNativeStackScreen({
    screen: SettingsAuthRouteScreenLazy,
    linking: "settings/waitlist",
    options: { headerShown: false, presentation: "modal" },
  }),
};

// iOS 26 header morphing requires one UINavigationBar; nested stacks make the whole screen slide.
const THREAD_LINKING_PREFIX = "threads/:environmentId/:threadId";

export function workspaceLocationFromState(state: NavigationState) {
  const routes = state.routes.filter((route) => !isWorkspaceOverlayRoute(route.name));
  const effectiveState =
    routes.length > 0 && routes.length !== state.routes.length
      ? ({ ...state, routes, index: routes.length - 1 } as NavigationState)
      : state;
  const path = getPathFromState(effectiveState, rootNavigationPathConfig);
  const route = effectiveState.routes[effectiveState.index];
  return {
    pathname: path.startsWith("/") ? path : `/${path}`,
    routeKey: route?.key,
    routeName: route?.name,
  };
}

export function rootPathnameFromState(state: NavigationState): string {
  const path = getPathFromState(state, rootNavigationPathConfig);
  return path.startsWith("/") ? path : `/${path}`;
}

function RootStackLayout(props: {
  readonly children: React.ReactNode;
  readonly state: NavigationState;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- emits a one-time perf probe mark when the root navigator mounts
  useEffect(() => {
    markPerfProbe("nav-mounted");
  }, []);

  const pathname = rootPathnameFromState(props.state);
  const workspaceLocation = workspaceLocationFromState(props.state);
  const settingsOpen = settingsOpenIn(
    props.state.routes
      .slice(0, props.state.index + 1)
      .filter((route) => !isWorkspaceOverlayRoute(route.name)),
  );
  // The flow follows the draft route even while a pushed Thread covers it, so
  // its state lives exactly as long as the route.
  const draftRoute = props.state.routes.findLast(isDraftThreadRoute);
  const draftRouteOnTop =
    draftRoute !== undefined &&
    props.state.routes.findLast((route) => route.name === "Thread") === draftRoute;
  const draftParams = (
    draftRoute?.params as { draft?: { draftId?: string | string[] } } | undefined
  )?.draft;
  const routeDraftId = Array.isArray(draftParams?.draftId)
    ? draftParams.draftId[0]
    : draftParams?.draftId;
  const hasNewTaskRoute =
    draftRoute !== undefined ||
    props.state.routes.some((route) => route.name.startsWith("NewTask"));

  return (
    <NewTaskFlowProvider
      enabled={hasNewTaskRoute}
      active={draftRouteOnTop}
      flowKey={draftRoute === undefined ? undefined : newTaskFlowKey(draftRoute)}
      routeDraftId={routeDraftId}
    >
      <HardwareKeyboardCommandProvider pathname={pathname}>
        <ShowcaseReadyMarker />
        <SettingsEnvironmentFilterProvider open={settingsOpen}>
          <WorkspaceConnectionStatusProvider>
            <AndroidWorkspaceTabsProvider state={props.state}>
              <AdaptiveWorkspaceLayout
                pathname={workspaceLocation.pathname}
                workspaceRouteKey={workspaceLocation.routeKey}
                workspaceRouteName={workspaceLocation.routeName}
              >
                {props.children}
                <HardwareKeyboardCommandOverlay />
              </AdaptiveWorkspaceLayout>
            </AndroidWorkspaceTabsProvider>
          </WorkspaceConnectionStatusProvider>
        </SettingsEnvironmentFilterProvider>
      </HardwareKeyboardCommandProvider>
    </NewTaskFlowProvider>
  );
}

function NotFoundScreen() {
  const navigation = useNavigation();
  const screenBgStyle = StyleSheet.flatten(useResolveClassNames("bg-screen"));
  const primaryBgStyle = StyleSheet.flatten(useResolveClassNames("bg-primary"));
  const returnHomeButtonStyle = StyleSheet.flatten([
    {
      borderRadius: 999,
      paddingHorizontal: 20,
      paddingVertical: 14,
    },
    primaryBgStyle,
  ]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        paddingHorizontal: 24,
        paddingVertical: 32,
      }}
      style={[{ flex: 1 }, screenBgStyle]}
    >
      <Text className="text-3xl font-t3-bold text-foreground" selectable>
        <T>Route not found</T>
      </Text>
      <Pressable
        style={returnHomeButtonStyle}
        onPress={() => navigation.dispatch(StackActions.replace("Home"))}
      >
        <Text className="text-base font-t3-bold text-primary-foreground">
          <T>Return home</T>
        </Text>
      </Pressable>
    </ScrollView>
  );
}

const RootStackConfig = createWorkspaceStackNavigator({
  initialRouteName: "Home",
  UNSTABLE_router: workspaceDetailRouter,
  // React Navigation calls layouts inline; compiled components would share the navigator's memo cache.
  layout: (props) => <RootStackLayout {...props} />,
  screenOptions: { headerShown: false },
  screens: {
    ...(__DEV__
      ? {
          ComponentCatalog: createNativeStackScreen({
            screen: ComponentCatalogScreenLazy,
            linking: "dev/components",
          }),
        }
      : {}),
    Home: createNativeStackScreen({
      screen: WorkspaceRootScreen,
      linking: "",
      listeners: ({ navigation }) => ({
        transitionStart: ({ data }) => recordHomeTransitionStart(data.closing),
        transitionEnd: ({ data }) => recordHomeTransitionEnd(data.closing, navigation.isFocused()),
        focus: recordHomeFocus,
      }),
      options: {
        ...pageRoute({ duoMinimize: "never", root: true }),
        contentStyle: { backgroundColor: "transparent" },
        ...compactBrandHeaderOptions,
      },
    }),
    PullRequest: createNativeStackScreen({
      screen: PullRequestRouteScreenLazy,
      linking: {
        path: "pull-requests/:environmentId/:projectId/:repository/:number",
        parse: { number: Number },
      },
      options: pageRoute({ duoMinimize: "never" }),
    }),
    PullRequestGuideStop: createNativeStackScreen({
      screen: PullRequestGuideStopScreenLazy,
      options: pageRoute(),
    }),
    PullRequestFile: createNativeStackScreen({
      screen: PullRequestFileRouteScreenLazy,
      options: pageRoute(),
    }),
    PullRequestFiles: createNativeStackScreen({
      screen: PullRequestFilesSheetLazy,
      options: sheetRoute({ detent: 0.6 }),
    }),
    PullRequestReviewers: createNativeStackScreen({
      screen: PullRequestReviewersScreenLazy,
      options: sheetRoute({ detent: 0.75, itemStyle: "editor", duoMinimize: "never" }),
    }),
    PullRequestLabels: createNativeStackScreen({
      screen: PullRequestLabelsScreenLazy,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestFilterSearch: createNativeStackScreen({
      screen: PullRequestFilterSearchScreenLazy,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestDiscussion: createNativeStackScreen({
      screen: PullRequestDiscussionScreenLazy,
      options: pageRoute(),
    }),
    PullRequestInlineComment: createNativeStackScreen({
      screen: PullRequestInlineCommentScreenLazy,
      options: sheetRoute({ detent: 0.75, android: "fullScreen" }),
    }),
    PullRequestReview: createNativeStackScreen({
      screen: PullRequestReviewSheetLazy,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    PullRequestEdit: createNativeStackScreen({
      screen: PullRequestEditScreenLazy,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    Issue: createNativeStackScreen({
      screen: IssueRouteScreenLazy,
      linking: "issues/:environmentId/:projectId/:tracker/:scope/:issueKey",
      options: pageRoute({ duoMinimize: "never" }),
    }),
    IssueEdit: createNativeStackScreen({
      screen: IssueEditScreenLazy,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    IssueLabels: createNativeStackScreen({
      screen: IssueLabelsScreenLazy,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueAssignees: createNativeStackScreen({
      screen: IssueAssigneesScreenLazy,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueFilterSearch: createNativeStackScreen({
      screen: IssueFilterSearchScreenLazy,
      options: SEARCH_SHEET_ROUTE,
    }),
    Thread: createNativeStackScreen({
      screen: ThreadRouteScreenLazy,
      linking: { path: "threads/:environmentId?/:threadId?", alias: ["new/draft"] },
      options: pageRoute({ duoMinimize: "onScrollUp" }),
    }),
    NewTaskProject: createNativeStackScreen({
      screen: NewTaskRouteScreenLazy,
      linking: { path: "new", alias: ["new/project"] },
      options: pageRoute(),
    }),
    NewTaskEnvironment: createNativeStackScreen({
      linking: "new/draft/environment",
      screen: NewTaskEnvironmentPickerRouteScreenLazy,
      options: pageRoute(),
    }),
    NewTaskBranch: createNativeStackScreen({
      linking: "new/draft/branch",
      screen: NewTaskBranchPickerRouteScreenLazy,
      options: pageRoute(),
    }),
    NewTaskRepositories: createNativeStackScreen({
      linking: "new/draft/repositories",
      screen: NewTaskRepositoriesPickerRouteScreenLazy,
      options: pageRoute(),
    }),
    AddProject: createNativeStackScreen({
      linking: "new/add-project",
      screen: AddProjectSourceRouteLazy,
      options: pageRoute(),
    }),
    AddProjectRepository: createNativeStackScreen({
      linking: "new/add-project/repository",
      screen: AddProjectRepositoryRouteLazy,
      options: pageRoute(),
    }),
    AddProjectDestination: createNativeStackScreen({
      linking: "new/add-project/destination",
      screen: AddProjectDestinationRouteLazy,
      options: pageRoute(),
    }),
    AddProjectLocal: createNativeStackScreen({
      linking: "new/add-project/local",
      screen: AddProjectLocalRouteLazy,
      options: pageRoute(),
    }),
    AddProjectNew: createNativeStackScreen({
      linking: "new/add-project/new",
      screen: AddProjectNewRouteLazy,
      options: pageRoute(),
    }),
    NewTaskFiles: createNativeStackScreen({
      linking: "new/draft/files",
      screen: ThreadFilesTreeScreenLazy,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskFile: createNativeStackScreen({
      linking: `new/draft/files/${FILE_PATH_LINK_PARAM}`,
      screen: ThreadFileScreenLazy,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskAttachment: createNativeStackScreen({
      screen: AttachmentFileScreenLazy,
      linking: "new/draft/attachments/:attachmentId",
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskThreadSettings: createNativeStackScreen({
      screen: NewTaskThreadSettingsRouteScreenLazy,
      linking: "new/draft/settings",
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadTerminal: createNativeStackScreen({
      screen: ThreadTerminalRouteScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/terminal`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadInspectorFullscreen: createNativeStackScreen({
      screen: FullscreenThreadRouteScreenLazy,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadDevicePreview: createNativeStackScreen({
      screen: DevicePreviewRouteScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/devices`,
      options: immersiveRoute({ hideSystemBars: true }),
    }),
    ThreadBrowserPreview: createNativeStackScreen({
      screen: BrowserPreviewRouteScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/browser`,
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadLocalPreview: createNativeStackScreen({
      screen: LocalPreviewRouteScreenLazy,
      linking: "environments/:environmentId/local-preview",
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadReview: createNativeStackScreen({
      screen: ReviewSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/review`,
      options: pageRoute(),
    }),
    ThreadReviewComment: createNativeStackScreen({
      screen: ReviewCommentComposerSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/review-comment`,
      options: sheetRoute({ detent: 0.55, android: "fullScreen" }),
    }),
    ThreadFiles: createNativeStackScreen({
      screen: ThreadFilesTreeScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/files`,
      options: pageRoute(),
    }),
    ThreadFile: createNativeStackScreen({
      screen: ThreadFileScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/files/${FILE_PATH_LINK_PARAM}`,
      options: pageRoute(),
    }),
    ThreadMcpApp: createNativeStackScreen({
      screen: McpAppFullscreenScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/apps/:itemId`,
      options: { ...modalRoute({ header: "solid" }), gestureEnabled: false },
    }),
    ThreadAttachment: createNativeStackScreen({
      screen: AttachmentFileScreenLazy,
      linking: `${THREAD_LINKING_PREFIX}/attachments/:attachmentId`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadSettingsSheet: createNativeStackScreen({
      screen: ExistingThreadSettingsRouteScreenLazy,
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadQueue: createNativeStackScreen({
      screen: ThreadQueueSheetLazy,
      options: sheetRoute({ detent: 0.65, androidMaxDetent: 0.95 }),
    }),
    WorkflowRun: createNativeStackScreen({
      screen: WorkflowRunRouteScreenLazy,
      linking: { path: "workflows/:environmentId/:runId" },
      options: pageRoute(),
    }),
    WorkflowStep: createNativeStackScreen({
      screen: WorkflowStepSheetLazy,
      options: sheetRoute({ detent: 0.6, androidMaxDetent: 0.95 }),
    }),
    ThreadBackgroundWork: createNativeStackScreen({
      screen: ThreadBackgroundWorkSheetLazy,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    ThreadAgents: createNativeStackScreen({
      screen: ThreadAgentsSheetLazy,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    LinkedThread: createNativeStackScreen({
      screen: LinkedThreadSheetLazy,
      options: sheetRoute({ detent: 0.9, android: "fullScreen" }),
    }),
    // Maximized from the inspector, like ThreadInspectorFullscreen.
    LinkedThreadFullscreen: createNativeStackScreen({
      screen: LinkedThreadSheetLazy,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadGuestShare: createNativeStackScreen({
      screen: ThreadGuestShareSheetLazy,
      options: sheetRoute({ detent: 0.5 }),
    }),
    ThreadWorkspaceFolder: createNativeStackScreen({
      screen: ThreadWorkspaceFolderRouteLazy,
      options: pageRoute(),
    }),
    ThreadWorkspace: createNativeStackScreen({
      screen: ThreadWorkspaceSheetLazy,
      options: sheetRoute({ detent: 0.62, androidMaxDetent: 0.9 }),
    }),
    ThreadHandoff: createNativeStackScreen({
      screen: ThreadHandoffSheetLazy,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    GitOverview: createNativeStackScreen({
      screen: GitOverviewSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/git`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    ThreadPullRequests: createNativeStackScreen({
      screen: ThreadPullRequestsSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/pull-requests`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    GitCommit: createNativeStackScreen({
      screen: GitCommitSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/git/commit`,
      options: sheetRoute({ detent: 0.8, androidFit: true }),
    }),
    GitBranches: createNativeStackScreen({
      screen: GitBranchesSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/git/branches`,
      options: sheetRoute({ detent: 0.55, androidFit: true }),
    }),
    GitConfirm: createNativeStackScreen({
      screen: GitConfirmSheetLazy,
      linking: `${THREAD_LINKING_PREFIX}/git-confirm`,
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, androidFit: true }),
    }),
    ...SETTINGS_SCREENS,
    SettingsLegal: createNativeStackScreen({
      screen: SettingsLegalRouteScreenLazy,
      linking: "settings/legal",
      options: modalRoute({ header: "solid" }),
    }),
    ConnectOnboarding: createNativeStackScreen({
      screen: ConnectOnboardingRouteScreenLazy,
      linking: "connect-onboarding",
      options: sheetRoute({
        header: "solid",
        detent: 0.6,
        androidMaxDetent: 0.95,
      }),
    }),
    Connections: createNativeStackScreen({
      screen: ConnectionsRouteScreenLazy,
      linking: "connections",
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, android: "card" }),
    }),
    ConnectionsNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreenLazy,
      linking: "connections/new",
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7 }),
    }),
    NotFound: createNativeStackScreen({
      screen: NotFoundScreen,
      linking: "*",
    }),
  },
});

function GuardedScreenLayout(props: {
  readonly children: ReactNode;
  readonly route: { readonly name: string; readonly params?: object | undefined };
}) {
  return (
    <RenderErrorBoundary
      resetKeys={[props.route.params]}
      renderFallback={(fallback) => (
        <ScreenRenderFallback {...fallback} routeName={props.route.name} />
      )}
    >
      {props.children}
    </RenderErrorBoundary>
  );
}

function ScreenRenderFallback(props: RenderFailureProps & { readonly routeName: string }) {
  const navigation = useNavigation();
  const gt = useGT();
  const exit = navigation.canGoBack()
    ? { label: gt`Go back`, onPress: () => navigation.goBack() }
    : props.routeName === "Home"
      ? // Home itself failed, and the Settings list renders inside it; open a Settings page.
        {
          label: gt`Open settings`,
          onPress: () => openSettings(navigation, DEFAULT_SETTINGS_PAGE),
        }
      : {
          label: gt`Return home`,
          onPress: () => navigation.dispatch(StackActions.replace("Home")),
        };

  return <RenderFailureView {...props} exit={exit} />;
}

registerPresentedRoutes(
  Object.entries(RootStackConfig.config.screens ?? {}).flatMap(([name, screen]) => {
    const options = (screen as { readonly options?: unknown }).options;
    return options && typeof options === "object" && isPresentedRoute(options) ? [name] : [];
  }),
);

export const RootStack = RootStackConfig.with(function AdaptiveRootStack({ Navigator }) {
  const { width, height } = useWindowDimensions();
  const nativeMetrics = useNativeLayoutMetrics();
  const usesSplitView = deriveLayout({ width, height, nativeMetrics }).usesSplitView;
  const resolve = useMessages();

  /* oxlint-disable react/no-unstable-nested-components -- React Navigation invokes screenLayout as a render callback. */
  return (
    <Navigator
      screenLayout={(props) => <GuardedScreenLayout {...props} />}
      screenOptions={({ route, navigation, theme }) => {
        const title =
          route.name === "Home"
            ? getCompactBrandHeaderOptions(undefined, resolve).title
            : ROUTE_TITLES[route.name] === undefined
              ? undefined
              : resolve(ROUTE_TITLES[route.name]);
        return {
          ...(title === undefined ? {} : { title }),
          // In release builds react-native-screens decides the iOS status bar style, and its
          // "auto" style can follow the phone's appearance instead of the app's theme.
          ...(Platform.OS === "ios" ? { statusBarStyle: theme.dark ? "light" : "dark" } : {}),
          ...(Platform.OS === "android"
            ? {
                animation: androidWorkspaceDestinationAnimation(
                  route,
                  navigation.getState().routes,
                  usesSplitView,
                ),
              }
            : {}),
        };
      }}
    />
  );

  /* oxlint-enable react/no-unstable-nested-components */
});

type RootStackType = typeof RootStack;

// Computed once and shared by Stack helpers and App's NavigationContainer.
export const rootNavigationPathConfig = {
  initialRouteName: "Home",
  screens: createPathConfigForStaticNavigation(RootStack, { initialRouteName: "Home" }) ?? {},
} as const;

declare module "@react-navigation/native" {
  interface RootNavigator extends RootStackType {}
}
