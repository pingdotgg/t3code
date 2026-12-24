import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  groupIconFallbacks,
  deriveProjectGroupLabel,
  isRepositoryRootProject,
  isSubfolderOfRepositoryGroup,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf, type ScopedProjectRef } from "@t3tools/contracts/environment";

import type { M } from "gt-i18n";

import { type ProjectItem, projectRefOf, type ThreadItem } from "../model.ts";
import { legacyProjectCwdPreferenceKey } from "./appsWebUiState.ts";

/** A thread row; `groupProject` is set when grouping drew it under another project's row. */
export type GroupedThread<T> = T & {
  readonly groupProject?: ScopedProjectRef;
  /** The thread's own project when grouping folded it under another one. */
  readonly memberProject?: ProjectItem;
  /** Its own project is a subfolder of the repository its group is, so the row names it. */
  readonly memberIsSubfolder?: boolean;
};

interface Grouped<P, T> {
  readonly projects: ReadonlyArray<P>;
  readonly threads: ReadonlyArray<GroupedThread<T>>;
  /** Each merged group's members by its representative's `projectKey`. */
  readonly members: ReadonlyMap<string, ReadonlyArray<ScopedProjectRef>>;
}

const NO_MEMBERS: ReadonlyMap<string, ReadonlyArray<ScopedProjectRef>> = new Map();

export const DEFAULT_PROJECT_GROUPING: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: "repository",
  sidebarProjectGroupingOverrides: {},
};

/**
 * Folds projects that client-runtime's grouping puts together (by default, one repository
 * cloned on several machines) into one row: the group's representative, named like apps/web's
 * group, with the other members' threads moved under it. `primaryEnvironmentId`'s member is
 * preferred for the representative.
 */
export function groupProjects<P extends ProjectItem, T extends ThreadItem>(
  projects: ReadonlyArray<P>,
  threads: ReadonlyArray<T>,
  settings: ProjectGroupingSettings,
  primaryEnvironmentId: EnvironmentId | null,
): Grouped<P, T> {
  return computeGroups(projects, threads, settings, primaryEnvironmentId);
}

/**
 * apps/web's keys for a group's sidebar choices: the filter's group key, the folder's
 * sidebarFolderExpansionKeys, and each member's getProjectOrderKey and pre-v1 path key.
 */
const layoutKeysOf = (key: string, members: ReadonlyArray<ProjectItem>) => {
  const physical = members.map((member) => derivePhysicalProjectKey(member));
  const legacy = members.map((member) => legacyProjectCwdPreferenceKey(member.workspaceRoot));
  return {
    project: key,
    expansion: [key, ...physical, ...legacy],
    order: members.flatMap((_, index) => [physical[index]!, legacy[index]!]),
  };
};

/**
 * The projects grouped under `project`, itself included. Project edits from the sidebar and
 * palette (rename, pin, archive) apply to every member, as apps/web writes them.
 */
export const projectGroupMembers = (project: ProjectItem): ReadonlyArray<ScopedProjectRef> =>
  project.groupMembers ?? [projectRefOf(project)];

function computeGroups<P extends ProjectItem, T extends ThreadItem>(
  projects: ReadonlyArray<P>,
  threads: ReadonlyArray<T>,
  settings: ProjectGroupingSettings,
  primaryEnvironmentId: EnvironmentId | null,
): Grouped<P, T> {
  const groups = new Map<string, Array<P>>();
  for (const project of projects) {
    const key = deriveLogicalProjectKeyFromSettings(
      {
        environmentId: project.environmentId,
        id: project.id,
        workspaceRoot: project.workspaceRoot,
        repositoryIdentity: project.repositoryIdentity ?? null,
      },
      settings,
    );
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [project]);
    else members.push(project);
  }
  const withKeys = <Q extends P>(project: Q, key: string, members: ReadonlyArray<P>): Q => ({
    ...project,
    layoutKeys: layoutKeysOf(key, members),
  });
  if (groups.size === projects.length) {
    return {
      projects: Array.from(groups, ([key, [project]]) => withKeys(project!, key, [project!])),
      threads,
      members: NO_MEMBERS,
    };
  }

  const keyOf = (project: ProjectItem) => projectKey(projectRefOf(project));
  const projectByKey = new Map(projects.map((project) => [keyOf(project), project]));
  const representativeOf = new Map<string, ScopedProjectRef>();
  const subfolders = new Set<string>();
  const membersOf = new Map<string, ReadonlyArray<ScopedProjectRef>>();
  const grouped = Array.from(groups, ([key, members]) => {
    if (members.length === 1) return withKeys(members[0]!, key, members);
    const asGroupable = (member: P) => ({
      ...member,
      repositoryIdentity: member.repositoryIdentity ?? null,
    });
    // An archived checkout leads the group only when every member is archived.
    const open = members.filter((member) => member.archived !== true);
    const candidates = open.length > 0 ? open : members;
    const representative =
      selectGroupDefaultProject(
        candidates
          .filter((member) => member.environmentId === primaryEnvironmentId)
          .map(asGroupable),
      ) ?? selectGroupDefaultProject(candidates.map(asGroupable))!;
    const representativeRef = projectRefOf(representative);
    for (const member of members) {
      representativeOf.set(keyOf(member), representativeRef);
      if (isSubfolderOfRepositoryGroup(key, asGroupable(member))) subfolders.add(keyOf(member));
    }
    membersOf.set(projectKey(representativeRef), members.map(projectRefOf));
    return {
      ...(members.find((member) => keyOf(member) === projectKey(representativeRef)) ?? members[0]!),
      title: deriveProjectGroupLabel({
        groupKey: key,
        representative,
        members: members.map(asGroupable),
      }),
      pinned: members.some((member) => member.pinned === true),
      archived: members.every((member) => member.archived === true),
      groupMembers: members.map(projectRefOf),
      layoutKeys: layoutKeysOf(key, members),
      groupIconFallbacks: groupIconFallbacks(members, representative).map(
        ({ environmentId, id, workspaceRoot, faviconPath, icon }) => ({
          environmentId,
          id,
          workspaceRoot,
          ...(faviconPath == null ? {} : { faviconPath }),
          ...(icon == null ? {} : { icon }),
        }),
      ),
    };
  });
  return {
    members: membersOf,
    projects: grouped,
    threads: threads.map((thread) => {
      const ownKey = projectKey({
        environmentId: thread.environmentId,
        projectId: thread.projectId,
      });
      const target = representativeOf.get(ownKey);
      const subfolder = subfolders.has(ownKey);
      if (target === undefined || (projectKey(target) === ownKey && !subfolder)) return thread;
      // The row keeps its own project's icon under the group's name, as apps/web draws it, and
      // a subfolder project's own name.
      const own = projectByKey.get(ownKey);
      return {
        ...thread,
        groupProject: target,
        ...(own ? { memberProject: own } : {}),
        ...(subfolder ? { memberIsSubfolder: true } : {}),
      };
    }),
  };
}

/**
 * apps/web's resolveDefaultProjectRef fallback: the first open project in its manual project
 * order (orderItemsByPreferredIds over getProjectOrderKey and the pre-v1 path key), or
 * undefined while the order names none of them.
 */
export const firstInProjectOrder = <P extends ProjectItem>(
  projects: ReadonlyArray<P>,
  order: ReadonlyArray<string>,
): P | undefined => {
  for (const key of order) {
    const project = projects.find(
      (candidate) =>
        candidate.archived !== true &&
        (derivePhysicalProjectKey(candidate) === key ||
          legacyProjectCwdPreferenceKey(candidate.workspaceRoot) === key),
    );
    if (project !== undefined) return project;
  }
  return undefined;
};

/**
 * apps/web's deriveHistoryProjectKey: the project group a thread's browser history is kept under,
 * shared by every project of the group.
 */
export const historyProjectKeyOf = (project: ProjectItem, settings: ProjectGroupingSettings) =>
  logicalKeyOf(project, settings);

/**
 * apps/web's shouldShowEnvironmentIndicator over useLogicalProjectEnvironments: a thread in
 * `project` names its machine when the project is on another machine too, or is not on the primary.
 */
export const showsProjectMachine = (
  project: ProjectItem,
  projects: ReadonlyArray<ProjectItem>,
  settings: ProjectGroupingSettings,
  primaryId: EnvironmentId | null,
) => {
  if (project.environmentId !== primaryId) return true;
  const key = logicalKeyOf(project, settings);
  return projects.some(
    (other) =>
      other.environmentId !== project.environmentId && logicalKeyOf(other, settings) === key,
  );
};

/** The machines holding a checkout of `project`'s logical project (useLogicalProjectEnvironments). */
export const projectMachineIds = (
  project: ProjectItem,
  projects: ReadonlyArray<ProjectItem>,
  settings: ProjectGroupingSettings,
): ReadonlySet<EnvironmentId> => {
  const key = logicalKeyOf(project, settings);
  return new Set([
    project.environmentId,
    ...projects
      .filter((other) => logicalKeyOf(other, settings) === key)
      .map((other) => other.environmentId),
  ]);
};

const logicalKeyOf = (project: ProjectItem, settings: ProjectGroupingSettings) =>
  deriveLogicalProjectKeyFromSettings(
    {
      environmentId: project.environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity ?? null,
    },
    settings,
  );

const isRepositorySubfolderOf = (groupKey: string, project: ProjectItem) => {
  const identity = project.repositoryIdentity ?? null;
  return (
    identity !== null &&
    Boolean(identity.rootPath?.trim()) &&
    groupKey === repositoryGroupingKeyOf(identity) &&
    !isRepositoryRootProject({ workspaceRoot: project.workspaceRoot, repositoryIdentity: identity })
  );
};

/**
 * The name a thread header or draft shows for `project`, as client-runtime's
 * `resolveProjectDisplayTitle`: a checkout added after its group was renamed takes the rename.
 */
/**
 * client-runtime's scratchProjectDefaultLabel for a project in its environment's scratch folder:
 * "No project" in the reader's language until the user renames it.
 */
export function scratchProjectLabel(
  project: Pick<ProjectItem, "workspaceRoot" | "title" | "hasCustomTitle">,
  scratchRoot: string | null | undefined,
  m: M,
): string | null {
  if (!isScratchProject(project, scratchRoot)) return null;
  return scratchProjectDefaultLabel({ ...project, isScratch: true }, m);
}

export function projectDisplayTitle(
  project: ProjectItem,
  projects: ReadonlyArray<ProjectItem>,
  settings: ProjectGroupingSettings,
): string {
  if (project.hasCustomTitle === true || projects.length <= 1) return project.title;
  const groupKey = logicalKeyOf(project, settings);
  if (isRepositorySubfolderOf(groupKey, project)) return project.title;
  const members = projects.filter((candidate) => logicalKeyOf(candidate, settings) === groupKey);
  if (members.length <= 1) return project.title;
  const renamed = new Set(
    members
      .filter(
        (member) => member.hasCustomTitle === true && !isRepositorySubfolderOf(groupKey, member),
      )
      .map((member) => member.title.trim())
      .filter((title) => title.length > 0),
  );
  const [only, ...rest] = renamed;
  return only !== undefined && rest.length === 0 ? only : project.title;
}
