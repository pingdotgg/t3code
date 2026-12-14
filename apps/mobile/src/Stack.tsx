import { isDraftThreadRoute } from "./features/threads/thread-route-state";
import { createWorkspaceStackNavigator } from "./features/layout/createWorkspaceStackNavigator";
import {
  createPathConfigForStaticNavigation,
  getPathFromState,
  NavigationState,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import { createNativeStackScreen } from "@react-navigation/native-stack";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { createElement, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "./components/ui/AppText";
import { androidWorkspaceDestinationAnimation } from "./lib/android-workspace-navigation";
import { FILE_PATH_LINK_PARAM } from "./lib/appLinking";
import { getCompactBrandHeaderOptions } from "./features/layout/workspace/brand-header-options";
import { WorkspaceConnectionStatusProvider } from "./features/home/WorkspaceConnectionTitle";
import { WorkspaceRootScreen } from "./features/layout/workspace/WorkspaceRootScreen";
import {
  recordHomeFocus,
  recordHomeTransitionEnd,
  recordHomeTransitionStart,
} from "./features/home/home-route-visibility";
import { AndroidWorkspaceTabsProvider } from "./features/layout/workspace/AndroidWorkspaceTabsProvider";
import {
  RenderErrorBoundary,
  RenderFailureView,
  type RenderFailureProps,
} from "./components/RenderErrorBoundary";
import { AdaptiveWorkspaceLayout } from "./features/layout/AdaptiveWorkspaceLayout";
import {
  HardwareKeyboardCommandOverlay,
  HardwareKeyboardCommandProvider,
} from "./features/keyboard/HardwareKeyboardCommandProvider";
import { NewTaskFlowProvider } from "./features/threads/new-task-flow-provider";
import { newTaskFlowKey } from "./features/threads/new-task-flow-state";
import { SettingsEnvironmentFilterProvider } from "./features/settings/settings-environment-filter";
import { openSettings, settingsOpenIn } from "./features/settings/settings-navigation";
import { DEFAULT_SETTINGS_PAGE } from "./features/layout/workspace/workspace-tab-navigation";
import {
  isWorkspaceOverlayRoute,
  registerPresentedRoutes,
} from "./features/layout/workspace-overlay-routes";
import { ShowcaseReadyMarker } from "./features/showcase/ShowcaseCaptureCoordinator";
import { immersiveRoute, modalRoute, pageRoute, sheetRoute } from "./features/layout/route-options";
import { deriveLayout } from "./lib/layout";
import { useNativeLayoutMetrics } from "./native/native-layout-metrics";
import { isPresentedRoute } from "./native/workspace-stack-projection";
import { workspaceDetailRouter } from "./features/layout/workspace/workspace-detail-selection";

// Route modules evaluate on first render instead of at launch, keeping them off the cold-start path.
// The wrapper keeps each screen's type so static navigation still infers its params.
// __DEV__ re-requires every render so Fast Refresh sees updated exports.
function lazyScreen<T extends ComponentType<never>>(load: () => T): T {
  const loadScreen = load as unknown as () => ComponentType<object>;
  let resolved: ComponentType<object> | undefined;
  function LazyScreen(props: object) {
    return createElement(__DEV__ ? loadScreen() : (resolved ??= loadScreen()), props);
  }
  return LazyScreen as unknown as T;
}

const ArchivedThreadsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/archive/ArchivedThreadsRouteScreen") as typeof import("./features/archive/ArchivedThreadsRouteScreen")
    ).ArchivedThreadsRouteScreen,
);
const BrowserPreviewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/browser/BrowserPreviewRouteScreen") as typeof import("./features/browser/BrowserPreviewRouteScreen")
    ).BrowserPreviewRouteScreen,
);
const LocalPreviewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/browser/LocalPreviewRouteScreen") as typeof import("./features/browser/LocalPreviewRouteScreen")
    ).LocalPreviewRouteScreen,
);
const ConnectOnboardingRouteScreen = lazyScreen(
  () =>
    (
      require("./features/cloud/ConnectOnboardingRouteScreen") as typeof import("./features/cloud/ConnectOnboardingRouteScreen")
    ).ConnectOnboardingRouteScreen,
);
const ConnectionsNewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/connection/ConnectionsNewRouteScreen") as typeof import("./features/connection/ConnectionsNewRouteScreen")
    ).ConnectionsNewRouteScreen,
);
const ConnectionsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/connection/ConnectionsRouteScreen") as typeof import("./features/connection/ConnectionsRouteScreen")
    ).ConnectionsRouteScreen,
);
const WelcomeRouteScreen = lazyScreen(
  () =>
    (
      require("./features/connection/WelcomeRouteScreen") as typeof import("./features/connection/WelcomeRouteScreen")
    ).WelcomeRouteScreen,
);
const ComponentCatalogScreen = lazyScreen(
  () =>
    (
      require("./features/development/ComponentCatalogScreen") as typeof import("./features/development/ComponentCatalogScreen")
    ).ComponentCatalogScreen,
);
const DevicePreviewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/devices/DevicePreviewRouteScreen") as typeof import("./features/devices/DevicePreviewRouteScreen")
    ).DevicePreviewRouteScreen,
);
const SettingsDiagnosticsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/diagnostics/SettingsDiagnosticsRouteScreen") as typeof import("./features/diagnostics/SettingsDiagnosticsRouteScreen")
    ).SettingsDiagnosticsRouteScreen,
);
const AttachmentFileScreen = lazyScreen(
  () =>
    (
      require("./features/files/AttachmentFileScreen") as typeof import("./features/files/AttachmentFileScreen")
    ).AttachmentFileScreen,
);
const ThreadFileScreen = lazyScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFileScreen,
);
const ThreadFilesTreeScreen = lazyScreen(
  () =>
    (
      require("./features/files/ThreadFilesRouteScreen") as typeof import("./features/files/ThreadFilesRouteScreen")
    ).ThreadFilesTreeScreen,
);
const IssueAssigneesScreen = lazyScreen(
  () =>
    (
      require("./features/issues/IssueAssigneesScreen") as typeof import("./features/issues/IssueAssigneesScreen")
    ).IssueAssigneesScreen,
);
const IssueEditScreen = lazyScreen(
  () =>
    (
      require("./features/issues/IssueEditScreen") as typeof import("./features/issues/IssueEditScreen")
    ).IssueEditScreen,
);
const IssueFilterSearchScreen = lazyScreen(
  () =>
    (
      require("./features/issues/IssueFilterSearchScreen") as typeof import("./features/issues/IssueFilterSearchScreen")
    ).IssueFilterSearchScreen,
);
const IssueLabelsScreen = lazyScreen(
  () =>
    (
      require("./features/issues/IssueLabelsScreen") as typeof import("./features/issues/IssueLabelsScreen")
    ).IssueLabelsScreen,
);
const IssueRouteScreen = lazyScreen(
  () =>
    (
      require("./features/issues/IssueRouteScreen") as typeof import("./features/issues/IssueRouteScreen")
    ).IssueRouteScreen,
);
const AddProjectDestinationRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectDestinationRoute") as typeof import("./features/projects/AddProjectDestinationRoute")
    ).AddProjectDestinationRoute,
);
const AddProjectLocalRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectLocalRoute") as typeof import("./features/projects/AddProjectLocalRoute")
    ).AddProjectLocalRoute,
);
const ThreadWorkspaceFolderRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectLocalRoute") as typeof import("./features/projects/AddProjectLocalRoute")
    ).ThreadWorkspaceFolderRoute,
);
const AddProjectNewRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectNewRoute") as typeof import("./features/projects/AddProjectNewRoute")
    ).AddProjectNewRoute,
);
const AddProjectRepositoryRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectRepositoryRoute") as typeof import("./features/projects/AddProjectRepositoryRoute")
    ).AddProjectRepositoryRoute,
);
const AddProjectSourceRoute = lazyScreen(
  () =>
    (
      require("./features/projects/AddProjectSourceRoute") as typeof import("./features/projects/AddProjectSourceRoute")
    ).AddProjectSourceRoute,
);
const PullRequestGuideStopScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/guide/PullRequestGuideScreen") as typeof import("./features/pull-requests/guide/PullRequestGuideScreen")
    ).PullRequestGuideStopScreen,
);
const PullRequestDiscussionScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestDiscussionScreen") as typeof import("./features/pull-requests/PullRequestDiscussionScreen")
    ).PullRequestDiscussionScreen,
);
const PullRequestEditScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestEditScreen") as typeof import("./features/pull-requests/PullRequestEditScreen")
    ).PullRequestEditScreen,
);
const PullRequestFilesSheet = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestFiles") as typeof import("./features/pull-requests/PullRequestFiles")
    ).PullRequestFilesSheet,
);
const PullRequestFilterSearchScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestFilterSearchScreen") as typeof import("./features/pull-requests/PullRequestFilterSearchScreen")
    ).PullRequestFilterSearchScreen,
);
const PullRequestInlineCommentScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestInlineCommentScreen") as typeof import("./features/pull-requests/PullRequestInlineCommentScreen")
    ).PullRequestInlineCommentScreen,
);
const PullRequestLabelsScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestLabelsScreen") as typeof import("./features/pull-requests/PullRequestLabelsScreen")
    ).PullRequestLabelsScreen,
);
const PullRequestReviewersScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewersScreen") as typeof import("./features/pull-requests/PullRequestReviewersScreen")
    ).PullRequestReviewersScreen,
);
const PullRequestReviewSheet = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestReviewSheet") as typeof import("./features/pull-requests/PullRequestReviewSheet")
    ).PullRequestReviewSheet,
);
const PullRequestFileRouteScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestFileRouteScreen,
);
const PullRequestRouteScreen = lazyScreen(
  () =>
    (
      require("./features/pull-requests/PullRequestRouteScreen") as typeof import("./features/pull-requests/PullRequestRouteScreen")
    ).PullRequestRouteScreen,
);
const ReviewCommentComposerSheet = lazyScreen(
  () =>
    (
      require("./features/review/ReviewCommentComposerSheet") as typeof import("./features/review/ReviewCommentComposerSheet")
    ).ReviewCommentComposerSheet,
);
const ReviewSheet = lazyScreen(
  () =>
    (require("./features/review/ReviewSheet") as typeof import("./features/review/ReviewSheet"))
      .ReviewSheet,
);
const ScheduledTaskBranchPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskBranchPickerRouteScreen,
);
const ScheduledTaskModelPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskModelPickerRouteScreen,
);
const ScheduledTaskThreadPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/ScheduledTaskPickerScreens") as typeof import("./features/settings/ScheduledTaskPickerScreens")
    ).ScheduledTaskThreadPickerRouteScreen,
);
const SettingsAboutRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAboutRouteScreen") as typeof import("./features/settings/SettingsAboutRouteScreen")
    ).SettingsAboutRouteScreen,
);
const SettingsAppearanceRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAppearanceRouteScreen") as typeof import("./features/settings/SettingsAppearanceRouteScreen")
    ).SettingsAppearanceRouteScreen,
);
const SettingsAuthRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsAuthRouteScreen") as typeof import("./features/settings/SettingsAuthRouteScreen")
    ).SettingsAuthRouteScreen,
);
const SettingsClientStorageRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsClientStorageRouteScreen") as typeof import("./features/settings/SettingsClientStorageRouteScreen")
    ).SettingsClientStorageRouteScreen,
);
const SettingsEnvironmentDetailRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentDetailRouteScreen") as typeof import("./features/settings/SettingsEnvironmentDetailRouteScreen")
    ).SettingsEnvironmentDetailRouteScreen,
);
const SettingsEnvironmentsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsEnvironmentsRouteScreen") as typeof import("./features/settings/SettingsEnvironmentsRouteScreen")
    ).SettingsEnvironmentsRouteScreen,
);
const SettingsFollowUpRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsFollowUpRouteScreen") as typeof import("./features/settings/SettingsFollowUpRouteScreen")
    ).SettingsFollowUpRouteScreen,
);
const SettingsKeyboardRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsKeyboardRouteScreen") as typeof import("./features/settings/SettingsKeyboardRouteScreen")
    ).SettingsKeyboardRouteScreen,
);
const SettingsLanguageRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsLanguageRouteScreen") as typeof import("./features/settings/SettingsLanguageRouteScreen")
    ).SettingsLanguageRouteScreen,
);
const SettingsLegalRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsLegalRouteScreen") as typeof import("./features/settings/SettingsLegalRouteScreen")
    ).SettingsLegalRouteScreen,
);
const SettingsNavigationRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsNavigationRouteScreen") as typeof import("./features/settings/SettingsNavigationRouteScreen")
    ).SettingsNavigationRouteScreen,
);
const SettingsNotificationsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsNotificationsRouteScreen") as typeof import("./features/settings/SettingsNotificationsRouteScreen")
    ).SettingsNotificationsRouteScreen,
);
const SettingsOpenSourceLicenseRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicenseRouteScreen,
);
const SettingsOpenSourceLicensesRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsOpenSourceLicensesRouteScreen") as typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen")
    ).SettingsOpenSourceLicensesRouteScreen,
);
const SettingsProjectGroupingRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProjectGroupingRouteScreen") as typeof import("./features/settings/SettingsProjectGroupingRouteScreen")
    ).SettingsProjectGroupingRouteScreen,
);
const SettingsProjectOverviewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProjectOverviewRouteScreen") as typeof import("./features/settings/SettingsProjectOverviewRouteScreen")
    ).SettingsProjectOverviewRouteScreen,
);
const SettingsProviderAccountsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsProviderAccountsRouteScreen") as typeof import("./features/settings/SettingsProviderAccountsRouteScreen")
    ).SettingsProviderAccountsRouteScreen,
);
const SettingsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsRouteScreen") as typeof import("./features/settings/SettingsRouteScreen")
    ).SettingsRouteScreen,
);
const SettingsScheduledTaskEditRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskEditRouteScreen,
);
const SettingsScheduledTaskNewRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTaskNewRouteScreen,
);
const SettingsScheduledTasksRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsScheduledTasksRouteScreen") as typeof import("./features/settings/SettingsScheduledTasksRouteScreen")
    ).SettingsScheduledTasksRouteScreen,
);
const SettingsEnvironmentMaintenanceRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentMaintenanceRouteScreen,
);
const SettingsEnvironmentSourceControlRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsEnvironmentSourceControlRouteScreen,
);
const SettingsThreadsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsThreadsRouteScreen,
);
const SettingsWorktreesRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsServerControlsRouteScreen") as typeof import("./features/settings/SettingsServerControlsRouteScreen")
    ).SettingsWorktreesRouteScreen,
);
const SettingsIssueTrackerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsSourceControlDetailRouteScreens") as typeof import("./features/settings/SettingsSourceControlDetailRouteScreens")
    ).SettingsIssueTrackerRouteScreen,
);
const SettingsSourceControlProviderRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsSourceControlDetailRouteScreens") as typeof import("./features/settings/SettingsSourceControlDetailRouteScreens")
    ).SettingsSourceControlProviderRouteScreen,
);
const SettingsThreadRowsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsThreadRowsRouteScreen") as typeof import("./features/settings/SettingsThreadRowsRouteScreen")
    ).SettingsThreadRowsRouteScreen,
);
const SettingsVoiceModelsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsVoiceModelsRouteScreen") as typeof import("./features/settings/SettingsVoiceModelsRouteScreen")
    ).SettingsVoiceModelsRouteScreen,
);
const SettingsVoiceRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsVoiceRouteScreen") as typeof import("./features/settings/SettingsVoiceRouteScreen")
    ).SettingsVoiceRouteScreen,
);
const SettingsVoiceAdvancedRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/SettingsVoiceRouteScreen") as typeof import("./features/settings/SettingsVoiceRouteScreen")
    ).SettingsVoiceAdvancedRouteScreen,
);
const SettingsLabsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/settings/ThreadSettingsSections") as typeof import("./features/settings/ThreadSettingsSections")
    ).SettingsLabsRouteScreen,
);
const ThreadTerminalRouteScreen = lazyScreen(
  () =>
    (
      require("./features/terminal/ThreadTerminalRouteScreen") as typeof import("./features/terminal/ThreadTerminalRouteScreen")
    ).ThreadTerminalRouteScreen,
);
const GitBranchesSheet = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitBranchesSheet") as typeof import("./features/threads/git/GitBranchesSheet")
    ).GitBranchesSheet,
);
const GitCommitSheet = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitCommitSheet") as typeof import("./features/threads/git/GitCommitSheet")
    ).GitCommitSheet,
);
const GitConfirmSheet = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitConfirmSheet") as typeof import("./features/threads/git/GitConfirmSheet")
    ).GitConfirmSheet,
);
const GitOverviewSheet = lazyScreen(
  () =>
    (
      require("./features/threads/git/GitOverviewSheet") as typeof import("./features/threads/git/GitOverviewSheet")
    ).GitOverviewSheet,
);
const LinkedThreadSheet = lazyScreen(
  () =>
    (
      require("./features/threads/LinkedThreadSheet") as typeof import("./features/threads/LinkedThreadSheet")
    ).LinkedThreadSheet,
);
const McpAppFullscreenScreen = lazyScreen(
  () =>
    (
      require("./features/threads/McpAppFullscreenScreen") as typeof import("./features/threads/McpAppFullscreenScreen")
    ).McpAppFullscreenScreen,
);
const NewTaskBranchPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskBranchPickerRouteScreen,
);
const NewTaskEnvironmentPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskEnvironmentPickerRouteScreen,
);
const NewTaskRepositoriesPickerRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskContextPickerScreens") as typeof import("./features/threads/NewTaskContextPickerScreens")
    ).NewTaskRepositoriesPickerRouteScreen,
);
const NewTaskRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/NewTaskRouteScreen") as typeof import("./features/threads/NewTaskRouteScreen")
    ).NewTaskRouteScreen,
);
const ThreadAgentsSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadAgentsSheet") as typeof import("./features/threads/ThreadAgentsSheet")
    ).ThreadAgentsSheet,
);
const ThreadBackgroundWorkSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadBackgroundWorkSheet") as typeof import("./features/threads/ThreadBackgroundWorkSheet")
    ).ThreadBackgroundWorkSheet,
);
const ThreadGuestShareSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadGuestShareSheet") as typeof import("./features/threads/ThreadGuestShareSheet")
    ).ThreadGuestShareSheet,
);
const ThreadHandoffSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadHandoffSheet") as typeof import("./features/threads/ThreadHandoffSheet")
    ).ThreadHandoffSheet,
);
const ThreadPullRequestsSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadPullRequestsSheet") as typeof import("./features/threads/ThreadPullRequestsSheet")
    ).ThreadPullRequestsSheet,
);
const ThreadQueueSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadQueueControl") as typeof import("./features/threads/ThreadQueueControl")
    ).ThreadQueueSheet,
);
const FullscreenThreadRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadRouteScreen") as typeof import("./features/threads/ThreadRouteScreen")
    ).FullscreenThreadRouteScreen,
);
const ThreadRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadRouteScreen") as typeof import("./features/threads/ThreadRouteScreen")
    ).ThreadRouteScreen,
);
const ExistingThreadSettingsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).ExistingThreadSettingsRouteScreen,
);
const NewTaskThreadSettingsRouteScreen = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadSettingsSheet") as typeof import("./features/threads/ThreadSettingsSheet")
    ).NewTaskThreadSettingsRouteScreen,
);
const ThreadWorkspaceSheet = lazyScreen(
  () =>
    (
      require("./features/threads/ThreadWorkspaceSheet") as typeof import("./features/threads/ThreadWorkspaceSheet")
    ).ThreadWorkspaceSheet,
);
const UsageLimitAccountScreen = lazyScreen(
  () =>
    (
      require("./features/usage/UsageLimitsPooled") as typeof import("./features/usage/UsageLimitsPooled")
    ).UsageLimitAccountScreen,
);
const UsageRouteScreen = lazyScreen(
  () =>
    (
      require("./features/usage/UsageRouteScreen") as typeof import("./features/usage/UsageRouteScreen")
    ).UsageRouteScreen,
);
const WorkflowRunRouteScreen = lazyScreen(
  () =>
    (
      require("./features/workflows/WorkflowRunRouteScreen") as typeof import("./features/workflows/WorkflowRunRouteScreen")
    ).WorkflowRunRouteScreen,
);
const WorkflowStepSheet = lazyScreen(
  () =>
    (
      require("./features/workflows/WorkflowStepSheet") as typeof import("./features/workflows/WorkflowStepSheet")
    ).WorkflowStepSheet,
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
  SettingsVoiceAdvanced: msg("Advanced"),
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

// Native stack takes a fraction of the safe height. Nitro keeps at least 620pt for the list and options.
function modelPickerDetent() {
  if (Platform.OS !== "ios" || Platform.isPad || !initialWindowMetrics) return 0.8;
  const { frame, insets } = initialWindowMetrics;
  const height = frame.height - insets.top - insets.bottom;
  return height <= 620 ? "full" : Math.max(0.8, 620 / height);
}

const THREAD_SETTINGS_ROUTE = {
  ...sheetRoute({ detent: modelPickerDetent(), header: "none", android: "card", spansRail: true }),
  sheetExpandsWhenScrolledToEdge: false,
};

// Search sheets push on Android like the branch picker; a formSheet there leaves the list's
// header peeking above it once the keyboard opens.
const SEARCH_SHEET_ROUTE = sheetRoute({ detent: 0.75, android: "card", itemStyle: "editor" });

const SETTINGS_SCREENS = {
  Settings: createNativeStackScreen({
    screen: SettingsRouteScreen,
    linking: "settings",
    options: {
      ...pageRoute({ itemStyle: "standard", root: true }),
      ...(Platform.OS === "android" ? { animation: "none" as const } : {}),
    },
  }),
  SettingsEnvironments: createNativeStackScreen({
    screen: SettingsEnvironmentsRouteScreen,
    linking: "settings/environments",
    options: settingsPage(),
  }),
  SettingsEnvironmentDetail: createNativeStackScreen({
    screen: SettingsEnvironmentDetailRouteScreen,
    linking: "settings/environments/:environmentId",
    options: settingsPage(),
  }),
  // Old links to New threads and Agent behavior open Threads, which absorbed them.
  SettingsEnvironmentNewThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/new-threads",
    options: settingsPage(),
  }),
  SettingsEnvironmentSourceControl: createNativeStackScreen({
    screen: SettingsEnvironmentSourceControlRouteScreen,
    linking: "settings/source-control",
    options: settingsPage(),
  }),
  SettingsSourceControlProvider: createNativeStackScreen({
    screen: SettingsSourceControlProviderRouteScreen,
    options: settingsPage(),
  }),
  SettingsIssueTracker: createNativeStackScreen({
    screen: SettingsIssueTrackerRouteScreen,
    options: settingsPage(),
  }),
  SettingsEnvironmentAgentBehavior: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/agent-behavior",
    options: settingsPage(),
  }),
  SettingsWorktrees: createNativeStackScreen({
    screen: SettingsWorktreesRouteScreen,
    linking: "settings/worktrees",
    options: settingsPage(),
  }),
  SettingsLabs: createNativeStackScreen({
    screen: SettingsLabsRouteScreen,
    linking: "settings/labs",
    options: settingsPage(),
  }),
  SettingsProviderAccounts: createNativeStackScreen({
    screen: SettingsProviderAccountsRouteScreen,
    linking: "settings/provider-accounts",
    options: settingsPage(),
  }),
  SettingsEnvironmentMaintenance: createNativeStackScreen({
    screen: SettingsEnvironmentMaintenanceRouteScreen,
    linking: "settings/maintenance",
    options: settingsPage(),
  }),
  SettingsNotifications: createNativeStackScreen({
    screen: SettingsNotificationsRouteScreen,
    linking: "settings/notifications",
    options: settingsPage(),
  }),
  SettingsThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/thread-preferences",
    options: settingsPage(),
  }),
  SettingsAbout: createNativeStackScreen({
    screen: SettingsAboutRouteScreen,
    linking: "settings/about",
    options: settingsPage(),
  }),
  SettingsEnvironmentNew: createNativeStackScreen({
    screen: ConnectionsNewRouteScreen,
    linking: "settings/environment-new",
    options: settingsPage(),
  }),
  SettingsArchive: createNativeStackScreen({
    screen: ArchivedThreadsRouteScreen,
    linking: "settings/archive",
    options: settingsPage(),
  }),
  SettingsNavigation: createNativeStackScreen({
    screen: SettingsNavigationRouteScreen,
    linking: "settings/navigation-tabs",
    options: settingsPage(),
  }),
  SettingsThreadRows: createNativeStackScreen({
    screen: SettingsThreadRowsRouteScreen,
    linking: "settings/thread-rows",
    options: settingsPage(),
  }),
  SettingsAppearance: createNativeStackScreen({
    screen: SettingsAppearanceRouteScreen,
    linking: "settings/appearance",
    options: settingsPage(),
  }),
  SettingsProjectGrouping: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreen,
    linking: "settings/project-grouping",
    options: settingsPage(),
  }),
  SettingsOrganization: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreen,
    linking: "settings/organization",
    options: settingsPage(),
  }),
  SettingsLanguage: createNativeStackScreen({
    screen: SettingsLanguageRouteScreen,
    linking: "settings/language",
    options: settingsPage(),
  }),
  SettingsProjectOverview: createNativeStackScreen({
    screen: SettingsProjectOverviewRouteScreen,
    linking: "settings/project",
    options: settingsPage(),
  }),
  SettingsKeyboard: createNativeStackScreen({
    screen: SettingsKeyboardRouteScreen,
    linking: "settings/keyboard",
    options: settingsPage(),
  }),
  SettingsVoice: createNativeStackScreen({
    screen: SettingsVoiceRouteScreen,
    linking: { path: "settings/voice", alias: ["settings/microphone"] },
    options: settingsPage(),
  }),
  SettingsVoiceAdvanced: createNativeStackScreen({
    screen: SettingsVoiceAdvancedRouteScreen,
    linking: "settings/voice/advanced",
    options: settingsPage(),
  }),
  SettingsVoiceModels: createNativeStackScreen({
    screen: SettingsVoiceModelsRouteScreen,
    options: SEARCH_SHEET_ROUTE,
  }),
  SettingsFollowUp: createNativeStackScreen({
    screen: SettingsFollowUpRouteScreen,
    linking: "settings/follow-ups",
    options: settingsPage(),
  }),
  SettingsScheduledTasks: createNativeStackScreen({
    screen: SettingsScheduledTasksRouteScreen,
    linking: "settings/scheduled-tasks",
    options: {
      ...settingsPage(),
      headerTitleStyle: { fontSize: 16, fontWeight: "800" },
    },
  }),
  SettingsScheduledTaskNew: createNativeStackScreen({
    screen: SettingsScheduledTaskNewRouteScreen,
    linking: "settings/scheduled-tasks/new",
    options: settingsPage(),
  }),
  SettingsScheduledTaskEdit: createNativeStackScreen({
    screen: SettingsScheduledTaskEditRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskBranch: createNativeStackScreen({
    screen: ScheduledTaskBranchPickerRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskThread: createNativeStackScreen({
    screen: ScheduledTaskThreadPickerRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskModel: createNativeStackScreen({
    screen: ScheduledTaskModelPickerRouteScreen,
    options: THREAD_SETTINGS_ROUTE,
  }),
  SettingsClientStorage: createNativeStackScreen({
    screen: SettingsClientStorageRouteScreen,
    linking: "settings/client-storage",
    options: settingsPage(),
  }),
  SettingsDiagnostics: createNativeStackScreen({
    screen: SettingsDiagnosticsRouteScreen,
    linking: "settings/diagnostics",
    options: settingsPage(),
  }),
  // These params snapshot the tap time, local filters, and freshly aggregated pools.
  // A linking path would round-trip them as URL query strings and preserve stale values.
  SettingsUsageAccount: createNativeStackScreen({
    screen: UsageLimitAccountScreen,
    options: settingsPage(),
  }),
  SettingsOpenSourceLicenses: createNativeStackScreen({
    screen: SettingsOpenSourceLicensesRouteScreen,
    linking: "settings/open-source-licenses",
    options: settingsPage(),
  }),
  SettingsOpenSourceLicense: createNativeStackScreen({
    screen: SettingsOpenSourceLicenseRouteScreen,
    linking: "settings/open-source-licenses/:entryKey",
    options: settingsPage(),
  }),
  SettingsUsage: createNativeStackScreen({
    screen: UsageRouteScreen,
    linking: "settings/usage",
    options: settingsPage(),
  }),
  SettingsAuth: createNativeStackScreen({
    screen: SettingsAuthRouteScreen,
    linking: "settings/auth",
    options: { headerShown: false, presentation: "modal" },
  }),
  SettingsWaitlist: createNativeStackScreen({
    screen: SettingsAuthRouteScreen,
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
  const path = getPathFromState(effectiveState, navigationPathConfig);
  const route = effectiveState.routes[effectiveState.index];
  return {
    pathname: path.startsWith("/") ? path : `/${path}`,
    routeKey: route?.key,
    routeName: route?.name,
  };
}

export function rootPathnameFromState(state: NavigationState): string {
  const path = getPathFromState(state, navigationPathConfig);
  return path.startsWith("/") ? path : `/${path}`;
}

function RootStackLayout(props: {
  readonly children: React.ReactNode;
  readonly state: NavigationState;
}) {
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

  return (
    <NewTaskFlowProvider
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
            screen: ComponentCatalogScreen,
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
      screen: PullRequestRouteScreen,
      linking: {
        path: "pull-requests/:environmentId/:projectId/:repository/:number",
        parse: { number: Number },
      },
      options: pageRoute({ duoMinimize: "never" }),
    }),
    PullRequestGuideStop: createNativeStackScreen({
      screen: PullRequestGuideStopScreen,
      options: pageRoute(),
    }),
    PullRequestFile: createNativeStackScreen({
      screen: PullRequestFileRouteScreen,
      options: pageRoute(),
    }),
    PullRequestFiles: createNativeStackScreen({
      screen: PullRequestFilesSheet,
      options: sheetRoute({ detent: 0.6 }),
    }),
    PullRequestReviewers: createNativeStackScreen({
      screen: PullRequestReviewersScreen,
      options: sheetRoute({ detent: 0.75, itemStyle: "editor", duoMinimize: "never" }),
    }),
    PullRequestLabels: createNativeStackScreen({
      screen: PullRequestLabelsScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestFilterSearch: createNativeStackScreen({
      screen: PullRequestFilterSearchScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestDiscussion: createNativeStackScreen({
      screen: PullRequestDiscussionScreen,
      options: pageRoute(),
    }),
    PullRequestInlineComment: createNativeStackScreen({
      screen: PullRequestInlineCommentScreen,
      options: sheetRoute({ detent: 0.75, android: "fullScreen" }),
    }),
    PullRequestReview: createNativeStackScreen({
      screen: PullRequestReviewSheet,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    PullRequestEdit: createNativeStackScreen({
      screen: PullRequestEditScreen,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    Issue: createNativeStackScreen({
      screen: IssueRouteScreen,
      linking: "issues/:environmentId/:projectId/:tracker/:scope/:issueKey",
      options: pageRoute({ duoMinimize: "never" }),
    }),
    IssueEdit: createNativeStackScreen({
      screen: IssueEditScreen,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    IssueLabels: createNativeStackScreen({
      screen: IssueLabelsScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueAssignees: createNativeStackScreen({
      screen: IssueAssigneesScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueFilterSearch: createNativeStackScreen({
      screen: IssueFilterSearchScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    Thread: createNativeStackScreen({
      screen: ThreadRouteScreen,
      linking: { path: "threads/:environmentId?/:threadId?", alias: ["new/draft"] },
      options: pageRoute({ duoMinimize: "onScrollUp" }),
    }),
    NewTaskProject: createNativeStackScreen({
      screen: NewTaskRouteScreen,
      linking: { path: "new", alias: ["new/project"] },
      options: pageRoute(),
    }),
    NewTaskEnvironment: createNativeStackScreen({
      linking: "new/draft/environment",
      screen: NewTaskEnvironmentPickerRouteScreen,
      options: pageRoute(),
    }),
    NewTaskBranch: createNativeStackScreen({
      linking: "new/draft/branch",
      screen: NewTaskBranchPickerRouteScreen,
      options: pageRoute(),
    }),
    NewTaskRepositories: createNativeStackScreen({
      linking: "new/draft/repositories",
      screen: NewTaskRepositoriesPickerRouteScreen,
      options: pageRoute(),
    }),
    AddProject: createNativeStackScreen({
      linking: "new/add-project",
      screen: AddProjectSourceRoute,

      options: pageRoute(),
    }),
    AddProjectRepository: createNativeStackScreen({
      linking: "new/add-project/repository",
      screen: AddProjectRepositoryRoute,
      options: pageRoute(),
    }),
    AddProjectDestination: createNativeStackScreen({
      linking: "new/add-project/destination",
      screen: AddProjectDestinationRoute,
      options: pageRoute(),
    }),
    AddProjectLocal: createNativeStackScreen({
      linking: "new/add-project/local",
      screen: AddProjectLocalRoute,
      options: pageRoute(),
    }),
    AddProjectNew: createNativeStackScreen({
      linking: "new/add-project/new",
      screen: AddProjectNewRoute,
      options: pageRoute(),
    }),
    NewTaskFiles: createNativeStackScreen({
      linking: "new/draft/files",
      screen: ThreadFilesTreeScreen,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskFile: createNativeStackScreen({
      linking: `new/draft/files/${FILE_PATH_LINK_PARAM}`,
      screen: ThreadFileScreen,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: "new/draft/attachments/:attachmentId",
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskThreadSettings: createNativeStackScreen({
      screen: NewTaskThreadSettingsRouteScreen,
      linking: "new/draft/settings",
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadTerminal: createNativeStackScreen({
      screen: ThreadTerminalRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/terminal`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadInspectorFullscreen: createNativeStackScreen({
      screen: FullscreenThreadRouteScreen,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadDevicePreview: createNativeStackScreen({
      screen: DevicePreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/devices`,
      options: immersiveRoute({ hideSystemBars: true }),
    }),
    ThreadBrowserPreview: createNativeStackScreen({
      screen: BrowserPreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/browser`,
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadLocalPreview: createNativeStackScreen({
      screen: LocalPreviewRouteScreen,
      linking: "environments/:environmentId/local-preview",
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadReview: createNativeStackScreen({
      screen: ReviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/review`,
      options: pageRoute(),
    }),
    ThreadReviewComment: createNativeStackScreen({
      screen: ReviewCommentComposerSheet,
      linking: `${THREAD_LINKING_PREFIX}/review-comment`,
      options: sheetRoute({ detent: 0.55, android: "fullScreen" }),
    }),
    ThreadFiles: createNativeStackScreen({
      screen: ThreadFilesTreeScreen,
      linking: `${THREAD_LINKING_PREFIX}/files`,
      options: pageRoute(),
    }),
    ThreadFile: createNativeStackScreen({
      screen: ThreadFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/files/${FILE_PATH_LINK_PARAM}`,
      options: pageRoute(),
    }),
    ThreadMcpApp: createNativeStackScreen({
      screen: McpAppFullscreenScreen,
      linking: `${THREAD_LINKING_PREFIX}/apps/:itemId`,
      options: { ...modalRoute({ header: "solid" }), gestureEnabled: false },
    }),
    ThreadAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/attachments/:attachmentId`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadSettingsSheet: createNativeStackScreen({
      screen: ExistingThreadSettingsRouteScreen,
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadQueue: createNativeStackScreen({
      screen: ThreadQueueSheet,
      options: sheetRoute({ detent: 0.65, androidMaxDetent: 0.95 }),
    }),
    WorkflowRun: createNativeStackScreen({
      screen: WorkflowRunRouteScreen,
      linking: { path: "workflows/:environmentId/:runId" },
      options: pageRoute(),
    }),
    WorkflowStep: createNativeStackScreen({
      screen: WorkflowStepSheet,
      options: sheetRoute({ detent: 0.6, androidMaxDetent: 0.95 }),
    }),
    ThreadBackgroundWork: createNativeStackScreen({
      screen: ThreadBackgroundWorkSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    ThreadAgents: createNativeStackScreen({
      screen: ThreadAgentsSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    LinkedThread: createNativeStackScreen({
      screen: LinkedThreadSheet,
      options: sheetRoute({ detent: 0.9, android: "fullScreen" }),
    }),
    // Maximized from the inspector, like ThreadInspectorFullscreen.
    LinkedThreadFullscreen: createNativeStackScreen({
      screen: LinkedThreadSheet,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadGuestShare: createNativeStackScreen({
      screen: ThreadGuestShareSheet,
      options: sheetRoute({ detent: 0.5 }),
    }),
    ThreadWorkspaceFolder: createNativeStackScreen({
      screen: ThreadWorkspaceFolderRoute,
      options: pageRoute(),
    }),
    ThreadWorkspace: createNativeStackScreen({
      screen: ThreadWorkspaceSheet,
      options: sheetRoute({ detent: 0.62, androidMaxDetent: 0.9 }),
    }),
    ThreadHandoff: createNativeStackScreen({
      screen: ThreadHandoffSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    GitOverview: createNativeStackScreen({
      screen: GitOverviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/git`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    ThreadPullRequests: createNativeStackScreen({
      screen: ThreadPullRequestsSheet,
      linking: `${THREAD_LINKING_PREFIX}/pull-requests`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    GitCommit: createNativeStackScreen({
      screen: GitCommitSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/commit`,
      options: sheetRoute({ detent: 0.8, androidFit: true }),
    }),
    GitBranches: createNativeStackScreen({
      screen: GitBranchesSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/branches`,
      options: sheetRoute({ detent: 0.55, androidFit: true }),
    }),
    GitConfirm: createNativeStackScreen({
      screen: GitConfirmSheet,
      linking: `${THREAD_LINKING_PREFIX}/git-confirm`,
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, androidFit: true }),
    }),
    ...SETTINGS_SCREENS,
    SettingsLegal: createNativeStackScreen({
      screen: SettingsLegalRouteScreen,
      linking: "settings/legal",
      options: modalRoute({ header: "solid" }),
    }),
    Welcome: createNativeStackScreen({
      screen: WelcomeRouteScreen,
      options: {
        ...immersiveRoute({ fullWidth: true }),
        animation: "none",
      },
    }),
    ConnectOnboarding: createNativeStackScreen({
      screen: ConnectOnboardingRouteScreen,
      linking: "connect-onboarding",
      options: sheetRoute({
        header: "solid",
        detent: 0.6,
        androidMaxDetent: 0.95,
      }),
    }),
    Connections: createNativeStackScreen({
      screen: ConnectionsRouteScreen,
      linking: "connections",
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, android: "card" }),
    }),
    ConnectionsNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreen,
      linking: "connections/new",
      options: ({ route }) =>
        route.params?.mode === "direct"
          ? sheetRoute({ detent: "full" })
          : sheetRoute({ detent: 0.55, maxDetent: 0.7 }),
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

const navigationPathConfig = {
  screens: createPathConfigForStaticNavigation(RootStack) ?? {},
};

declare module "@react-navigation/native" {
  interface RootNavigator extends RootStackType {}
}
