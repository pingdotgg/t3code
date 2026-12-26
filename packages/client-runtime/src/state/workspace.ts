import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { NetworkStatus } from "../connection/model.ts";
import {
  connectionErrorText,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
} from "../connection/presentation.ts";
import type { MarkedText } from "../errors/translatable.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import {
  createEnvironmentSummaryAtoms,
  type EnvironmentConnectionSummary as WorkspaceEnvironment,
} from "./presentation.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellSummary,
} from "./shell.ts";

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
      !environment.awaitingApproval &&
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

// The atom starts at EMPTY_SHELL_STATE itself; any state after the cache read is a new object.
export function isEnvironmentShellPending(state: EnvironmentShellState): boolean {
  return state === EMPTY_SHELL_STATE || state.status === "synchronizing";
}

// Reconnecting environments keep their last failure, so an error alone does not end the wait.
function isWorkspaceCatalogPending(state: WorkspaceState): boolean {
  return (
    state.networkStatus !== "offline" &&
    (state.hasConnectingEnvironment || state.hasSyncingConnectedEnvironment)
  );
}

export type ServerConfigByEnvironmentId = ReadonlyMap<EnvironmentId, ServerConfig>;

export function createWorkspaceConnectionAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly networkStatusValueAtom: Atom.Atom<NetworkStatus>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
}) {
  const { environmentsAtom } = createEnvironmentSummaryAtoms(input);
  const isReadyAtom = input.catalogValueAtom.pipe(Atom.map((catalog) => catalog.isReady));
  const stateAtom = Atom.make((get) =>
    projectWorkspaceConnectionState({
      isReady: get(isReadyAtom),
      networkStatus: get(input.networkStatusValueAtom),
      environments: get(environmentsAtom),
    }),
  ).pipe(Atom.withLabel("workspace-connection-state"));
  const leftOutEnvironmentIdsAtom = Atom.make((get) =>
    leftOutEnvironmentIds(get(environmentsAtom)),
  );
  return { environmentsAtom, stateAtom, isReadyAtom, leftOutEnvironmentIdsAtom };
}

/**
 * The environments being retried, once an attempt has failed for each of them. A session that
 * just dropped has no error until its reconnect fails, so a brief drop is not a failure.
 */
function failingEnvironments(state: WorkspaceState): ReadonlyArray<WorkspaceEnvironment> {
  return state.connectingEnvironments.every(
    (environment) => environment.connectionError !== null && !environment.awaitingApproval,
  )
    ? state.connectingEnvironments
    : [];
}

function failingEnvironmentsLabel(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  resolve: M,
): string {
  return environments.length === 1
    ? resolve(msg`Can't connect to ${{ environment: environments[0]!.environmentLabel }}`)
    : resolve(
        msg`${plural(
          { count: environments.length },
          {
            one: part`Can't connect to ${{ count: environments.length }} environment`,
            other: part`Can't connect to ${{ count: environments.length }} environments`,
          },
        )}`,
      );
}

export interface WorkspaceConnectionStatusPresentation {
  readonly label: string;
  readonly showsProgress: boolean;
  /** Listed rows are checking in: a static accent status with a sync symbol, not a spinner. */
  readonly syncing: boolean;
}

function shouldShowWorkspaceConnectionStatus(state: WorkspaceState): boolean {
  if (state.networkStatus === "offline") return true;
  if (state.hasReadyEnvironment) return state.hasSyncingConnectedEnvironment;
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
  const failing = failingEnvironments(state);
  if (failing.length > 0) return failingEnvironmentsLabel(failing, resolve);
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
 * `syncingRows`: listed rows are checking in (`syncingEnvironmentIdsAtom` is not empty). That
 * replaces the plain sync status, and offline, reconnect and error statuses keep their place.
 */
export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
  resolve: M = mSource,
  syncingRows = false,
): WorkspaceConnectionStatusPresentation | null {
  const shown = shouldShowWorkspaceConnectionStatus(state);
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

/** The thread list's empty state before any thread exists. */
export function deriveHomeEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  resolve: M = mSource,
): HomeEmptyState {
  const emptyState = deriveEmptyState(catalogState, projectCount, resolve);
  return {
    ...emptyState,
    showsAddEnvironment: !emptyState.loading && !catalogState.hasReadyEnvironment,
  };
}

function deriveEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  resolve: M,
): Omit<HomeEmptyState, "showsAddEnvironment"> {
  if (catalogState.isLoadingConnections) {
    return {
      title: resolve(msg("Loading environments")),
      detail: resolve(msg("Checking saved environments on this device.")),
      loading: true,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: resolve(msg("No environments connected")),
      detail: resolve(msg("Add an environment to load projects and start coding sessions.")),
      loading: false,
    };
  }

  if (
    (catalogState.connectionState === "available" ||
      catalogState.connectionState === "offline" ||
      catalogState.connectionState === "error" ||
      catalogState.connectionState === "unsupported") &&
    !catalogState.hasLoadedShellSnapshot
  ) {
    return {
      title:
        catalogState.connectionState === "unsupported"
          ? resolve(msg("Client not supported"))
          : resolve(msg("Environment unavailable")),
      detail:
        catalogState.connectionError ??
        resolve(
          msg(
            "The saved environment is offline. Check the URL or start the environment, then retry.",
          ),
        ),
      loading: false,
    };
  }

  if (isWorkspaceCatalogPending(catalogState)) {
    const failing = catalogState.hasReadyEnvironment ? [] : failingEnvironments(catalogState);
    if (failing.length > 0) {
      return {
        title: failingEnvironmentsLabel(failing, resolve),
        detail: resolve(msg("Retrying…")),
        loading: true,
      };
    }
    return {
      title: catalogState.hasReadyEnvironment
        ? resolve(msg("Loading threads"))
        : resolve(msg("Connecting to environment")),
      detail: resolve(msg("Loading projects and threads from the saved environment.")),
      loading: true,
    };
  }

  if (projectCount === 0 && catalogState.hasLoadedShellSnapshot) {
    return {
      title: resolve(msg("No projects found")),
      detail: resolve(msg("The connected environment did not report any projects.")),
      loading: false,
    };
  }

  return {
    title: resolve(msg("No threads yet")),
    detail: resolve(
      msg("Create a task to start a new coding runtime in one of your connected projects."),
    ),
    loading: false,
  };
}
