import {
  balanceDraft,
  newThreadPlacementAtom,
  projectMachines,
} from "@t3tools/client-runtime/load-balancing";
import {
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";

const readPreferences = () =>
  AsyncResult.getOrElse(appAtomRegistry.get(mobilePreferencesAtom), () => undefined);

/** Whether the project's machine can start a thread, with that provider if one is named. */
function readProjectReady(
  { environmentId, id }: EnvironmentProject,
  provider?: ProviderInstanceId,
): boolean | null {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  return projectHasReadyProvider(
    appAtomRegistry.get(connectedEnvironmentIdsAtom).includes(environmentId) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    config === undefined || provider === undefined
      ? config
      : {
          ...config,
          providers: config.providers.filter((entry) => entry.instanceId === provider),
        },
    id,
  );
}

/** Where a new thread opens when the user named `project` but not a machine. */
export function readNewThreadProject(project: EnvironmentProject): EnvironmentProject {
  const target = resolveNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: readMobileProjectGroupingSettings(),
    hasReadyProvider: readProjectReady,
  });
  if (readPreferences()?.loadBalancingEnabled === true) {
    appAtomRegistry.set(newThreadPlacementAtom, {
      environmentId: target.environmentId,
      projectId: target.id,
    });
  }
  return target;
}

/** Whether a draft of `project` can pick its machine on its own: it is on, and there are several. */
export const offersAutoBalance = (
  project: EnvironmentProject,
  projects: ReadonlyArray<EnvironmentProject>,
  enabled: boolean,
): boolean =>
  enabled &&
  projectMachines({ project, projects, grouping: readMobileProjectGroupingSettings() }).size > 1;

/** The checkout of `project` that draft should move to; see balanceDraft. */
export const balanceNewTask = (
  draftId: string,
  project: EnvironmentProject,
  provider: ProviderInstanceId | undefined,
): Promise<EnvironmentProject | null> =>
  balanceDraft({
    draftId,
    registry: appAtomRegistry,
    server: serverEnvironment,
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    grouping: readMobileProjectGroupingSettings(),
    weights: readPreferences()?.loadBalancingWeights ?? {},
    isReady: (candidate) => readProjectReady(candidate, provider) === true,
    now: Date.now,
  });
