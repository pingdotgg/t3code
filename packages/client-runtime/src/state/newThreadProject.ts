import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isProviderSnapshotPickerReady } from "./providerInstanceDisplay.ts";
import { isScratchProject } from "./projects.ts";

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
 * Prefer a ready checkout on the configured machine for implicit starts only.
 * Otherwise keep the original checkout until its providers are known to be unavailable.
 */
export function selectProjectWithProvider<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyProvider: (project: TProject) => boolean | null,
  defaultEnvironmentId?: EnvironmentId | null,
): TProject {
  if (defaultEnvironmentId != null && defaultEnvironmentId !== project.environmentId) {
    const preferred = selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId === defaultEnvironmentId &&
          isPickableProjectMember(member) &&
          hasReadyProvider(member) === true,
      ),
    );
    if (preferred) return preferred;
  }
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

/** Archived checkouts and scratch folders are never automatic project picks. */
export function isNewChatFallbackProject(
  project: EnvironmentProject,
  scratchWorkspaceRoot: string | null | undefined,
): boolean {
  return isPickableProjectMember(project) && !isScratchProject(project, scratchWorkspaceRoot);
}

/** A projectless start needs a writable machine with a project or a scratch workspace. */
export function selectNewChatEnvironment(
  connected: readonly EnvironmentId[],
  preferred: EnvironmentId | null,
  canStart: (id: EnvironmentId) => boolean,
): EnvironmentId | null {
  if (preferred !== null && connected.includes(preferred) && canStart(preferred)) return preferred;
  return connected.find((id) => id !== preferred && canStart(id)) ?? null;
}

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyProvider, project, projects, settings } = input;
  if (input.explicitEnvironmentId === project.environmentId) return project;
  if (input.defaultEnvironmentId == null && hasReadyProvider(project) !== false) return project;
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  return selectProjectWithProvider(
    project,
    projects.filter(
      (candidate) => deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ),
    hasReadyProvider,
    input.defaultEnvironmentId,
  );
}
