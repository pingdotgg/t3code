import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { appAtomRegistry } from "./atom-registry";
import { defaultEnvironmentIdAtom } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";

/** Choose the checkout for a new thread, preserving a machine picked in the composer. */
export function readNewThreadProject(
  project: EnvironmentProject,
  explicitEnvironmentId?: EnvironmentProject["environmentId"] | null,
): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connectedIds = appAtomRegistry.get(connectedEnvironmentIdsAtom);
  return resolveNewThreadProject({
    explicitEnvironmentId: explicitEnvironmentId ?? null,
    project,
    defaultEnvironmentId: appAtomRegistry.get(defaultEnvironmentIdAtom),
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
