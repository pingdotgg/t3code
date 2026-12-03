import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";

import { useComposerDraftStore } from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useProjects, useQuietThreadShell } from "../state/entities";
import { useEnvironments } from "../state/environments";
import type { ThreadRouteTarget } from "../threadRoutes";

export interface PlanaProjectsPartition {
  readonly properties: ReadonlyArray<EnvironmentProject>;
  readonly scratchProjectKeys: ReadonlySet<string>;
}

export interface ActivePropertyState {
  readonly activeProperty: EnvironmentProject | null;
  readonly activePropertyRef: ScopedProjectRef | null;
  readonly isPropertyOverview: boolean;
}

export function partitionPlanaProjects(
  projects: ReadonlyArray<EnvironmentProject>,
  scratchRootByEnvironmentId: ReadonlyMap<EnvironmentId, string | null>,
): PlanaProjectsPartition {
  const properties: EnvironmentProject[] = [];
  const scratchProjectKeys = new Set<string>();

  for (const project of projects) {
    if (project.archivedAt != null) continue;
    const scratchRoot = scratchRootByEnvironmentId.get(project.environmentId) ?? null;
    if (isScratchProject(project, scratchRoot)) {
      scratchProjectKeys.add(scopedProjectKey(scopeProjectRef(project.environmentId, project.id)));
      continue;
    }
    properties.push(project);
  }

  return { properties, scratchProjectKeys };
}

export function resolveActivePropertyState(input: {
  readonly shownTarget: ThreadRouteTarget | null;
  readonly draftSession: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly threadShell: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly draftThread: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
  readonly properties: ReadonlyArray<EnvironmentProject>;
}): ActivePropertyState {
  const { shownTarget, draftSession, threadShell, draftThread, properties } = input;
  if (shownTarget === null) {
    return { activeProperty: null, activePropertyRef: null, isPropertyOverview: false };
  }

  let targetRef: ScopedProjectRef | null = null;
  let isPropertyOverview = false;

  if (shownTarget.kind === "draft") {
    if (draftSession) {
      targetRef = scopeProjectRef(draftSession.environmentId, draftSession.projectId);
      isPropertyOverview = true;
    }
  } else {
    const projectId = threadShell?.projectId ?? draftThread?.projectId ?? null;
    const environmentId =
      threadShell?.environmentId ??
      draftThread?.environmentId ??
      shownTarget.threadRef.environmentId;
    if (projectId !== null) {
      targetRef = scopeProjectRef(environmentId, projectId);
    }
  }

  if (targetRef === null) {
    return { activeProperty: null, activePropertyRef: null, isPropertyOverview: false };
  }

  const activeProperty =
    properties.find(
      (project) =>
        project.environmentId === targetRef.environmentId && project.id === targetRef.projectId,
    ) ?? null;

  if (activeProperty === null) {
    return { activeProperty: null, activePropertyRef: null, isPropertyOverview: false };
  }

  return {
    activeProperty,
    activePropertyRef: scopeProjectRef(activeProperty.environmentId, activeProperty.id),
    isPropertyOverview,
  };
}

export function usePlanaProperties(): PlanaProjectsPartition {
  const projects = useProjects();
  const { environments } = useEnvironments();
  const scratchRootByEnvironmentId = new Map<EnvironmentId, string | null>(
    environments.map((environment) => [
      environment.environmentId,
      environment.serverConfig?.scratchWorkspaceRoot ?? null,
    ]),
  );
  return partitionPlanaProjects(projects, scratchRootByEnvironmentId);
}

export function useActiveProperty(): ActivePropertyState & PlanaProjectsPartition {
  const { properties, scratchProjectKeys } = usePlanaProperties();
  const { shownTarget } = useShownThreadRouteTarget();
  const draftId = shownTarget?.kind === "draft" ? shownTarget.draftId : null;
  const serverThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const draftThread = useComposerDraftStore((store) =>
    serverThreadRef === null ? null : store.getDraftThread(serverThreadRef),
  );
  const threadShell = useQuietThreadShell(serverThreadRef);

  const active = resolveActivePropertyState({
    shownTarget,
    draftSession,
    threadShell,
    draftThread,
    properties,
  });

  return {
    ...active,
    properties,
    scratchProjectKeys,
  };
}
