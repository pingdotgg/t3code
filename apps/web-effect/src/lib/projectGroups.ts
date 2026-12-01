import {
  deriveLogicalProjectKeyFromSettings,
  deriveProjectGroupLabel,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";

import { type ProjectItem, projectRefOf, type ThreadItem } from "../model.ts";

/** A thread row; `groupProject` is set when grouping drew it under another project's row. */
export type GroupedThread<T> = T & {
  readonly groupProject?: ScopedProjectRef;
  /** The thread's own project when grouping folded it under another one. */
  readonly memberProject?: ProjectItem;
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
  // App renders often with unchanged lists; keep the sidebar's props stable across those renders.
  const last = lastGrouping;
  if (
    last !== null &&
    last.projects === projects &&
    last.threads === threads &&
    last.settings === settings &&
    last.primaryEnvironmentId === primaryEnvironmentId
  ) {
    return last.result as Grouped<P, T>;
  }
  const result = computeGroups(projects, threads, settings, primaryEnvironmentId);
  lastGrouping = { projects, threads, settings, primaryEnvironmentId, result };
  return result;
}

let lastGrouping: {
  readonly projects: ReadonlyArray<ProjectItem>;
  readonly threads: ReadonlyArray<ThreadItem>;
  readonly settings: ProjectGroupingSettings;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly result: Grouped<ProjectItem, ThreadItem>;
} | null = null;

/**
 * The projects grouped under `project` in the sidebar App last rendered, itself included.
 * Project edits from the sidebar and palette (rename, pin, archive) apply to every member, as
 * apps/web writes them; a project in no group is its own only member.
 */
export function projectGroupMembers(project: ScopedProjectRef): ReadonlyArray<ScopedProjectRef> {
  return lastGrouping?.result.members.get(projectKey(project)) ?? [project];
}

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
  if (groups.size === projects.length) return { projects, threads, members: NO_MEMBERS };

  const keyOf = (project: ProjectItem) => projectKey(projectRefOf(project));
  const projectByKey = new Map(projects.map((project) => [keyOf(project), project]));
  const representativeOf = new Map<string, ScopedProjectRef>();
  const membersOf = new Map<string, ReadonlyArray<ScopedProjectRef>>();
  const grouped = Array.from(groups, ([key, members]) => {
    if (members.length === 1) return members[0]!;
    const asGroupable = (member: P) => ({
      ...member,
      repositoryIdentity: member.repositoryIdentity ?? null,
    });
    const representative =
      selectGroupDefaultProject(
        members.filter((member) => member.environmentId === primaryEnvironmentId).map(asGroupable),
      ) ?? selectGroupDefaultProject(members.map(asGroupable))!;
    const representativeRef = projectRefOf(representative);
    for (const member of members) representativeOf.set(keyOf(member), representativeRef);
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
      if (target === undefined || projectKey(target) === ownKey) return thread;
      // The row keeps its own project's icon under the group's name, as apps/web draws it.
      const own = projectByKey.get(ownKey);
      return { ...thread, groupProject: target, ...(own ? { memberProject: own } : {}) };
    }),
  };
}
