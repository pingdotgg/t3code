import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { mFallback, type M } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  buildProjectGroups,
  memberIconFallbacks,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
} from "./projectGrouping.ts";
import { getThreadSortTimestamp, toSortableTimestamp } from "./threadSort.ts";

/** The project choices of a mobile thread list's filter: one per project group. */
export type HomeProjectSortOrder = Exclude<SidebarProjectSortOrder, "manual">;

export interface HomeProjectScope {
  readonly key: string;
  readonly title: string;
  readonly representative: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef>;
  readonly pinned: boolean;
  readonly archived: boolean;
}

const projectKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `${environmentId}:${projectId}`;

function getProjectSortTimestamp(
  project: EnvironmentProject,
  sortOrder: HomeProjectSortOrder,
): number {
  return sortOrder === "created_at"
    ? (toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY)
    : (toSortableTimestamp(project.updatedAt) ??
        toSortableTimestamp(project.createdAt) ??
        Number.NEGATIVE_INFINITY);
}

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: M = mFallback,
): ReadonlyArray<HomeProjectScope> {
  const projects = input.projects.filter(
    (project) => input.environmentId === null || project.environmentId === input.environmentId,
  );
  return buildProjectGroups(
    {
      projects,
      groupScratchProjects: true,
      settings: {
        sidebarProjectGroupingMode: input.projectGroupingMode,
        sidebarProjectGroupingOverrides: {},
      },
    },
    resolve,
  ).map((group) => {
    return {
      key: group.key,
      title: group.label,
      representative: group.representative,
      projects: group.members.map((member) => member.project),
      projectRefs: group.memberProjectRefs,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

/** For each checkout, the projects in its group whose icons its rows try when it has none. */
export function homeProjectIconFallbacksByKey(scopes: ReadonlyArray<HomeProjectScope>) {
  return new Map(
    scopes.flatMap((scope) =>
      scope.projects.flatMap((project) => {
        const fallbacks = memberIconFallbacks(scope.projects, scope.representative, project);
        return fallbacks.length > 0
          ? [[projectKey(project.environmentId, project.id), fallbacks] as const]
          : [];
      }),
    ),
  );
}

/** The thread list's saved project filter, reading the single key older builds saved. */
export function homeProjectFilterKeys(
  filters:
    | {
        readonly projectKey: string | null;
        readonly projectKeys?: ReadonlyArray<string> | undefined;
      }
    | undefined,
): ReadonlyArray<string> {
  if (filters === undefined) return [];
  return filters.projectKeys ?? (filters.projectKey === null ? [] : [filters.projectKey]);
}

/** The saved form of a project filter; `projectKey` keeps older builds on a lone selection. */
export function homeProjectFilterSavedKeys(keys: ReadonlyArray<string>) {
  return { projectKey: keys.length === 1 ? keys[0]! : null, projectKeys: keys };
}

/** Adds the key to the filter, or removes it if it is already there. */
export function toggleHomeProjectFilterKey(
  keys: ReadonlyArray<string>,
  key: string,
): ReadonlyArray<string> {
  return keys.includes(key) ? keys.filter((candidate) => candidate !== key) : [...keys, key];
}

/**
 * The scopes the thread list's project filter shows, in pickable order. Archived or unknown keys
 * drop out; none left shows all projects.
 */
export function resolveHomeProjectFilterScopes(
  scopes: ReadonlyArray<HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKeys: ReadonlyArray<string>;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
): ReadonlyArray<HomeProjectScope> {
  if (options.selectedProjectKeys.length === 0) return [];
  // A legacy per-environment scratch key resolves here; the stored value is only
  // rewritten when the user picks a filter.
  const keys = new Set(
    options.selectedProjectKeys.map((key) =>
      resolveScratchProjectScopeKey(key, projects, {
        sidebarProjectGroupingMode: options.projectGroupingMode,
        sidebarProjectGroupingOverrides: {},
      }),
    ),
  );
  return pickableProjectGroups(scopes).filter((scope) => keys.has(scope.key));
}

export function sortHomeProjectScopes(input: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly createdAt: string;
  }>;
  readonly projectSortOrder: HomeProjectSortOrder;
}): ReadonlyArray<HomeProjectScope> {
  const scopeKeyByProjectRef = new Map(
    input.scopes.flatMap((scope) =>
      scope.projectRefs.map(
        (projectRef) =>
          [projectKey(projectRef.environmentId, projectRef.projectId), scope.key] as const,
      ),
    ),
  );
  const latestActivityByScope = new Map<string, number>();
  const recordActivity = (scopeKey: string | undefined, timestamp: number) => {
    if (!scopeKey || !Number.isFinite(timestamp)) return;
    latestActivityByScope.set(
      scopeKey,
      Math.max(latestActivityByScope.get(scopeKey) ?? Number.NEGATIVE_INFINITY, timestamp),
    );
  };

  for (const thread of input.threads) {
    if (thread.archivedAt !== null) continue;
    recordActivity(
      scopeKeyByProjectRef.get(projectKey(thread.environmentId, thread.projectId)),
      getThreadSortTimestamp(thread, input.projectSortOrder),
    );
  }
  for (const pendingTask of input.pendingTasks) {
    recordActivity(
      scopeKeyByProjectRef.get(projectKey(pendingTask.environmentId, pendingTask.projectId)),
      Date.parse(pendingTask.createdAt),
    );
  }

  return Arr.sort(
    input.scopes,
    Order.mapInput(
      Order.Struct({
        timestamp: Order.flip(Order.Number),
        title: Order.String,
        key: Order.String,
      }),
      (scope: HomeProjectScope) => ({
        timestamp:
          latestActivityByScope.get(scope.key) ??
          Math.max(
            ...scope.projects.map((project) =>
              getProjectSortTimestamp(project, input.projectSortOrder),
            ),
          ),
        title: scope.title,
        key: scope.key,
      }),
    ),
  );
}

/** Boring-mode folder scopes in activity order with archived projects last. */
export function buildBoringProjectFolderScopes(input: {
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly filterScopes: ReadonlyArray<HomeProjectScope>;
}): ReadonlyArray<HomeProjectScope> {
  if (input.filterScopes.length > 0) return input.filterScopes;
  const sorted = sortHomeProjectScopes({
    scopes: input.projectScopes,
    threads: input.threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
  });
  return [...pickableProjectGroups(sorted), ...sorted.filter((scope) => scope.archived)];
}

/** Convert boring-mode folder scopes into `buildThreadListV2Items` folder groups. */
export function toProjectFolderGroups(
  scopes: ReadonlyArray<HomeProjectScope>,
  filterActive: boolean,
) {
  return scopes.map((scope) => ({
    key: scope.key,
    memberProjectRefs: scope.projectRefs,
    keepEmpty: filterActive || (scope.pinned && !scope.archived),
  }));
}

/** Target project for a folder's `+` button, preferring the open thread's checkout when eligible. */
export function resolveProjectFolderNewThreadProject(input: {
  readonly scope: HomeProjectScope;
  readonly preferredProjectRef?: ScopedProjectRef | null | undefined;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
}): EnvironmentProject | undefined {
  if (input.scope.archived) return undefined;
  const eligible = (project: EnvironmentProject) =>
    !project.isScratch && project.archivedAt == null && input.canOperate(project.environmentId);
  const preferred = input.preferredProjectRef;
  return (
    (preferred
      ? input.scope.projects.find(
          (project) =>
            project.environmentId === preferred.environmentId &&
            project.id === preferred.projectId &&
            eligible(project),
        )
      : undefined) ?? [input.scope.representative, ...input.scope.projects].find(eligible)
  );
}
