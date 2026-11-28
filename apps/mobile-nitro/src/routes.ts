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

export type SettingsRoutes = {
  Settings: undefined;
  Environments: undefined;
  Environment: { readonly environmentId: EnvironmentId };
  AddEnvironment: undefined;
  Connect: undefined;
};

export type TabRoutes = {
  Chats: undefined;
  SettingsTab: undefined;
};
