import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

const wakeCheckPermissionsAtom = environmentAtomList(
  "web-wake-check-permissions",
  (environmentId) => orchestrationEnvironment.wakeCheckThread.permissionAtom(environmentId),
);

const wakeCheckPermittedIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  const permissionsAtom = wakeCheckPermissionsAtom(idsKey);
  return Atom.make((get) => {
    const allowed = get(permissionsAtom);
    return new Set(ids.filter((_, index) => allowed[index] === true));
  }).pipe(Atom.withLabel(`web-wake-check-permitted-ids:${idsKey}`));
});

export function useWakeCheckPermittedEnvironments(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(
    wakeCheckPermittedIdsAtom(
      environmentIdsKey(environments.map(({ environmentId }) => environmentId)),
    ),
  );
}
