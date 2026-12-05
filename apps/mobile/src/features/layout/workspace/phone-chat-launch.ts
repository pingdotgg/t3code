import type { EnvironmentConnectionPhase, NetworkStatus } from "@t3tools/client-runtime/connection";

type ProjectRef = { readonly environmentId: string; readonly projectId: string };

export interface PhoneChatLaunchEnvironment {
  readonly environmentId: string;
  readonly isEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
}

export interface PhoneChatLaunchConnectionState {
  readonly isLoadingConnections: boolean;
  readonly shellCachesRead: boolean;
  readonly networkStatus: NetworkStatus;
  readonly hasSyncingConnectedEnvironment: boolean;
  readonly environments: ReadonlyArray<PhoneChatLaunchEnvironment>;
  /** Whether the remembered environment's shell is still synchronizing (when connected). */
  readonly rememberedShellPending: boolean;
}

/**
 * Whether a cold start can open its new chat yet: wait for initial connection and shell readiness
 * (and for the remembered project's environment while it is still connecting or syncing), without
 * stalling when the remembered environment is missing, disconnected, or ready without that project.
 */
export function shouldLaunchPhoneChat(
  preferences: {
    readonly useLastProjectForNewThreads?: boolean;
    readonly lastThreadProject?: ProjectRef;
  },
  projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly archivedAt?: string | null;
  }>,
  connections: PhoneChatLaunchConnectionState,
): boolean {
  if (connections.isLoadingConnections || !connections.shellCachesRead) return false;

  const last = preferences.lastThreadProject;
  const wantsLastProject = preferences.useLastProjectForNewThreads !== false && last !== undefined;
  if (wantsLastProject) {
    const hasRememberedProject = projects.some(
      (project) =>
        project.environmentId === last.environmentId &&
        project.id === last.projectId &&
        project.archivedAt == null,
    );
    if (hasRememberedProject) return true;

    const target = connections.environments.find(
      (environment) => environment.isEnabled && environment.environmentId === last.environmentId,
    );
    if (target && connections.networkStatus !== "offline") {
      if (target.connectionState === "connecting") return false;
      if (target.connectionState === "connected" && connections.rememberedShellPending) {
        return false;
      }
    }
  }

  if (connections.networkStatus === "offline") return true;
  const hasInitialConnectingEnvironment = connections.environments.some(
    (environment) => environment.isEnabled && environment.connectionState === "connecting",
  );
  return !hasInitialConnectingEnvironment && !connections.hasSyncingConnectedEnvironment;
}
