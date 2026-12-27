import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isMachineCandidate,
  projectHasReadyProvider,
  resolveDraftProject,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import type { DraftEnvironmentSelection, DraftThreadEnvMode } from "../composerDraftStore";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";

function readProviderReadiness() {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  return ({ environmentId, id }: EnvironmentProject) =>
    projectHasReadyProvider(
      connectedIds.includes(environmentId) &&
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      configs.get(environmentId),
      id,
    );
}

export function readDraftEnvironmentSelection(
  project: EnvironmentProject | undefined,
  defaultEnvironmentId: EnvironmentId | undefined,
  selection: "auto" | "manual" | "filter",
): DraftEnvironmentSelection {
  if (selection !== "auto") return selection;
  return project !== undefined &&
    defaultEnvironmentId === project.environmentId &&
    isMachineCandidate(project) &&
    readProviderReadiness()(project) === true
    ? "project-default"
    : "auto";
}

function readRoutingInput(
  project: EnvironmentProject,
  excludedEnvironmentIds?: ReadonlySet<string>,
) {
  const settings = getClientSettings();
  const projects = readProjects();
  return {
    project,
    projects,
    visibleProjects: excludedEnvironmentIds?.size
      ? projects.filter((candidate) => !excludedEnvironmentIds.has(candidate.environmentId))
      : undefined,
    settings: selectProjectGroupingSettings(settings),
    projectDefaultEnvironmentIds: settings.projectDefaultEnvironmentIds,
    hasReadyProvider: readProviderReadiness(),
  };
}

export function readNewThreadProject(
  project: EnvironmentProject,
  excludedEnvironmentIds?: ReadonlySet<string>,
) {
  return resolveNewThreadProject(readRoutingInput(project, excludedEnvironmentIds));
}

export function readDraftProject(
  project: EnvironmentProject,
  manualEnvironmentId: EnvironmentId | null,
) {
  return resolveDraftProject({ ...readRoutingInput(project), manualEnvironmentId });
}

export function readNewThreadProjectRef(projectRef: ScopedProjectRef): ScopedProjectRef {
  const project = readProject(projectRef);
  if (project === null) return projectRef;
  const target = readNewThreadProject(project);
  return target === project ? projectRef : scopeProjectRef(target.environmentId, target.id);
}

export function openBackgroundDraft(
  handleNewThread: NewThreadHandler,
  project: EnvironmentProject,
  workspace: { envMode: DraftThreadEnvMode; branch: string | null; startFromOrigin: boolean },
) {
  const target = readNewThreadProject(project);
  const projectRef = scopeProjectRef(target.environmentId, target.id);
  if (target.environmentId !== project.environmentId || target.id !== project.id)
    return handleNewThread(projectRef);
  return handleNewThread(projectRef, {
    environmentSelection: "auto",
    envMode: workspace.envMode,
    branch: workspace.branch,
    worktreePath: null,
    startFromOrigin: workspace.envMode === "worktree" && workspace.startFromOrigin,
  });
}

export function openScopedNewThread(
  handleNewThread: NewThreadHandler,
  projectRef: ScopedProjectRef,
  excludedEnvironmentIds: ReadonlySet<string>,
) {
  const project = readProject(projectRef);
  if (!project) return handleNewThread(projectRef);
  const target = readNewThreadProject(project, excludedEnvironmentIds);
  const ref = scopeProjectRef(target.environmentId, target.id);
  if (!excludedEnvironmentIds.size || target.isScratch) return handleNewThread(ref);
  const settings = getClientSettings();
  const key = deriveLogicalProjectKeyFromSettings(target, selectProjectGroupingSettings(settings));
  const preferred = settings.projectDefaultEnvironmentIds?.[key];
  return preferred && excludedEnvironmentIds.has(preferred)
    ? handleNewThread(ref, { environmentSelection: "filter" })
    : handleNewThread(ref);
}
