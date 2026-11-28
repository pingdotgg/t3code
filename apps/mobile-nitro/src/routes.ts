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
  UsageTab: undefined;
  SettingsTab: undefined;
};
