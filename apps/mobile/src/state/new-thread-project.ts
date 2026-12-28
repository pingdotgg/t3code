import {
  type NewThreadProjectScope,
  projectHasReadyProvider,
  resolveDraftProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileNewThreadSettings } from "./project-grouping";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(
  project: EnvironmentProject,
  scope: NewThreadProjectScope = {},
): EnvironmentProject {
  return readDraftProject(project, scope).project;
}

export function readDraftProject(project: EnvironmentProject, scope: NewThreadProjectScope) {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  return resolveDraftProject({
    project,
    manualEnvironmentId: scope.manualEnvironmentId ?? null,
    draftProject: scope.draftProject ?? null,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    visibleProjects: scope.projects,
    ...readMobileNewThreadSettings(),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        configs.get(environmentId),
        id,
      ),
  });
}
