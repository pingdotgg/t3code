import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { environmentPresentations, environmentSummaries } from "../../state/presentation";

const dreamingSupportedAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return get(environmentSummaries.connectedEnvironmentIdsAtom).some(
    (id) => configs.get(id)?.environment.capabilities.dreaming === true,
  );
});

/** Whether any connected environment has a Learnings page, which stays when Dreaming is off. */
export function useDreamingSupported(): boolean {
  return useAtomValue(dreamingSupportedAtom);
}
