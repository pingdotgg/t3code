import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type {
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts/settings";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { mSource, type M } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  buildProjectGroups,
  memberIconFallbacks,
  pickableProjectGroups,
  projectDisplayNamesByKey,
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
  resolve: M = mSource,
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

export function homeProjectDisplayNamesByKey(
  projects: ReadonlyArray<EnvironmentProject>,
  scopes: ReadonlyArray<HomeProjectScope>,
) {
  return projectDisplayNamesByKey(
    projects,
    scopes.map((scope) => ({
      key: scope.key,
      label: scope.title,
      memberProjectRefs: scope.projectRefs,
    })),
  );
}

/** The scope the thread list's project filter shows; an archived or unknown key shows all projects. */
export function resolveHomeProjectFilterScope(
  scopes: ReadonlyArray<HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKey: string | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
): HomeProjectScope | null {
  // A legacy per-environment scratch key resolves here; the stored value is only
  // rewritten when the user picks a filter.
  const key = resolveScratchProjectScopeKey(options.selectedProjectKey, projects, {
    sidebarProjectGroupingMode: options.projectGroupingMode,
    sidebarProjectGroupingOverrides: {},
  });
  return pickableProjectGroups(scopes).find((scope) => scope.key === key) ?? null;
}

export function findHomeProjectScope(
  scopes: ReadonlyArray<HomeProjectScope>,
  key: string | null,
): HomeProjectScope | null {
  if (key === null) {
    return null;
  }
  return (
    scopes.find((scope) => scope.key === key) ??
    scopes.find((scope) =>
      scope.projectRefs.some(
        (projectRef) => projectKey(projectRef.environmentId, projectRef.projectId) === key,
      ),
    ) ??
    null
  );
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

/** Home's project order across every environment, in the shape `sortProjectsByGroupOrder` takes. */
export function homeProjectGroupOrder(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: M = mSource,
) {
  return sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      {
        projects: input.projects,
        environmentId: null,
        projectGroupingMode: input.projectGroupingMode,
      },
      resolve,
    ),
    threads: input.threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
  }).map((scope) => ({
    memberProjectRefs: scope.projectRefs,
    pinned: scope.pinned,
    archived: scope.archived,
  }));
}

/** Boring-mode folder scopes in activity order with archived projects last. */
export function buildBoringProjectFolderScopes(input: {
  readonly projectScopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly filterScope: HomeProjectScope | null;
}): ReadonlyArray<HomeProjectScope> {
  if (input.filterScope !== null) return [input.filterScope];
  const sorted = sortHomeProjectScopes({
    scopes: input.projectScopes,
    threads: input.threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
  });
  return [...pickableProjectGroups(sorted), ...sorted.filter((scope) => scope.archived)];
}

/** Convert boring-mode folder scopes into `buildThreadListItems` folder groups. */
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

/** True when every listed project folder is currently collapsed. */
export function areAllProjectFoldersCollapsed(
  folderKeys: ReadonlyArray<string>,
  collapsedKeys: ReadonlySet<string>,
): boolean {
  return folderKeys.length > 0 && folderKeys.every((key) => collapsedKeys.has(key));
}

/** Collapse or expand only the listed project folders, preserving any hidden folders' saved state. */
export function setAllProjectFoldersCollapsed(
  folderKeys: ReadonlyArray<string>,
  collapsedKeys: ReadonlyArray<string>,
  collapsed: boolean,
): string[] {
  const next = new Set(collapsedKeys);
  for (const key of folderKeys) {
    if (collapsed) next.add(key);
    else next.delete(key);
  }
  return [...next];
}

/** True when a folder may pin or unpin: non-archived (or already pinned), non-scratch, and pinnable on every checkout's environment. */
export function canPinHomeProjectScope(input: {
  readonly scope: HomeProjectScope;
  readonly canPinEnvironment: (environmentId: EnvironmentId) => boolean;
}): boolean {
  return (
    (!input.scope.archived || input.scope.pinned) &&
    input.scope.projects.length > 0 &&
    input.scope.projects.every(
      (project) => !project.isScratch && input.canPinEnvironment(project.environmentId),
    )
  );
}

/** True when a folder header may offer Filter to project / Show all projects. */
export function canFilterHomeProjectScope(
  scope: Pick<HomeProjectScope, "archived">,
  filteredToProject: boolean,
): boolean {
  return filteredToProject || !scope.archived;
}

export type HomeProjectScopePinOutcome =
  | { readonly _tag: "skipped" }
  | { readonly _tag: "updated" }
  | { readonly _tag: "interrupted" }
  | { readonly _tag: "permission-lost" }
  | { readonly _tag: "failed"; readonly error: unknown };

const inFlightHomeProjectScopePins = new Set<string>();

/**
 * Toggle pin state across every checkout in a project folder scope sequentially, guarding against
 * duplicate concurrent taps and rechecking live eligibility before each checkout updates.
 */
export async function toggleHomeProjectScopePin(input: {
  readonly scope: Pick<HomeProjectScope, "key" | "pinned" | "projects">;
  readonly canPinEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly updateProject: (params: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly pinned: boolean;
  }) => Promise<
    | { readonly _tag: "updated" }
    | { readonly _tag: "interrupted" }
    | { readonly _tag: "failed"; readonly error: unknown }
  >;
}): Promise<HomeProjectScopePinOutcome> {
  const { scope, canPinEnvironment, updateProject } = input;
  if (inFlightHomeProjectScopePins.has(scope.key)) return { _tag: "skipped" };
  const pinned = !scope.pinned;
  if (!scope.projects.every((member) => canPinEnvironment(member.environmentId))) {
    return { _tag: "permission-lost" };
  }
  inFlightHomeProjectScopePins.add(scope.key);
  try {
    for (const member of scope.projects) {
      if (!canPinEnvironment(member.environmentId)) {
        return { _tag: "permission-lost" };
      }
      const outcome = await updateProject({
        environmentId: member.environmentId,
        projectId: member.id,
        pinned,
      });
      if (outcome._tag !== "updated") return outcome;
    }
    return { _tag: "updated" };
  } finally {
    inFlightHomeProjectScopePins.delete(scope.key);
  }
}
