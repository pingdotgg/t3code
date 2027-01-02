import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isTrackedFolderLimitReached } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { readProject, subscribeProject } from "./entities";
import { readEnvironment } from "./environments";
import { readEnvironmentScope } from "./session";

export interface AddTrackedFolderDialogRequest {
  readonly id: number;
  readonly projectRef: ScopedProjectRef;
  /** Other non-scratch checkouts in the same logical project when opened from a project group. */
  readonly memberProjectRefs?: ReadonlyArray<ScopedProjectRef>;
}

export const addTrackedFolderDialogAtom = Atom.make<AddTrackedFolderDialogRequest | null>(
  null,
).pipe(Atom.keepAlive);

let nextRequestId = 0;
let stopWatchingProjects: (() => void) | null = null;

function clearWatchers() {
  stopWatchingProjects?.();
  stopWatchingProjects = null;
}

export function projectSupportsAddFolder(
  project: { readonly isScratch?: boolean | undefined } | null | undefined,
): boolean {
  return project != null && !project.isScratch;
}

export function resolveGroupedAddFolderProjects(input: {
  readonly project: EnvironmentProject | null | undefined;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly settings: ProjectGroupingSettings;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): ReadonlyArray<EnvironmentProject> {
  if (!projectSupportsAddFolder(input.project) || !input.project) return [];
  const logicalProjectKeyByPhysicalKey = buildPhysicalToLogicalProjectKeyMap({
    projects: input.projects,
    settings: input.settings,
    primaryEnvironmentId: input.primaryEnvironmentId,
  });
  const keyOf = (candidate: EnvironmentProject) =>
    logicalProjectKeyByPhysicalKey.get(derivePhysicalProjectKey(candidate)) ??
    deriveLogicalProjectKeyFromSettings(candidate, input.settings);
  const targetKey = keyOf(input.project);
  return input.projects.filter(
    (candidate) => projectSupportsAddFolder(candidate) && keyOf(candidate) === targetKey,
  );
}

export function canAddFolderToProjectNow(
  project:
    | {
        readonly environmentId: EnvironmentId;
        readonly isScratch?: boolean | undefined;
        readonly trackedFolders?:
          | ReadonlyArray<Pick<ProjectTrackedFolder, "discovered">>
          | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!projectSupportsAddFolder(project) || project == null) return false;
  return (
    readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope) &&
    readEnvironment(project.environmentId)?.connection.phase === "connected" &&
    !isTrackedFolderLimitReached(project.trackedFolders)
  );
}

function watchSelectedProject(requestId: number, projectRef: ScopedProjectRef) {
  clearWatchers();
  stopWatchingProjects = subscribeProject(projectRef, (project) => {
    if (!projectSupportsAddFolder(project)) {
      closeAddTrackedFolderDialogById(requestId);
    }
  });
}

function closeAddTrackedFolderDialogById(requestId: number) {
  if (appAtomRegistry.get(addTrackedFolderDialogAtom)?.id !== requestId) {
    return;
  }
  clearWatchers();
  appAtomRegistry.set(addTrackedFolderDialogAtom, null);
}

/** Opens the Add folder dialog for a project checkout (or a grouped project's checkouts). */
export function openAddTrackedFolderDialog(
  projectRef: ScopedProjectRef,
  memberProjectRefs?: ReadonlyArray<ScopedProjectRef>,
) {
  const candidates =
    memberProjectRefs && memberProjectRefs.length > 0 ? memberProjectRefs : [projectRef];
  const seen = new Set<string>();
  const liveRefs: ScopedProjectRef[] = [];
  for (const ref of candidates) {
    const key = scopedProjectKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    if (projectSupportsAddFolder(readProject(ref))) {
      liveRefs.push(ref);
    }
  }
  if (liveRefs.length === 0) return;

  const preferredKey = scopedProjectKey(projectRef);
  const initialRef = liveRefs.find((ref) => scopedProjectKey(ref) === preferredKey) ?? liveRefs[0]!;
  const request: AddTrackedFolderDialogRequest = {
    id: ++nextRequestId,
    projectRef: initialRef,
    ...(liveRefs.length > 1 ? { memberProjectRefs: liveRefs } : {}),
  };

  watchSelectedProject(request.id, initialRef);
  appAtomRegistry.set(addTrackedFolderDialogAtom, request);
}

/** Switches the active checkout for an open grouped-project dialog and watches that checkout. */
export function selectAddTrackedFolderCheckout(
  request: AddTrackedFolderDialogRequest,
  projectRef: ScopedProjectRef,
) {
  const current = appAtomRegistry.get(addTrackedFolderDialogAtom);
  if (current === null || current.id !== request.id) return;
  if (!projectSupportsAddFolder(readProject(projectRef))) return;
  watchSelectedProject(current.id, projectRef);
  appAtomRegistry.set(addTrackedFolderDialogAtom, { ...current, projectRef });
}

/** Closes the dialog only while it still shows `request`. */
export function closeAddTrackedFolderDialog(request?: AddTrackedFolderDialogRequest) {
  if (request !== undefined) {
    closeAddTrackedFolderDialogById(request.id);
    return;
  }
  clearWatchers();
  appAtomRegistry.set(addTrackedFolderDialogAtom, null);
}
