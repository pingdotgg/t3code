import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

/** The root stack: tabs, plus screens pushed over the tab bar. */
export type RootRoutes = {
  Tabs: undefined;
  Thread: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly subtitle: string;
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

export type TabRoutes = {
  Chats: undefined;
  SettingsTab: undefined;
};
