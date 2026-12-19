import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import {
  isPickableProjectMember,
  isRepositoryRootProject,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";
import { fileBasename, foldLatinDiacritics } from "@t3tools/shared/path";

import { scopedProjectKey } from "../../lib/scopedEntities";
import type { HomeProjectScope } from "../home/homeThreadList";

type ProjectRef = { readonly environmentId: string; readonly projectId: string };

type DraftProjectSelectionResolution =
  | { readonly kind: "preserve" }
  | { readonly kind: "select"; readonly project: EnvironmentProject }
  | { readonly kind: "pick" }
  | { readonly kind: "dismiss" };

function selectOpenProjectScopeMember(
  scope: HomeProjectScope,
  preferredEnvironmentId: EnvironmentId | null,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  lastProject?: ProjectRef,
): EnvironmentProject | undefined {
  const open = scope.projects.filter(isPickableProjectMember);
  const remembered =
    lastProject &&
    open.find(
      (project) =>
        project.environmentId === lastProject.environmentId && project.id === lastProject.projectId,
    );
  if (remembered) return remembered;

  const rank = (project: EnvironmentProject) =>
    project.environmentId === preferredEnvironmentId ? 0 : project === scope.representative ? 1 : 2;
  open.sort(
    (left, right) =>
      rank(left) - rank(right) ||
      Number(isRepositoryRootProject(right)) - Number(isRepositoryRootProject(left)),
  );
  return open.find((project) => connectedEnvironmentIds.has(project.environmentId)) ?? open[0];
}

/**
 * Picker scopes have an open copy; prefer a connected one, then the selected environment, with a
 * repository root ahead of a sub-folder.
 */
export function getProjectScopeSelectionTarget(
  scope: HomeProjectScope,
  preferredEnvironmentId: EnvironmentId | null,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
): EnvironmentProject {
  const project = selectOpenProjectScopeMember(
    scope,
    preferredEnvironmentId,
    connectedEnvironmentIds,
  );
  if (!project) throw new Error("A pickable project group must have an open workspace");
  return project;
}

export function filterProjectScopes(
  scopes: ReadonlyArray<HomeProjectScope>,
  searchText: string,
): ReadonlyArray<HomeProjectScope> {
  const fold = (text: string) => foldLatinDiacritics(text).toLowerCase();
  const query = fold(searchText.trim());
  if (!query) return scopes;
  return scopes.filter(
    (scope) =>
      fold(scope.title).includes(query) ||
      scope.projects.some(
        (project) =>
          fold(project.title).includes(query) || fold(project.workspaceRoot).includes(query),
      ),
  );
}

// Cached configuration reserves the row; connection readiness only gates activation.
export function resolveNewTaskScratchOption(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
  readonly selectedEnvironmentId: EnvironmentId | null;
}) {
  const offering = input.environments.filter(
    (environment) =>
      (input.serverConfigs.get(environment.environmentId)?.scratchWorkspaceRoot ?? null) !== null,
  );
  const ready = offering.filter(
    (environment) =>
      availableScratchWorkspaceRoot(
        environment.connectionState,
        input.serverConfigs.get(environment.environmentId),
      ) !== null,
  );
  const candidates = ready.length > 0 ? ready : offering;
  const environment =
    candidates.find((candidate) => candidate.environmentId === input.selectedEnvironmentId) ??
    candidates[0];
  return environment ? { environmentId: environment.environmentId, ready: ready.length > 0 } : null;
}

/** A workspace root's folder name on any host OS. Empty placeholder roots and drive roots have none. */
function workspaceFolderName(workspaceRoot: string): string | null {
  return /^(?:[a-zA-Z]:)?[/\\]*$/.test(workspaceRoot) ? null : fileBasename(workspaceRoot);
}

function findEnvironmentProjectMatch(
  projectsOnTarget: ReadonlyArray<EnvironmentProject>,
  selectedProject: EnvironmentProject | null,
): EnvironmentProject | null {
  const repositoryKey = selectedProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  const workspaceBasename = selectedProject
    ? workspaceFolderName(selectedProject.workspaceRoot)
    : null;
  // Use weaker signals only when identity is unknown; different known repositories never match by basename or title.
  const isKnownMismatch = (project: EnvironmentProject) => {
    const projectKey = project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;
    return repositoryKey !== null && projectKey !== null && projectKey !== repositoryKey;
  };
  return (
    (repositoryKey !== null
      ? projectsOnTarget.find(
          (project) =>
            (project.repositoryIdentity
              ? repositoryGroupingKeyOf(project.repositoryIdentity)
              : null) === repositoryKey,
        )
      : undefined) ??
    (workspaceBasename !== null
      ? projectsOnTarget.find(
          (project) =>
            !isKnownMismatch(project) &&
            workspaceFolderName(project.workspaceRoot) === workspaceBasename,
        )
      : undefined) ??
    (selectedProject !== null
      ? projectsOnTarget.find(
          (project) => !isKnownMismatch(project) && project.title === selectedProject.title,
        )
      : undefined) ??
    null
  );
}

/** Both projects have a known repository identity, and it is the same one. */
function isSameRepository(
  left: EnvironmentProject | null,
  right: EnvironmentProject | null,
): boolean {
  return (
    left?.repositoryIdentity != null &&
    right?.repositoryIdentity != null &&
    repositoryGroupingKeyOf(left.repositoryIdentity) ===
      repositoryGroupingKeyOf(right.repositoryIdentity)
  );
}

export function resolveNewTaskEnvironments(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly isEnabled: boolean;
    readonly isPinned: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly requireScratch: boolean;
}) {
  const pickableEnvironments = new Set<EnvironmentId>();
  for (const project of input.projects) {
    if (isPickableProjectMember(project)) pickableEnvironments.add(project.environmentId);
  }
  const candidates = input.environments.filter(
    (environment) =>
      environment.isEnabled || environment.environmentId === input.selectedEnvironmentId,
  );
  return orderPinnedEnvironmentsFirst(
    candidates.map((environment) => {
      const hasReadyScratch =
        availableScratchWorkspaceRoot(
          environment.connectionState,
          input.serverConfigs.get(environment.environmentId),
        ) !== null;
      return {
        environmentId: environment.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: environment.isPinned,
        canSwitch: input.requireScratch
          ? hasReadyScratch
          : hasReadyScratch || pickableEnvironments.has(environment.environmentId),
      };
    }),
    (environment) => environment.isPinned,
  );
}

export function resolveDefaultNewTaskEnvironmentId(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isEnabled: boolean;
    readonly isPinned: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
}): EnvironmentId | null {
  const hasPickable = new Set<EnvironmentId>();
  for (const project of input.projects) {
    if (
      isPickableProjectMember(project) &&
      !isScratchProject(
        project,
        input.serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot,
      )
    ) {
      hasPickable.add(project.environmentId);
    }
  }
  const enabled = orderPinnedEnvironmentsFirst(
    input.environments.filter((environment) => environment.isEnabled),
    (environment) => environment.isPinned,
  );
  return (
    enabled.find(
      (environment) =>
        environment.connectionState === "connected" && hasPickable.has(environment.environmentId),
    )?.environmentId ??
    enabled.find((environment) => hasPickable.has(environment.environmentId))?.environmentId ??
    input.projects[0]?.environmentId ??
    null
  );
}

export type EnvironmentSwitchTarget =
  | {
      readonly kind: "match";
      readonly project: EnvironmentProject;
      readonly sameRepository: boolean;
    }
  | { readonly kind: "fallback"; readonly project: EnvironmentProject };

export function resolveEnvironmentSwitchTarget(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environmentId: EnvironmentId;
  readonly selectedProject: EnvironmentProject | null;
  readonly scratchWorkspaceRoot: string | null | undefined;
  readonly threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  }>;
}): EnvironmentSwitchTarget | null {
  const pickable = input.projects.filter(
    (project) =>
      project.environmentId === input.environmentId &&
      isPickableProjectMember(project) &&
      !isScratchProject(project, input.scratchWorkspaceRoot),
  );
  const matched = findEnvironmentProjectMatch(pickable, input.selectedProject);
  if (matched !== null) {
    return {
      kind: "match",
      project: matched,
      sameRepository: isSameRepository(matched, input.selectedProject),
    };
  }
  const byId = new Map(pickable.map((project) => [project.id, project] as const));
  let fallback = pickable[0] ?? null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const thread of input.threads) {
    if (thread.environmentId !== input.environmentId || thread.archivedAt !== null) continue;
    const candidate = byId.get(thread.projectId);
    const timestamp = candidate ? Date.parse(thread.updatedAt) : Number.NaN;
    if (candidate && Number.isFinite(timestamp) && timestamp > latestTimestamp) {
      latestTimestamp = timestamp;
      fallback = candidate;
    }
  }
  return fallback === null ? null : { kind: "fallback", project: fallback };
}

export function resolveDraftProjectSelection(
  selectedProjectKey: string | null,
  projects: ReadonlyArray<EnvironmentProject>,
  projectScopes: ReadonlyArray<HomeProjectScope>,
  draft: {
    readonly incomingShareId: string | undefined;
    /** The draft's first project picker closed and the draft is showing again. */
    readonly pickerClosed: boolean;
    readonly useLastProject?: boolean | undefined;
    readonly lastProject?: ProjectRef | undefined;
  },
): DraftProjectSelectionResolution {
  const hasExplicitProjectSelection =
    selectedProjectKey !== null &&
    projects.some(
      (project) => scopedProjectKey(project.environmentId, project.id) === selectedProjectKey,
    );
  if (hasExplicitProjectSelection) {
    return { kind: "preserve" };
  }
  // A share draft holds content the user sent here, so cancelling the picker must not drop it.
  if (draft.pickerClosed && selectedProjectKey === null && draft.incomingShareId === undefined) {
    return { kind: "dismiss" };
  }

  if (draft.incomingShareId === undefined) {
    return { kind: "pick" };
  }
  const last =
    draft.useLastProject === false
      ? undefined
      : projects.find(
          (project) =>
            project.environmentId === draft.lastProject?.environmentId &&
            project.id === draft.lastProject.projectId &&
            project.archivedAt == null,
        );
  if (last) {
    return { kind: "select", project: last };
  }
  const onlyScope = projectScopes.length === 1 ? projectScopes[0] : null;
  return onlyScope ? { kind: "select", project: onlyScope.representative } : { kind: "pick" };
}

/** The live copy of the thread list's filtered project a new thread starts in: the remembered one if it is a copy. */
export function newTaskFilteredProject(
  scope: HomeProjectScope,
  preferredEnvironmentId: EnvironmentId | null,
  connectedEnvironmentIds: ReadonlySet<EnvironmentId>,
  lastProject: ProjectRef | undefined,
): ProjectRef | undefined {
  const project = selectOpenProjectScopeMember(
    scope,
    preferredEnvironmentId,
    connectedEnvironmentIds,
    lastProject,
  );
  return project && { environmentId: project.environmentId, projectId: project.id };
}

/** The thread list's environment filter as the list reads it: a removed or disabled host's reads as all. */
export function newTaskListEnvironmentId(
  environmentId: EnvironmentId | null | undefined,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isEnabled: boolean;
  }>,
) {
  return (
    environments.find((env) => env.environmentId === environmentId && env.isEnabled)
      ?.environmentId ?? null
  );
}

export function newTaskDestination(options: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly requestId: string;
  readonly useLastProject: boolean | undefined;
  readonly currentProject: ProjectRef | undefined;
  readonly filteredProject: ProjectRef | undefined;
  readonly lastProject: ProjectRef | undefined;
}) {
  const find = (ref: ProjectRef | undefined) =>
    ref &&
    options.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    );
  // A remembered project that was archived since opens the picker; the current one still wins.
  const last = find(options.lastProject);
  const project =
    options.useLastProject === false
      ? undefined
      : (find(options.currentProject) ??
        find(options.filteredProject) ??
        (last?.archivedAt == null ? last : undefined));
  return project
    ? {
        draft: {
          requestId: options.requestId,
          environmentId: String(project.environmentId),
          projectId: String(project.id),
        },
      }
    : { draft: { requestId: options.requestId } };
}
