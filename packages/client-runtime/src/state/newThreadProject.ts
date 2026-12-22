import {
  isManagedDriverAllowed,
  isProviderDriverKind,
  resolveReportedProviderEnabled,
  type ProjectId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

type ProviderSettings = Pick<
  ServerConfig["settings"],
  "providerInstances" | "projectSettingsOverrides"
>;

const isEnabled = (
  settings: ProviderSettings | undefined,
  projectId: ProjectId | null,
  provider: ServerProvider,
) => (settings ? resolveReportedProviderEnabled(settings, projectId, provider) : provider.enabled);

/** Whether a thread in the project can start on this provider now. */
export function isProviderReadyForProject(
  settings: ProviderSettings | undefined,
  projectId: ProjectId | null,
  provider: ServerProvider,
): boolean {
  return (
    isEnabled(settings, projectId, provider) &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

/**
 * Whether the project's machine has a provider that can start a thread. Null while that is
 * unknown: the machine is not connected, or a provider's first check or a retry is still pending.
 */
export function projectHasReadyProvider(
  connected: boolean,
  config:
    | {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly settings?: ProviderSettings | undefined;
        readonly managedPolicy?: ServerConfig["managedPolicy"] | undefined;
      }
    | undefined,
  projectId: ProjectId,
): boolean | null {
  if (!connected || config === undefined) return null;
  const { managedPolicy, providers, settings } = config;
  const allowed = providers.filter(
    ({ driver }) => !isProviderDriverKind(driver) || isManagedDriverAllowed(managedPolicy, driver),
  );
  if (allowed.some((provider) => isProviderReadyForProject(settings, projectId, provider))) {
    return true;
  }
  const undecided = allowed.some(
    (provider) =>
      isEnabled(settings, projectId, provider) &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated" &&
      (provider.status !== "error" || provider.modelsRetained === true),
  );
  return undecided ? null : false;
}

/**
 * The checkout a new thread opens on when nobody picked a machine: `project`, unless its machine
 * has no ready provider and another of the group's `members` is on one that does.
 */
export function selectProjectWithProvider<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyProvider: (project: TProject) => boolean | null,
): TProject {
  if (hasReadyProvider(project) !== false) return project;
  return (
    selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId !== project.environmentId &&
          isPickableProjectMember(member) &&
          hasReadyProvider(member) === true,
      ),
    ) ?? project
  );
}

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyProvider, project, projects, settings } = input;
  if (hasReadyProvider(project) !== false) return project;
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  return selectProjectWithProvider(
    project,
    projects.filter(
      (candidate) => deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ),
    hasReadyProvider,
  );
}
