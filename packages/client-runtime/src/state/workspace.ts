import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { NetworkStatus } from "../connection/model.ts";
import {
  connectionErrorText,
  type EnvironmentConnectionPhase,
} from "../connection/presentation.ts";
import type { MarkedText } from "../errors/translatable.ts";
import { type EnvironmentConnectionSummary as WorkspaceEnvironment } from "./presentation.ts";
import type { EnvironmentShellSummary } from "./shell.ts";
export type { EnvironmentConnectionSummary as WorkspaceEnvironment } from "./presentation.ts";

export interface WorkspaceConnectionState {
  readonly isLoadingConnections: boolean;
  readonly hasConnections: boolean;
  readonly hasReadyEnvironment: boolean;
  readonly hasConnectingEnvironment: boolean;
  readonly connectingEnvironments: ReadonlyArray<WorkspaceEnvironment>;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly networkStatus: NetworkStatus;
}

export interface WorkspaceState extends WorkspaceConnectionState {
  readonly hasLoadedShellSnapshot: boolean;
  readonly hasPendingShellSnapshot: boolean;
  readonly hasSyncingConnectedEnvironment: boolean;
  readonly shellSnapshotError: string | null;
}

function overallConnectionState(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  networkStatus: NetworkStatus,
): EnvironmentConnectionPhase {
  if (environments.length === 0) {
    return "available";
  }
  if (networkStatus === "offline") {
    return "offline";
  }
  if (environments.some((environment) => environment.connectionState === "connected")) {
    return "connected";
  }
  if (environments.some((environment) => environment.connectionState === "reconnecting")) {
    return "reconnecting";
  }
  if (environments.some((environment) => environment.connectionState === "connecting")) {
    return "connecting";
  }
  if (environments.some((environment) => environment.connectionState === "unsupported")) {
    return "unsupported";
  }
  if (environments.some((environment) => environment.connectionState === "error")) {
    return "error";
  }
  if (environments.some((environment) => environment.connectionState === "offline")) {
    return "offline";
  }
  return "available";
}

/**
 * The enabled machines a workspace does not wait for or report: those that are often offline
 * and do not answer, while another machine is connected or can connect. Next to blocked
 * machines alone, such a machine is still the user's workspace.
 */
export function leftOutEnvironmentIds(
  environments: ReadonlyArray<WorkspaceEnvironment>,
): ReadonlySet<EnvironmentId> {
  const active = environments.filter((environment) => environment.isEnabled);
  const hasAlternative = active.some(
    (environment) =>
      !environment.isExpectedOffline &&
      (environment.connectionState === "connected" ||
        environment.connectionState === "connecting" ||
        environment.connectionState === "reconnecting"),
  );
  return new Set(
    hasAlternative
      ? active
          .filter((environment) => environment.isExpectedOffline)
          .map((environment) => environment.environmentId)
      : [],
  );
}

function projectWorkspaceConnectionState(input: {
  readonly isReady: boolean;
  readonly networkStatus: NetworkStatus;
  readonly environments: ReadonlyArray<WorkspaceEnvironment>;
}): WorkspaceConnectionState {
  const activeEnvironments = input.environments.filter((environment) => environment.isEnabled);
  const leftOut = leftOutEnvironmentIds(input.environments);
  const reportedEnvironments = activeEnvironments.filter(
    (environment) => !leftOut.has(environment.environmentId),
  );
  const failedEnvironment = reportedEnvironments.find(
    (environment) => environment.connectionError !== null,
  );
  const connectingEnvironments = reportedEnvironments.filter(
    (environment) =>
      environment.connectionState === "connecting" ||
      environment.connectionState === "reconnecting",
  );

  return {
    isLoadingConnections: !input.isReady,
    hasConnections: input.environments.length > 0,
    hasReadyEnvironment:
      input.networkStatus !== "offline" &&
      activeEnvironments.some((environment) => environment.connectionState === "connected"),
    hasConnectingEnvironment: connectingEnvironments.length > 0,
    connectingEnvironments,
    connectionState: overallConnectionState(reportedEnvironments, input.networkStatus),
    connectionError: failedEnvironment?.connectionError ?? null,
    ...(failedEnvironment?.i18nConnectionError !== undefined
      ? { i18nConnectionError: failedEnvironment.i18nConnectionError }
      : {}),
    networkStatus: input.networkStatus,
  };
}

export function projectWorkspaceState(input: {
  readonly isReady: boolean;
  readonly networkStatus: NetworkStatus;
  readonly environments: ReadonlyArray<WorkspaceEnvironment>;
  readonly shellSummary: EnvironmentShellSummary;
  readonly hasSyncingConnectedEnvironment: boolean;
}): WorkspaceState {
  return {
    ...projectWorkspaceConnectionState(input),
    hasLoadedShellSnapshot: input.shellSummary.hasSnapshot,
    hasPendingShellSnapshot: input.shellSummary.hasSynchronizingShell,
    hasSyncingConnectedEnvironment: input.hasSyncingConnectedEnvironment,
    shellSnapshotError: input.shellSummary.firstError,
  };
}

export type ServerConfigByEnvironmentId = ReadonlyMap<EnvironmentId, ServerConfig>;

export interface WorkspaceConnectionStatusPresentation {
  readonly label: string;
  readonly showsProgress: boolean;
  /** Listed rows are checking in: a static accent status with a sync symbol, not a spinner. */
  readonly syncing: boolean;
}

function shouldShowWorkspaceConnectionStatus(state: WorkspaceState, quietSync: boolean): boolean {
  if (state.networkStatus === "offline") return true;
  if (state.hasReadyEnvironment) return state.hasSyncingConnectedEnvironment && !quietSync;
  return (
    state.connectionError !== null ||
    state.hasConnectingEnvironment ||
    state.hasPendingShellSnapshot ||
    (state.hasLoadedShellSnapshot && !state.hasReadyEnvironment)
  );
}

function workspaceConnectionStatusLabel(state: WorkspaceState, resolve: M): string {
  if (state.networkStatus === "offline") return resolve(msg("You are offline"));
  if (state.hasReadyEnvironment && state.hasSyncingConnectedEnvironment) {
    return state.hasLoadedShellSnapshot
      ? resolve(msg("Syncing threads..."))
      : resolve(msg("Loading threads..."));
  }
  if (state.connectingEnvironments.length === 1) {
    return resolve(
      msg`Reconnecting to ${{ environment: state.connectingEnvironments[0]!.environmentLabel }}`,
    );
  }
  if (state.connectingEnvironments.length > 1) {
    return resolve(
      msg`${plural(
        { count: state.connectingEnvironments.length },
        {
          one: part`Reconnecting ${{ count: state.connectingEnvironments.length }} environment`,
          other: part`Reconnecting ${{ count: state.connectingEnvironments.length }} environments`,
        },
      )}`,
    );
  }
  const connectionError = connectionErrorText(
    {
      error: state.connectionError,
      ...(state.i18nConnectionError === undefined ? {} : { i18nError: state.i18nConnectionError }),
    },
    resolve,
  );
  if (connectionError !== null) return connectionError;
  if (state.hasPendingShellSnapshot) {
    return state.hasLoadedShellSnapshot
      ? resolve(msg("Syncing threads..."))
      : resolve(msg("Loading threads..."));
  }
  return resolve(msg("Not connected"));
}

/**
 * What a header shows in place of its title while the workspace connects, if anything.
 * `syncingRows` (`syncingEnvironmentIdsAtom` is not empty) replaces the plain sync status and
 * `quietSync` (`quietSyncAtom`) hides it. Offline, reconnect and error statuses keep their place.
 */
export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
  resolve: M = mSource,
  syncingRows = false,
  quietSync = false,
): WorkspaceConnectionStatusPresentation | null {
  const shown = shouldShowWorkspaceConnectionStatus(state, quietSync);
  if (
    syncingRows &&
    state.networkStatus !== "offline" &&
    (!shown || (state.hasReadyEnvironment && state.hasLoadedShellSnapshot))
  ) {
    return { label: resolve(msg("Syncing threads...")), showsProgress: false, syncing: true };
  }
  if (!shown) return null;
  return {
    label: workspaceConnectionStatusLabel(state, resolve),
    showsProgress:
      state.networkStatus !== "offline" &&
      (state.hasReadyEnvironment || state.connectionError === null) &&
      (state.connectingEnvironments.length > 0 || state.hasPendingShellSnapshot),
    syncing: false,
  };
}

export interface HomeEmptyState {
  readonly title: string;
  readonly detail: string;
  readonly loading: boolean;
  readonly showsAddEnvironment: boolean;
}
