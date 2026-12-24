import type {
  EnvironmentId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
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

export function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;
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

export const sidebarEnvironmentScopeKey = (environmentId: string) => `environment:${environmentId}`;

const isEnvironmentScopeKey = (key: string) => key.startsWith("environment:");

type SidebarScopeGroup = Pick<
  SidebarProjectSnapshot,
  "projectKey" | "memberProjectRefs" | "archived"
>;

export function sidebarProjectMatchesEnvironments(
  group: Pick<SidebarScopeGroup, "memberProjectRefs">,
  keys: readonly string[],
): boolean {
  const environments = new Set(keys.filter(isEnvironmentScopeKey));
  return (
    environments.size === 0 ||
    group.memberProjectRefs.some((ref) =>
      environments.has(sidebarEnvironmentScopeKey(ref.environmentId)),
    )
  );
}

export function selectSidebarScopeKeys(input: {
  groups: readonly SidebarScopeGroup[];
  keys: readonly string[];
  key: string;
  multiple?: boolean;
}): string[] {
  const { keys, key } = input;
  if (key === "all") return [];
  if (key === "all-projects") return keys.filter(isEnvironmentScopeKey);
  if (key === "all-environments")
    return keys.filter((candidate) => !isEnvironmentScopeKey(candidate));
  const environment = isEnvironmentScopeKey(key);
  const otherKeys = keys.filter((candidate) => isEnvironmentScopeKey(candidate) !== environment);
  const sameKeys = keys.filter((candidate) => isEnvironmentScopeKey(candidate) === environment);
  const selected = input.multiple
    ? sameKeys.includes(key)
      ? sameKeys.filter((candidate) => candidate !== key)
      : [...sameKeys, key]
    : [key];
  const next = [...otherKeys, ...selected];
  return environment
    ? next.filter(
        (candidate) =>
          isEnvironmentScopeKey(candidate) ||
          input.groups.some(
            (group) =>
              group.projectKey === candidate && sidebarProjectMatchesEnvironments(group, next),
          ),
      )
    : next;
}

export function widenSidebarProjectScopeKeys(input: {
  groups: readonly SidebarScopeGroup[];
  keys: readonly string[];
  projectRef: ScopedProjectRef;
}): readonly string[] {
  const { groups, keys, projectRef } = input;
  const environmentKey = sidebarEnvironmentScopeKey(projectRef.environmentId);
  const group = groups.find((candidate) =>
    candidate.memberProjectRefs.some(
      (ref) =>
        ref.environmentId === projectRef.environmentId && ref.projectId === projectRef.projectId,
    ),
  );
  const next = [...keys];
  if (keys.some(isEnvironmentScopeKey) && !keys.includes(environmentKey)) {
    next.push(environmentKey);
  }
  if (keys.some((key) => !isEnvironmentScopeKey(key))) {
    // Archived or missing projects have no selectable scope; retain the environment filter.
    if (group === undefined || group.archived) return next.filter(isEnvironmentScopeKey);
    if (!keys.includes(group.projectKey)) next.push(group.projectKey);
  }
  return next;
}

export function resolveSidebarScopeProjectKeys(input: {
  groups: ReadonlyArray<
    Pick<SidebarProjectSnapshot, "projectKey" | "memberProjectRefs" | "archived">
  >;
  keys: readonly string[];
}): ReadonlySet<string> | null {
  if (input.keys.length === 0) return null;
  const selectedProjects = new Set(input.keys.filter((key) => !isEnvironmentScopeKey(key)));
  const selectedEnvironments = new Set(input.keys.filter(isEnvironmentScopeKey));
  return new Set(
    input.groups.flatMap((group) =>
      group.memberProjectRefs.flatMap((ref) =>
        (selectedProjects.size === 0 ||
          (!group.archived && selectedProjects.has(group.projectKey))) &&
        (selectedEnvironments.size === 0 ||
          selectedEnvironments.has(sidebarEnvironmentScopeKey(ref.environmentId)))
          ? [`${ref.environmentId}:${ref.projectId}`]
          : [],
      ),
    ),
  );
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly environmentIds?: readonly EnvironmentId[];
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(
      input.keys.flatMap((key) =>
        input.environmentIds?.some((id) => sidebarEnvironmentScopeKey(id) === key)
          ? [key]
          : (resolveSidebarProjectScopeKey({ ...input, key }) ?? []),
      ),
    ),
  ];
}

export function resolveSidebarProjectScope(
  input: Parameters<typeof resolveSidebarProjectScopeKeys>[0],
) {
  const projectScopeKeys = resolveSidebarProjectScopeKeys(input).filter(
    (key) => !input.groups.some((group) => group.projectKey === key && group.archived),
  );
  const projectGroups =
    projectScopeKeys.length === 0
      ? []
      : pickableProjectGroups(input.groups).filter((group) =>
          projectScopeKeys.includes(group.projectKey),
        );
  const scopedProjectKeys = resolveSidebarScopeProjectKeys({
    groups: input.groups,
    keys: projectScopeKeys,
  });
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
    groupScratchProjects?: boolean;
    primaryEnvironmentId: EnvironmentId | null;
    resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
    isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
    isWslEnvironment?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: MessageResolver = mSource,
): SidebarProjectSnapshot[] {
  return buildProjectGroups(
    {
      projects: input.projects,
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
  scopedProjectKeys?: ReadonlySet<string> | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const scopedProjectKeys = input.scopedProjectKeys ?? null;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(
      (project) =>
        isPickableProjectMember(project) &&
        (scopedProjectKeys === null ||
          scopedProjectKeys.has(`${project.environmentId}:${project.id}`)),
    );
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId &&
            (scopedProjectKeys === null ||
              scopedProjectKeys.has(`${projectRef.environmentId}:${projectRef.projectId}`)),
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
