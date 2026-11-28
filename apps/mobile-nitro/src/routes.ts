import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

/** The root stack: tabs, plus screens pushed over the tab bar. */
export type RootRoutes = {
  Tabs: undefined;
  /** A new-thread draft (`state/newChat.ts`); its first message creates the thread. */
  NewChat: undefined;
  Thread: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly subtitle: string;
  };
  PullRequest: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly host?: string;
    readonly repository: string;
    readonly number: number;
    readonly title: string;
  };
  /** A pull request's changed files; `PullRequestDiff` shows them, opened at `path`. */
  PullRequestFiles: RootRoutes["PullRequest"];
  PullRequestDiff: RootRoutes["PullRequest"] & { readonly path?: string };
  /** The thread's working tree and branch changes, like apps/mobile's ReviewSheet. */
  ThreadReview: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  };
  Issue: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly tracker: string;
    readonly host?: string;
    readonly scope: string;
    readonly issueKey: string;
    readonly title: string;
  };
};

export type ServerSettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

export type SettingsRoutes = {
  Settings: undefined;
  Environments: undefined;
  Environment: { readonly environmentId: EnvironmentId };
  AddEnvironment: undefined;
  Connect: undefined;
  General: undefined;
  Appearance: undefined;
  Chat: undefined;
  Voice: undefined;
  VoiceModels: { readonly environmentId: EnvironmentId };
  Providers: undefined;
  ServerSettings: { readonly page: ServerSettingsPage };
  ScheduledTasks: undefined;
  ScheduledTask: { readonly environmentId: EnvironmentId; readonly taskId: string | null };
  Projects: undefined;
  Project: { readonly groupKey: string };
  About: undefined;
  ClientStorage: undefined;
  Licenses: undefined;
  Legal: undefined;
};

export type UsageRoutes = {
  Usage: undefined;
  UsageAccount: {
    readonly accountKey: string;
    readonly windowId: string;
    readonly windowKind: "session" | "weekly" | "monthly" | "other";
    readonly environmentIds: readonly string[] | null;
  };
};

export type TabRoutes = {
  Chats: undefined;
  PullRequests: undefined;
  UsageTab: undefined;
  SettingsTab: undefined;
};
