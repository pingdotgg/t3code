import {
  createDeploymentEnvironmentAtoms,
  createMergedDeploymentListAtoms,
  type DeploymentListTarget,
  type MergedDeploymentList,
} from "@t3tools/client-runtime/state/deployments";
import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./query";

export type { DeploymentListTarget };

const deploymentEnvironment = createDeploymentEnvironmentAtoms(connectionAtomRuntime);

const mergedDeploymentLists = createMergedDeploymentListAtoms(
  deploymentEnvironment,
  formatEnvironmentQueryError,
);

export interface MergedDeploymentListView extends MergedDeploymentList {
  readonly refresh: () => void;
  readonly retry: () => void;
}

/** The same listing read across every connected environment, as the issues list does. */
export function useDeploymentList(
  targets: ReadonlyArray<DeploymentListTarget>,
): MergedDeploymentListView {
  const view = useAtomValue(mergedDeploymentLists.atom(targets));
  return {
    ...view,
    refresh: () => mergedDeploymentLists.refresh(appAtomRegistry, targets),
    retry: () => mergedDeploymentLists.retry(appAtomRegistry, targets),
  };
}
