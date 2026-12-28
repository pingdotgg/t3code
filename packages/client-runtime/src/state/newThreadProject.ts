import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import {
  type ProjectDefaultEnvironmentIds,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts/settings";
import { msg, type M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";
import {
  isPickableProjectMember,
  projectGroupMembers,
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

interface ProjectMachineInput<TProject extends EnvironmentProject> {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly projectDefaultEnvironmentIds?: ProjectDefaultEnvironmentIds | undefined;
  readonly draftProject?: TProject | null;
  readonly manualEnvironmentId?: EnvironmentId | null;
  readonly visibleProjects?: ReadonlyArray<EnvironmentProject> | undefined;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}

export interface NewThreadProjectScope {
  /** With a saved machine, try visible machines before falling back to the full group. */
  readonly projects?: ReadonlyArray<EnvironmentProject>;
  readonly draftProject?: EnvironmentProject | null;
  readonly manualEnvironmentId?: EnvironmentId | null;
}

export function withProjectDefaultEnvironment(
  current: ProjectDefaultEnvironmentIds | undefined,
  groupKey: string,
  environmentId: EnvironmentId | null,
): ProjectDefaultEnvironmentIds {
  const next = { ...current };
  if (environmentId === null) delete next[groupKey];
  else next[groupKey] = environmentId;
  return next;
}

export function isMachineCandidate(project: EnvironmentProject) {
  return !project.isScratch && isPickableProjectMember(project);
}

/** A settings scope can be narrowed to one machine. Always offer the full group's machines. */
export function projectMachineOptions(input: {
  readonly groupKey: string;
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly projectDefaultEnvironmentIds?: ProjectDefaultEnvironmentIds | undefined;
}) {
  const { groupKey, members, projectDefaultEnvironmentIds } = input;
  const environmentIds = [
    ...new Set(members.filter(isMachineCandidate).map((member) => member.environmentId)),
  ];
  const defaultEnvironmentId = projectDefaultEnvironmentIds?.[groupKey] ?? null;
  return {
    groupKey,
    environmentIds,
    defaultEnvironmentId,
    visible:
      members.some((member) => !member.isScratch) &&
      (environmentIds.length > 1 || defaultEnvironmentId !== null),
  };
}

export function projectMachineSetting(
  input: Parameters<typeof projectMachineOptions>[0],
  labelFor: (id: EnvironmentId) => string | null | undefined,
  m: M,
) {
  const { environmentIds, defaultEnvironmentId, visible } = projectMachineOptions(input);
  if (!visible) return null;
  const labels = environmentIds.map(labelFor);
  const choices = [
    { environmentId: null, label: m(msg("Automatic")), disabled: false },
    ...environmentIds.map((environmentId, index) => {
      const label = labels[index];
      return {
        environmentId,
        label: !label
          ? String(environmentId)
          : labels.indexOf(label) === labels.lastIndexOf(label)
            ? label
            : `${label} (${environmentId})`,
        disabled: false,
      };
    }),
  ];
  if (defaultEnvironmentId !== null && !environmentIds.includes(defaultEnvironmentId)) {
    choices.push({
      environmentId: defaultEnvironmentId,
      label: m(msg("Unavailable")),
      disabled: true,
    });
  }
  return {
    title: m(msg("Default machine")),
    description: m(
      msg("Prefer this machine for new threads in this project. Saved on this device."),
    ),
    choices,
    defaultEnvironmentId,
  };
}

/** Keep the selected checkout when eligible, otherwise prefer a repository root. */
function selectCheckout<TProject extends EnvironmentProject>(
  project: TProject,
  candidates: ReadonlyArray<TProject>,
) {
  return (
    candidates.find(
      (member) => member.environmentId === project.environmentId && member.id === project.id,
    ) ?? selectGroupDefaultProject(candidates)
  );
}

export function selectReadyMachineProject<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  environmentId: EnvironmentId,
  hasReadyProvider: (project: TProject) => boolean | null,
  selection: "default" | "manual" = "default",
) {
  return selectCheckout(
    project,
    members.filter((member) => {
      if (member.environmentId !== environmentId || !isMachineCandidate(member)) return false;
      const ready = hasReadyProvider(member);
      return selection === "manual" ? ready !== false : ready === true;
    }),
  );
}

/** A saved machine needs positive readiness. With no preference an unknown provider still waits. */
export function selectProjectWithProvider<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyProvider: (project: TProject) => boolean | null,
  defaultEnvironmentId?: EnvironmentId,
): TProject {
  if (defaultEnvironmentId !== undefined && !project.isScratch) {
    const preferred = selectReadyMachineProject(
      project,
      members,
      defaultEnvironmentId,
      hasReadyProvider,
    );
    if (preferred) return preferred;
    const ready = members.filter(
      (member) =>
        member.environmentId !== defaultEnvironmentId &&
        isMachineCandidate(member) &&
        hasReadyProvider(member) === true,
    );
    return selectCheckout(project, ready) ?? project;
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

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(
  input: ProjectMachineInput<TProject>,
): TProject {
  return resolveDraftProject(input).project;
}

function draftProjectCandidates<TProject extends EnvironmentProject>(
  input: ProjectMachineInput<TProject>,
) {
  const { project, projects, settings, projectDefaultEnvironmentIds } = input;
  const { groupKey, members } = projectGroupMembers(project, projects, settings);
  const defaultEnvironmentId = project.isScratch
    ? undefined
    : projectDefaultEnvironmentIds?.[groupKey];
  if (!defaultEnvironmentId || !input.visibleProjects)
    return { members, candidates: members, defaultEnvironmentId };

  const visible = new Set(input.visibleProjects.map((entry) => entry.environmentId));
  const candidates = members.filter((member) => visible.has(member.environmentId));
  if (
    candidates.some(
      (member) => isMachineCandidate(member) && input.hasReadyProvider(member) === true,
    )
  )
    return { members, candidates, defaultEnvironmentId };
  return {
    members,
    candidates: members,
    defaultEnvironmentId: visible.has(defaultEnvironmentId) ? defaultEnvironmentId : undefined,
  };
}

function reusableDraftProject<TProject extends EnvironmentProject>(
  { draftProject, manualEnvironmentId, hasReadyProvider }: ProjectMachineInput<TProject>,
  members: ReadonlyArray<TProject>,
) {
  if (!draftProject || !isMachineCandidate(draftProject)) return null;
  const manualEnvironment = manualEnvironmentId === draftProject.environmentId;
  if (!manualEnvironment && hasReadyProvider(draftProject) === false) return null;
  return members.some(
    (member) =>
      member.environmentId === draftProject.environmentId && member.id === draftProject.id,
  )
    ? { project: draftProject, manualEnvironment }
    : null;
}

/** Only a usable explicit choice stays pinned, even if fallback returns the same machine. */
export function resolveDraftProject<TProject extends EnvironmentProject>(
  input: ProjectMachineInput<TProject>,
) {
  const { hasReadyProvider, project, projectDefaultEnvironmentIds } = input;
  const manualEnvironmentId = project.isScratch ? null : input.manualEnvironmentId;
  if (
    !manualEnvironmentId &&
    (!projectDefaultEnvironmentIds ||
      !Object.keys(projectDefaultEnvironmentIds).length ||
      project.isScratch) &&
    hasReadyProvider(project) !== false
  )
    return { project, manualEnvironment: false };
  const { members, candidates, defaultEnvironmentId } = draftProjectCandidates(input);
  const current = defaultEnvironmentId && reusableDraftProject(input, candidates);
  if (current) return current;
  if (manualEnvironmentId) {
    const picked = selectReadyMachineProject(
      project,
      members,
      manualEnvironmentId,
      hasReadyProvider,
      "manual",
    );
    if (picked) return { project: picked, manualEnvironment: true };
  }
  return {
    project: selectProjectWithProvider(project, candidates, hasReadyProvider, defaultEnvironmentId),
    manualEnvironment: false,
  };
}
