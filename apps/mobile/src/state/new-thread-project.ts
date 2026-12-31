import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { newTaskListEnvironmentId } from "../features/threads/new-task-project-selection";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";
import { workspaceConnections } from "./workspace";

/**
 * Where a new thread opens when the user named `project` but not a machine. A project on the
 * machine the thread list is filtered to stays there.
 */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const listEnvironmentId = newTaskListEnvironmentId(
    AsyncResult.isSuccess(preferences)
      ? preferences.value.threadListFilters?.environmentId
      : undefined,
    appAtomRegistry.get(workspaceConnections.environmentsAtom),
  );
  if (project.environmentId === listEnvironmentId) return project;
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  return resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: readMobileProjectGroupingSettings(),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(
        connectedIds.includes(environmentId) &&
          readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
        configs.get(environmentId),
        id,
      ),
  });
}
