import type { SelectedSplitDetail } from "../../navigation/rootNavigation.ts";
import type {
  DetailRoutes,
  ServerSettingsPage,
  SettingsRoutes,
  UsageRoutes,
} from "../../routes.ts";

const SERVER_SETTINGS_PAGES: ReadonlySet<string> = new Set<ServerSettingsPage>([
  "threads",
  "source-control",
  "worktrees",
  "maintenance",
]);

/** `ServerSettings` is left out because its `page` param names the row. */
const SETTINGS_ROUTE_ROW_ID: Readonly<
  Record<Exclude<keyof SettingsRoutes, "ServerSettings">, string | null>
> = {
  Settings: null,
  ConnectOnboarding: null,
  Environments: "environments",
  Environment: "environments",
  AddEnvironment: "environments",
  LinkEnvironment: "environments",
  LinkedEnvironments: "environments",
  EnvironmentRoute: "environments",
  EnvironmentDiagnosis: "environments",
  PullRequestRouting: "environments",
  Access: "access",
  AccessPermissions: "access",
  AccessClient: "access",
  PairingLink: "access",
  Secrets: "secrets",
  SecretProvider: "secrets",
  Notifications: "notifications",
  General: "general",
  Language: "general",
  Appearance: "appearance",
  ThemeEditor: "appearance",
  ThreadRows: "thread-rows",
  NavigationTabs: "navigation-tabs",
  Chat: "chat",
  Keyboard: "keyboard",
  Voice: "voice",
  VoiceAdvanced: "voice",
  VoiceModels: "voice",
  CloudVoice: "voice",
  Providers: "providers",
  ProviderEnvironments: "providers",
  Provider: "providers",
  ProviderModels: "providers",
  CustomModel: "providers",
  CustomModelOption: "providers",
  CustomModelChoice: "providers",
  CustomModelCopy: "providers",
  ProviderSecret: "providers",
  ProviderSessions: "providers",
  ProviderVariable: "providers",
  UsageSource: "providers",
  UsageSourceForm: "providers",
  TextGenerator: "providers",
  TextGeneratorForm: "providers",
  TextGeneratorModels: "providers",
  AddProvider: "providers",
  AddProviderEnvironments: "providers",
  AddProviderAgent: "providers",
  AddProviderDetails: "providers",
  AddProviderVariable: "providers",
  AddProviderSecret: "providers",
  AddProviderSignIn: "providers",
  TextSetting: "threads",
  ScheduledTasks: "scheduled-tasks",
  ScheduledTask: "scheduled-tasks",
  ScheduledTaskBranch: "scheduled-tasks",
  ScheduledTaskThread: "scheduled-tasks",
  ScheduledTaskSignature: "scheduled-tasks",
  ScheduledTaskDeliveries: "scheduled-tasks",
  ScheduledTaskDelivery: "scheduled-tasks",
  Tools: "tools",
  ToolsServer: "tools",
  McpServer: "tools",
  McpServerVariable: "tools",
  HomeWidgets: "home-widgets",
  Projects: "projects",
  Project: "projects",
  SourceControlHost: "source-control",
  SourceControlProvider: "source-control",
  SourceControlCredential: "source-control",
  WritingInstructions: "source-control",
  IssueTrackerOverview: "source-control",
  IssueTracker: "source-control",
  Diffs: "diffs",
  Labs: "labs",
  About: "about",
  ClientStorage: "about",
  Diagnostics: "about",
  Licenses: "about",
  LicenseDetail: "about",
  Legal: "about",
  Archive: "archive",
  OverflowChats: "overflow-threads",
  OverflowPullRequests: "overflow-pullRequests",
  OverflowIssues: "overflow-issues",
  OverflowUsage: "overflow-usage",
};

/** Non-Settings routes opened inside `SettingsTab` when their primary tab is in overflow. */
const OVERFLOW_DETAIL_ROW_ID: Readonly<
  Partial<Record<keyof DetailRoutes | keyof UsageRoutes, string>>
> = {
  Thread: "overflow-threads",
  NewChat: "overflow-threads",
  ThreadReview: "overflow-threads",
  ThreadTerminal: "overflow-threads",
  ThreadFiles: "overflow-threads",
  ThreadFile: "overflow-threads",
  PullRequest: "overflow-pullRequests",
  Workflows: "overflow-pullRequests",
  WorkflowRun: "overflow-pullRequests",
  Issue: "overflow-issues",
  UsageAccount: "overflow-usage",
  Wrapped: "overflow-usage",
};

export function selectedSettingsRowId(detail: SelectedSplitDetail | null): string | null {
  if (detail === null) return null;
  if (detail.name === "ServerSettings") {
    return typeof detail.params.page === "string" && SERVER_SETTINGS_PAGES.has(detail.params.page)
      ? detail.params.page
      : null;
  }
  if (Object.hasOwn(SETTINGS_ROUTE_ROW_ID, detail.name)) {
    return SETTINGS_ROUTE_ROW_ID[detail.name as keyof typeof SETTINGS_ROUTE_ROW_ID];
  }
  if (Object.hasOwn(OVERFLOW_DETAIL_ROW_ID, detail.name)) {
    return OVERFLOW_DETAIL_ROW_ID[detail.name as keyof typeof OVERFLOW_DETAIL_ROW_ID] ?? null;
  }
  return null;
}
