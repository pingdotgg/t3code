import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { selectProjectWithProvider } from "@t3tools/client-runtime/state/new-thread-project";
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
  /** Hidden in the primary environment. */
  hidden?: boolean;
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

export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return group.projectKey;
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

interface SidebarProjectScopeInput {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}

/** Resolves each of `keys` to its current group key without rescanning every group per key. */
export function createSidebarProjectScopeKeyResolver(
  input: SidebarProjectScopeInput,
): (key: string) => string | null {
  // The sidebar resolves on every render, so the usual zero or one key skips the index.
  const known =
    input.keys.length > 1 ? new Set(input.groups.map((group) => group.projectKey)) : null;
  const scratchGroups = known ? input.groups.filter((group) => group.isScratch) : input.groups;
  return (key) => {
    if (known ? known.has(key) : input.groups.some((group) => group.projectKey === key)) return key;
    const scratch = scratchGroups.find(
      (group) =>
        group.isScratch &&
        resolveScratchProjectScopeKey(key, group.memberProjects, input.settings) ===
          group.projectKey,
    );
    return scratch?.projectKey ?? (input.canClearMissingScope ? null : key);
  };
}

function resolveProjectScopeKeySet(input: SidebarProjectScopeInput): Set<string> {
  const resolveKey = createSidebarProjectScopeKeyResolver(input);
  return new Set(input.keys.flatMap((key) => resolveKey(key) ?? []));
}

export function resolveSidebarProjectScopeKeys(input: SidebarProjectScopeInput): string[] {
  return [...resolveProjectScopeKeySet(input)];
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
  const resolveKey = createSidebarProjectScopeKeyResolver(input);
  return input.keys.filter((key) => !hidden.has(resolveKey(key) ?? key));
}

export function resolveSidebarProjectScope(input: SidebarProjectScopeInput) {
  const selected = resolveProjectScopeKeySet(input);
  if (selected.size > 0) {
    for (const group of input.groups) {
      if (group.archived || group.hidden) selected.delete(group.projectKey);
    }
  }
  const projectScopeKeys = [...selected];
  const projectGroups =
    selected.size === 0
      ? []
      : pickableProjectGroups(input.groups.filter((group) => selected.has(group.projectKey)));
  // Without a chosen project, hidden projects still narrow every list and count.
  const listedGroups =
    projectGroups.length === 0 && input.groups.some((group) => group.hidden)
      ? input.groups.filter((group) => !group.hidden)
      : projectGroups;
  const scopedProjectKeys =
    listedGroups.length === 0 && listedGroups === projectGroups
      ? null
      : new Set(
          listedGroups.flatMap((group) =>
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

const NO_HIDDEN_PROJECTS: ReadonlySet<string> = new Set();

/**
 * The `environmentId:projectId` of every project the primary environment hides. Hiding covers
 * the whole group, so it holds when checkouts are added or removed later.
 */
export function resolveHiddenProjectRefs(input: {
  readonly projects: ReadonlyArray<Project>;
  readonly settings: ProjectGroupingSettings;
  readonly hiddenProjectKeys: readonly string[];
}): ReadonlySet<string> {
  if (input.hiddenProjectKeys.length === 0) return NO_HIDDEN_PROJECTS;
  const groupKeyByProjectKey = buildPhysicalToLogicalProjectKeyMap({
    projects: input.projects,
    settings: input.settings,
    primaryEnvironmentId: null,
  });
  // A key is a group's own or one of its checkouts', which still matches after a grouping change.
  const hiddenGroupKeys = new Set(
    input.hiddenProjectKeys.map((key) => groupKeyByProjectKey.get(key) ?? key),
  );
  return new Set(
    input.projects
      .filter((project) =>
        hiddenGroupKeys.has(groupKeyByProjectKey.get(derivePhysicalProjectKey(project)) ?? ""),
      )
      .map((project) => `${project.environmentId}:${project.id}`),
  );
}

export function projectVisibilityKeys(
  projectKey: string,
  members: ReadonlyArray<Pick<SidebarProjectGroupMember, "physicalProjectKey">>,
): string[] {
  return [...new Set([projectKey, ...members.map((member) => member.physicalProjectKey)])];
}

export function buildSidebarProjectSnapshots(
  input: {
    projects: ReadonlyArray<Project>;
    settings: ProjectGroupingSettings;
    excludedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    hiddenProjectRefs?: ReadonlySet<string> | undefined;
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
      hidden:
        input.hiddenProjectRefs !== undefined &&
        group.memberProjectRefs.every((ref) =>
          input.hiddenProjectRefs!.has(`${ref.environmentId}:${ref.projectId}`),
        ),
    };
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
  /** Moves an entry off a machine that has no provider when another of its machines has one. */
  hasReadyProvider?: (project: SidebarProjectGroupMember) => boolean | null;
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
    const defaultProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!defaultProject) return [];
    const targetProject = input.hasReadyProvider
      ? selectProjectWithProvider(defaultProject, members, input.hasReadyProvider)
      : defaultProject;

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
