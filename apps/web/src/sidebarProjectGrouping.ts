import type {
  EnvironmentId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  parseMachineScopedProjectKey,
  machineScopedProjectKey,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { msg, mSource, type Msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import type { Project } from "./types";

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string | Msg> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next = { ...overrides };
  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;
  return next;
}

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  allRemoteMembersAreDesktopLocal: boolean;
  allRemoteMembersAreWsl: boolean;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
  pinned: boolean;
  archived: boolean;
}

export function projectGroupsSpanEnvironments(
  groups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjects">>,
): boolean {
  const environmentIds = new Set<EnvironmentId>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      environmentIds.add(member.environmentId);
      if (environmentIds.size > 1) return true;
    }
  }
  return false;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
}

export function logicalSidebarProjectKey(key: string): string {
  return parseMachineScopedProjectKey(key)?.projectKey ?? key;
}

export function toggleSidebarProjectScope(
  keys: readonly string[],
  group: SidebarProjectSnapshot,
  environmentId?: EnvironmentId,
): string[] {
  const otherProjects = keys.filter((key) => logicalSidebarProjectKey(key) !== group.projectKey);
  if (environmentId === undefined) {
    return otherProjects.length === keys.length ? [...keys, group.projectKey] : otherProjects;
  }
  const machineKey = machineScopedProjectKey(group.projectKey, environmentId);
  if (keys.includes(group.projectKey)) {
    const remainingMachines = new Set(
      group.memberProjects
        .filter((member) => member.archivedAt == null && member.environmentId !== environmentId)
        .map((member) => machineScopedProjectKey(group.projectKey, member.environmentId)),
    );
    return [...otherProjects, ...remainingMachines];
  }
  return keys.includes(machineKey)
    ? keys.filter((key) => key !== machineKey)
    : [...keys, machineKey];
}

export function activeMachineProject(
  group: SidebarProjectSnapshot,
  members: readonly SidebarProjectGroupMember[],
) {
  return (
    members.find(
      (member) =>
        member.archivedAt == null &&
        member.environmentId === group.environmentId &&
        member.id === group.id,
    ) ?? members.find((member) => member.archivedAt == null)
  );
}

export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return logicalSidebarProjectKey(group.projectKey);
  const project =
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ??
    group.memberProjects.find((member) => member.environmentId === projectRef?.environmentId) ??
    group;
  return (
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId: null }).get(
      derivePhysicalProjectKey(project),
    ) ?? group.projectKey
  );
}

export function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;
  const scope = parseMachineScopedProjectKey(input.key);
  if (scope !== null) {
    const hasMember = input.groups.some(
      (candidate) =>
        candidate.projectKey === scope.projectKey &&
        candidate.memberProjects.some(
          (member) => member.environmentId === scope.environmentId && member.archivedAt == null,
        ),
    );
    return hasMember || !input.canClearMissingScope ? input.key : null;
  }
  const group =
    input.groups.find((candidate) => candidate.projectKey === input.key) ??
    input.groups.find(
      (candidate) =>
        candidate.isScratch &&
        resolveScratchProjectScopeKey(input.key, candidate.memberProjects, input.settings) ===
          candidate.projectKey,
    );
  return group?.projectKey ?? (input.canClearMissingScope ? null : input.key);
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(input.keys.flatMap((key) => resolveSidebarProjectScopeKey({ ...input, key }) ?? [])),
  ];
}

/**
 * The snapshots a persisted scope selects. A machine-qualified key
 * yields a snapshot holding only that machine's members, so thread filtering,
 * search and folder scoping stay on that machine.
 */
export function resolveScopedProjectGroups(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly resolveEnvironmentLabel?: (environmentId: EnvironmentId) => string | null;
}): SidebarProjectSnapshot[] {
  const keys = new Set(input.keys);
  return input.groups.flatMap((group) => {
    if (keys.has(group.projectKey)) return [group];
    return [...keys].flatMap((key) => {
      const scope = parseMachineScopedProjectKey(key);
      if (scope?.projectKey !== group.projectKey) return [];
      const { environmentId } = scope;
      const memberProjects = group.memberProjects.filter(
        (member) => member.environmentId === environmentId,
      );
      const representative = activeMachineProject(group, memberProjects);
      if (!representative) return [];
      const environmentLabel = input.resolveEnvironmentLabel?.(environmentId) ?? null;
      return [
        {
          ...group,
          ...representative,
          projectKey: key,
          displayName: environmentLabel
            ? `${group.displayName} · ${environmentLabel}`
            : group.displayName,
          groupedProjectCount: memberProjects.length,
          environmentPresence:
            environmentId === input.primaryEnvironmentId ? "local-only" : "remote-only",
          memberProjects,
          memberProjectRefs: group.memberProjectRefs.filter(
            (projectRef) => projectRef.environmentId === environmentId,
          ),
          remoteEnvironmentLabels: environmentLabel ? [environmentLabel] : [],
          pinned: memberProjects.some((member) => member.pinnedAt != null),
          archived: false,
        } satisfies SidebarProjectSnapshot,
      ];
    });
  });
}

export function filterSidebarProjectScopeKeysByEnvironment(input: {
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environmentIds: readonly EnvironmentId[];
  readonly keys: readonly string[];
  readonly settings: ProjectGroupingSettings;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
}): readonly string[] {
  if (input.environmentIds.every((id) => input.excludedEnvironmentIds.has(id))) return input.keys;
  // Only an explicit deselection drops a project. Already hidden and unloaded groups keep their keys.
  const hidden = new Set(
    input.groups
      .filter((group) =>
        group.memberProjectRefs.every((ref) => input.excludedEnvironmentIds.has(ref.environmentId)),
      )
      .map((group) => group.projectKey),
  );
  return input.keys.filter((key) => {
    const scope = parseMachineScopedProjectKey(key);
    if (scope !== null && input.excludedEnvironmentIds.has(scope.environmentId)) return false;
    return !hidden.has(resolveSidebarProjectScopeKey({ ...input, key }) ?? key);
  });
}

export function resolveSidebarProjectScope(
  input: Parameters<typeof resolveSidebarProjectScopeKeys>[0] & {
    readonly primaryEnvironmentId?: EnvironmentId | null;
    readonly resolveEnvironmentLabel?: (environmentId: EnvironmentId) => string | null;
  },
) {
  const archivedProjectKeys = new Set(
    input.groups.filter((group) => group.archived).map((group) => group.projectKey),
  );
  const projectScopeKeys = resolveSidebarProjectScopeKeys(input).filter(
    (key) => !archivedProjectKeys.has(logicalSidebarProjectKey(key)),
  );
  const projectGroups =
    projectScopeKeys.length === 0
      ? []
      : resolveScopedProjectGroups({
          groups: pickableProjectGroups(input.groups),
          keys: projectScopeKeys,
          primaryEnvironmentId: input.primaryEnvironmentId ?? null,
          ...(input.resolveEnvironmentLabel
            ? { resolveEnvironmentLabel: input.resolveEnvironmentLabel }
            : {}),
        });
  const scopedProjectKeys =
    projectGroups.length === 0
      ? null
      : new Set(
          projectGroups.flatMap((group) =>
            group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
          ),
        );
  return { projectScopeKeys, projectGroups, scopedProjectKeys };
}

// Browser history, thread menus and pull-request actions can all ask for the same
// grouping. Keep only the latest settings per immutable project snapshot.
const projectKeyMaps = new WeakMap<
  ReadonlyArray<Project>,
  ProjectGroupingSettings & {
    readonly primaryEnvironmentId: EnvironmentId | null;
    readonly mapping: ReadonlyMap<string, string>;
  }
>();
export function buildPhysicalToLogicalProjectKeyMap(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
}): ReadonlyMap<string, string> {
  const cached = projectKeyMaps.get(input.projects);
  if (
    cached &&
    cached.primaryEnvironmentId === input.primaryEnvironmentId &&
    cached.sidebarProjectGroupingMode === input.settings.sidebarProjectGroupingMode &&
    cached.sidebarProjectGroupingOverrides === input.settings.sidebarProjectGroupingOverrides
  ) {
    return cached.mapping;
  }
  const mapping = new Map<string, string>();
  const groups = buildProjectGroups({
    projects: input.projects,
    settings: input.settings,
    preferredEnvironmentId: input.primaryEnvironmentId,
  });
  for (const group of groups) {
    for (const member of group.members) {
      mapping.set(member.physicalProjectKey, group.key);
    }
  }
  projectKeyMaps.set(input.projects, {
    sidebarProjectGroupingMode: input.settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: input.settings.sidebarProjectGroupingOverrides,
    primaryEnvironmentId: input.primaryEnvironmentId,
    mapping,
  });
  return mapping;
}

export function buildSidebarProjectSnapshots(
  input: {
    projects: ReadonlyArray<Project>;
    settings: ProjectGroupingSettings;
    excludedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    groupScratchProjects?: boolean;
    primaryEnvironmentId: EnvironmentId | null;
    resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
    isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
    isWslEnvironment?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: MessageResolver = mSource,
): SidebarProjectSnapshot[] {
  const excluded = input.excludedEnvironmentIds;
  return buildProjectGroups(
    {
      projects: excluded?.size
        ? input.projects.filter((project) => !excluded.has(project.environmentId))
        : input.projects,
      groupScratchProjects: input.groupScratchProjects ?? false,
      settings: input.settings,
      preferredEnvironmentId: input.primaryEnvironmentId,
    },
    resolve,
  ).map((group): SidebarProjectSnapshot => {
    const members = group.members.map(
      ({ physicalProjectKey, project }): SidebarProjectGroupMember => ({
        ...project,
        physicalProjectKey,
        environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
      }),
    );
    const representative =
      members.find(
        (member) =>
          member.environmentId === group.representative.environmentId &&
          member.id === group.representative.id,
      ) ?? members[0]!;

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);
    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;
    const remoteMembers = members.filter(
      (member) =>
        input.primaryEnvironmentId !== null && member.environmentId !== input.primaryEnvironmentId,
    );
    const remoteEnvironmentLabels = remoteMembers
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);
    const isDesktopLocal = input.isDesktopLocalEnvironment ?? (() => false);
    const isWsl = input.isWslEnvironment ?? (() => false);
    const allRemoteMembersAreDesktopLocal =
      remoteMembers.length > 0 &&
      remoteMembers.every((member) => isDesktopLocal(member.environmentId));
    const allRemoteMembersAreWsl =
      remoteMembers.length > 0 && remoteMembers.every((member) => isWsl(member.environmentId));

    return {
      ...representative,
      projectKey: group.key,
      displayName: group.label,
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      allRemoteMembersAreDesktopLocal,
      allRemoteMembersAreWsl,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      remoteEnvironmentLabels,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(isPickableProjectMember);
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;
    const preferredProject = preferredProjectRef
      ? (members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        ) ??
        selectGroupDefaultProject(
          members.filter((project) => project.environmentId === preferredProjectRef.environmentId),
        ))
      : null;
    const targetProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!targetProject) return [];

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
