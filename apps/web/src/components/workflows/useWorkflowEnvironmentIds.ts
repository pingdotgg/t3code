import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";

const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.workflowsEnabled === true);
});

/** The connected environments whose server has workflows turned on in Labs. */
export function useWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(workflowEnvironmentIdsAtom);
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
