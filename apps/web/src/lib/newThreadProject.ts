import { scopeProjectRef } from "@t2code/client-runtime/environment";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t2code/client-runtime/state/new-thread-project";
import { selectProjectGroupingSettings } from "@t2code/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t2code/contracts/auth";
import type { ScopedProjectRef } from "@t2code/contracts/environment";

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom);
  return resolveNewThreadProject({
    project,
    projects: readProjects(),
    settings: selectProjectGroupingSettings(getClientSettings()),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        configs.get(environmentId),
        id,
      ),
  });
}

export function readNewThreadProjectRef(projectRef: ScopedProjectRef): ScopedProjectRef {
  const project = readProject(projectRef);
  if (project === null) return projectRef;
  const target = readNewThreadProject(project);
  return target === project ? projectRef : scopeProjectRef(target.environmentId, target.id);
}
