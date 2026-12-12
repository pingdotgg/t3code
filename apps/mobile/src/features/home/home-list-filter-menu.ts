import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import type { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

// Keep a runtime-free copy here so unit tests of this module do not pull in react-native.
const MACHINE_SYMBOLS = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
} as const satisfies typeof ENVIRONMENT_MACHINE_SYMBOLS;

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly icon?: (typeof ENVIRONMENT_MACHINE_SYMBOLS)[EnvironmentMachineKind];
  readonly displayUrl?: string;
  readonly connectionState?: WorkspaceEnvironment["connectionState"];
  readonly isPinned?: boolean;
}

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return orderPinnedEnvironmentsFirst(
    Arr.sort(
      environments
        .filter((environment) => environment.isEnabled)
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          ...(machineByEnvironmentId
            ? {
                icon: MACHINE_SYMBOLS[
                  machineByEnvironmentId.get(environment.environmentId) ?? "server"
                ],
              }
            : {}),
          displayUrl: environment.displayUrl || undefined,
          connectionState: environment.connectionState,
          isPinned: environment.isPinned,
        })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    ),
    (environment) => environment.isPinned,
  );
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

/** The home thread list's environment and project scope. */
export interface HomeListSelection {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKeys: ReadonlyArray<string>;
  readonly hiddenProjectKeys?: ReadonlyArray<string>;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectsChange: (projectKeys: ReadonlyArray<string>) => void;
}

export function homeAddProjectTarget(
  environments: ReturnType<typeof homeListFilterEnvironments>,
  permittedEnvironments: ReadonlySet<EnvironmentId>,
  selectedEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  return (
    environments.find(
      ({ environmentId, connectionState }) =>
        (selectedEnvironmentId === null || selectedEnvironmentId === environmentId) &&
        canCreateProjectInEnvironment(connectionState) &&
        permittedEnvironments.has(environmentId),
    )?.environmentId ?? null
  );
}
