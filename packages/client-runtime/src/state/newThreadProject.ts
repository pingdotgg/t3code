import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  findSameRepositoryFolder,
  isPickableProjectMember,
  isRepositoryRootProject,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isProviderSnapshotPickerReady } from "./providerInstanceDisplay.ts";

type ProviderSettings = Pick<
  ServerConfig["settings"],
  "providerInstances" | "projectSettingsOverrides"
>;

/**
 * A provider whose first check has not finished. Placeholders report it as not installed, or, for
 * one bundled with the server, without a version.
 */
const isAwaitingFirstCheck = ({ installed, status, version }: ServerProvider) =>
  status === "disabled" || (status === "warning" && (!installed || version === null));

/**
 * Whether the project's machine has a provider that can start a thread. Null while that is
 * unknown: the machine is not connected, or a provider's first check is still pending.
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
  const usable = providers.filter(
    (provider) =>
      (!isProviderDriverKind(provider.driver) ||
        isManagedDriverAllowed(managedPolicy, provider.driver)) &&
      (settings
        ? resolveReportedProviderEnabled(settings, projectId, provider)
        : provider.enabled) &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated",
  );
  if (usable.some(isProviderSnapshotPickerReady)) return true;
  return usable.some(isAwaitingFirstCheck) ? null : false;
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
  const ready = members.filter(
    (member) =>
      member.environmentId !== project.environmentId &&
      isPickableProjectMember(member) &&
      hasReadyProvider(member) === true,
  );
  // The group's default is already a root's own folder.
  const sameFolder =
    ready.length > 1 && !isRepositoryRootProject(project)
      ? findSameRepositoryFolder(project, ready)
      : undefined;
  return sameFolder ?? selectGroupDefaultProject(ready) ?? project;
}

/**
 * `selectProjectWithProvider` over the checkouts `settings` group with `project`, then `project`'s
 * own folder on the machine that gives.
 */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyProvider, project, projects, settings } = input;
  if (hasReadyProvider(project) !== false) return project;
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  const moved = selectProjectWithProvider(
    project,
    projects.filter(
      (candidate) => deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ),
    hasReadyProvider,
  );
  if (moved === project || isRepositoryRootProject(project)) return moved;
  const onMachine = projects.filter(
    (candidate) =>
      candidate.environmentId === moved.environmentId && hasReadyProvider(candidate) === true,
  );
  return findSameRepositoryFolder(project, onMachine, settings) ?? moved;
}
